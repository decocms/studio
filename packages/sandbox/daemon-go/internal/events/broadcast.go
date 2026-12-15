package events

import (
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/redact"
)

func SseFormat(event, payload string) []byte {
	return []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, payload))
}

func SseFrame(event string, payload any) []byte {
	data, err := json.Marshal(payload)
	if err != nil {
		data = []byte("{}")
	}
	return SseFormat(event, string(data))
}

const clientBufferFrames = 1024

type Client struct {
	Ch     chan []byte
	closed bool
}

type Broadcaster struct {
	mu      sync.Mutex
	clients map[*Client]struct{}
	Replay  *ReplayBuffer
	Verbose bool
	// ChunkObserver is invoked on every redacted chunk before fan-out
	// (port-sniffer tap; entry.ts monkey-patch made explicit).
	ChunkObserver func(source, data string)
	// IdleFlush is how long a source's held-back tail (see BroadcastChunk)
	// waits for more output before it goes out as is. Zero means
	// DefaultIdleFlush.
	IdleFlush time.Duration
	// MaxHold caps how long a held tail waits while writes keep coming (each
	// write restarts the IdleFlush wait). Zero means DefaultMaxHold.
	MaxHold time.Duration

	// streams holds one redacting stream per (source, ChunkOpts.Stream);
	// guarded by mu.
	streams map[streamKey]*sourceStream
}

// DefaultIdleFlush is short enough that a prompt or a progress line with no
// trailing newline still shows up live, and long enough that the reads of one
// write (pipe reads arrive microseconds apart) are joined before redaction.
const DefaultIdleFlush = 100 * time.Millisecond

// DefaultMaxHold bounds the hold for a writer that never pauses for IdleFlush
// and never writes whitespace (a dot reporter, a `.....` progress bar). Once
// it passes, only what redact.Stream.Release says cannot become a credential
// goes out; a token-shaped tail still waits for the idle flush, whitespace or
// the stream's size bound.
const DefaultMaxHold = time.Second

// sourceStream carries one stream's unterminated tail between chunks. Its mu
// is held while a chunk is redacted and emitted, so a source's output keeps
// its order even when the idle flush races a new chunk. Lock order: a
// sourceStream's mu, then Broadcaster.mu.
type sourceStream struct {
	mu        sync.Mutex
	stream    redact.Stream
	tee       bool
	lastWrite time.Time
	// heldSince is when the current held tail started waiting; zero when
	// nothing is held.
	heldSince time.Time
	timer     *time.Timer
}

func NewBroadcaster(replayBytes int) *Broadcaster {
	return &Broadcaster{
		clients: map[*Client]struct{}{},
		streams: map[streamKey]*sourceStream{},
		Replay:  NewReplayBuffer(replayBytes),
		Verbose: os.Getenv("DAEMON_LOG_VERBOSE") == "1",
	}
}

func (b *Broadcaster) Register() *Client {
	c := &Client{Ch: make(chan []byte, clientBufferFrames)}
	b.mu.Lock()
	b.clients[c] = struct{}{}
	b.mu.Unlock()
	return c
}

func (b *Broadcaster) Unregister(c *Client) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.remove(c)
}

func (b *Broadcaster) remove(c *Client) {
	if _, ok := b.clients[c]; !ok {
		return
	}
	delete(b.clients, c)
	if !c.closed {
		c.closed = true
		close(c.Ch)
	}
}

func (b *Broadcaster) Size() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.clients)
}

type ChunkOpts struct {
	Tee bool
	// Stream names the writer within source (a task's "stdout" or "stderr").
	// Each (source, Stream) pair is redacted as its own stream, so reads from
	// two pipes interleaving under one source cannot split a token apart.
	Stream string
}

type streamKey struct{ source, stream string }

// BroadcastChunk redacts data and sends it to the replay buffer, the SSE
// clients and (with Tee) stdout under source.
//
// The replay buffer and the SSE fan-out behind /_sandbox/events are readable
// by anyone holding the preview URL, so no credential may reach them. Most
// writers hand over raw pipe reads (/bash, /exec, install, the dev server), and
// a read boundary can fall inside a token, so redaction runs on a per-source
// redact.Stream: the trailing word of a chunk is held until the next chunk
// completes it, the source ends (FlushSource), or IdleFlush passes. A writer
// that never pauses that long gets what cannot be a credential out after
// MaxHold.
func (b *Broadcaster) BroadcastChunk(source, data string, opts ...ChunkOpts) {
	if data == "" {
		return
	}
	tee, stream := true, ""
	if len(opts) > 0 {
		tee, stream = opts[0].Tee, opts[0].Stream
	}
	s := b.sourceStream(streamKey{source, stream})
	s.mu.Lock()
	defer s.mu.Unlock()
	tee = tee || s.tee
	if out := s.stream.Push(data); out != "" {
		b.emit(source, out, tee)
	}
	if !s.stream.Pending() {
		s.tee = false
		s.heldSince = time.Time{}
		return
	}
	s.tee = tee
	now := time.Now()
	s.lastWrite = now
	if s.heldSince.IsZero() {
		s.heldSince = now
	}
	b.arm(source, s, now)
}

// arm schedules flushIdle for when s's held tail is next due: IdleFlush after
// the last write, or MaxHold after the hold began, whichever comes first.
// Caller holds s.mu.
func (b *Broadcaster) arm(source string, s *sourceStream, now time.Time) {
	delay := b.idleFlush() - now.Sub(s.lastWrite)
	if capIn := b.maxHold() - now.Sub(s.heldSince); capIn < delay {
		delay = capIn
	}
	delay = max(delay, 0)
	if s.timer == nil {
		s.timer = time.AfterFunc(delay, func() { b.flushIdle(source, s) })
	} else {
		s.timer.Reset(delay)
	}
}

// FlushSource emits whatever source's streams are holding back. Call when the
// writer is done (a task exited) so its last partial line does not wait for
// IdleFlush.
func (b *Broadcaster) FlushSource(source string) {
	b.mu.Lock()
	var held []*sourceStream
	for k, s := range b.streams {
		if k.source == source {
			held = append(held, s)
		}
	}
	b.mu.Unlock()
	for _, s := range held {
		s.mu.Lock()
		if s.timer != nil {
			s.timer.Stop()
		}
		b.drain(source, s)
		s.mu.Unlock()
	}
}

func (b *Broadcaster) flushIdle(source string, s *sourceStream) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.stream.Pending() {
		return
	}
	now := time.Now()
	if now.Sub(s.lastWrite) >= b.idleFlush() {
		b.drain(source, s)
		return
	}
	// A chunk that landed while this callback waited for the lock re-armed
	// the timer; let that run instead.
	if now.Sub(s.heldSince) < b.maxHold() {
		return
	}
	// Writes keep coming without whitespace: emit what cannot be the start of
	// a credential and start a new hold for the rest.
	if out := s.stream.Release(); out != "" {
		b.emit(source, out, s.tee)
	}
	if !s.stream.Pending() {
		s.tee = false
		s.heldSince = time.Time{}
		return
	}
	s.heldSince = now
	b.arm(source, s, now)
}

// drain emits s's held tail. Caller holds s.mu.
func (b *Broadcaster) drain(source string, s *sourceStream) {
	if out := s.stream.Drain(); out != "" {
		b.emit(source, out, s.tee)
	}
	s.tee = false
	s.heldSince = time.Time{}
}

func (b *Broadcaster) idleFlush() time.Duration {
	if b.IdleFlush > 0 {
		return b.IdleFlush
	}
	return DefaultIdleFlush
}

func (b *Broadcaster) maxHold() time.Duration {
	if b.MaxHold > 0 {
		return b.MaxHold
	}
	return DefaultMaxHold
}

func (b *Broadcaster) sourceStream(k streamKey) *sourceStream {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.streams[k]
	if s == nil {
		s = &sourceStream{}
		b.streams[k] = s
	}
	return s
}

// emit sends already-redacted data. Caller holds the source's stream lock.
func (b *Broadcaster) emit(source, data string, tee bool) {
	if b.ChunkObserver != nil {
		b.ChunkObserver(source, data)
	}
	b.mu.Lock()
	b.Replay.Append(source, data)
	b.mu.Unlock()
	if b.Verbose || tee {
		fmt.Fprintf(os.Stdout, "[%s] %s", source, data)
	}
	payload, _ := json.Marshal(map[string]string{"source": source, "data": data})
	b.fan(SseFormat("log", string(payload)))
}

func (b *Broadcaster) Emit(name string, payload any) {
	b.fan(SseFrame(name, payload))
}

func (b *Broadcaster) fan(bytes []byte) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var dead []*Client
	for c := range b.clients {
		select {
		case c.Ch <- bytes:
		default:
			dead = append(dead, c)
		}
	}
	for _, c := range dead {
		b.remove(c)
	}
}

// ReplaySnapshot returns sources in insertion order with their buffers,
// captured atomically for the SSE handshake.
func (b *Broadcaster) ReplaySnapshot() []struct{ Source, Data string } {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []struct{ Source, Data string }
	for _, src := range b.Replay.Sources() {
		buf := b.Replay.Read(src)
		if buf != "" {
			out = append(out, struct{ Source, Data string }{src, buf})
		}
	}
	return out
}
