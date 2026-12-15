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

	// streams holds one redacting stream per (source, ChunkOpts.Stream);
	// guarded by mu.
	streams map[streamKey]*sourceStream
}

// DefaultIdleFlush is short enough that a prompt or a progress line with no
// trailing newline still shows up live, and long enough that the reads of one
// write (pipe reads arrive microseconds apart) are joined before redaction.
const DefaultIdleFlush = 100 * time.Millisecond

// sourceStream carries one stream's unterminated tail between chunks. Its mu
// is held while a chunk is redacted and emitted, so a source's output keeps
// its order even when the idle flush races a new chunk. Lock order: a
// sourceStream's mu, then Broadcaster.mu.
type sourceStream struct {
	mu        sync.Mutex
	stream    redact.Stream
	tee       bool
	lastWrite time.Time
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
// completes it, the source ends (FlushSource), or IdleFlush passes.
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
		return
	}
	s.tee = tee
	s.lastWrite = time.Now()
	idle := b.idleFlush()
	if s.timer == nil {
		s.timer = time.AfterFunc(idle, func() { b.flushIdle(source, s) })
	} else {
		s.timer.Reset(idle)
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
	// A chunk that landed while this callback waited for the lock re-armed
	// the timer; let that run instead.
	if time.Since(s.lastWrite) < b.idleFlush() {
		return
	}
	b.drain(source, s)
}

// drain emits s's held tail. Caller holds s.mu.
func (b *Broadcaster) drain(source string, s *sourceStream) {
	if out := s.stream.Drain(); out != "" {
		b.emit(source, out, s.tee)
	}
	s.tee = false
}

func (b *Broadcaster) idleFlush() time.Duration {
	if b.IdleFlush > 0 {
		return b.IdleFlush
	}
	return DefaultIdleFlush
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
