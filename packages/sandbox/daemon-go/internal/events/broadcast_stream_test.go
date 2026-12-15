package events

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

const fakeStreamToken = "ghs" + "_FAKEfakeFAKEfake0123456789abcdefABCD"

func replayOf(b *Broadcaster, source string) string {
	for _, snap := range b.ReplaySnapshot() {
		if snap.Source == source {
			return snap.Data
		}
	}
	return ""
}

func drainFrames(c *Client) string {
	var all strings.Builder
	for {
		select {
		case f := <-c.Ch:
			all.Write(f)
		default:
			return all.String()
		}
	}
}

// /bash and /exec output arrives as raw pipe reads; a read boundary inside a
// token must not let either half through, and one source's tail must not mix
// with another's.
func TestBroadcastChunkJoinsATokenSplitAcrossChunksPerSource(t *testing.T) {
	b := NewBroadcaster(64 * 1024)
	b.IdleFlush = time.Hour
	c := b.Register()

	line := "url=https://x-access-token:" + fakeStreamToken + "@github.com/o/r.git\n"
	cut := strings.Index(line, "FAKE") + 3
	b.BroadcastChunk("bash", line[:cut], ChunkOpts{Tee: false})
	b.BroadcastChunk("dev", "ready in 120ms ", ChunkOpts{Tee: false})
	b.BroadcastChunk("bash", line[cut:], ChunkOpts{Tee: false})

	frames := drainFrames(c)
	bash := replayOf(b, "bash")
	for _, out := range []string{frames, bash} {
		if strings.Contains(out, "FAKE") || strings.Contains(out, "x-access-token") {
			t.Fatalf("token reached the event stream: %q", out)
		}
	}
	if bash != "url=https://github.com/o/r.git\n" {
		t.Fatalf("bash replay = %q", bash)
	}
	if dev := replayOf(b, "dev"); dev != "ready in 120ms " {
		t.Fatalf("dev replay = %q", dev)
	}
}

// A prompt or progress line with no newline is held only until IdleFlush.
func TestBroadcastChunkFlushesAHeldTailWhenIdle(t *testing.T) {
	b := NewBroadcaster(64 * 1024)
	b.IdleFlush = 20 * time.Millisecond
	c := b.Register()

	b.BroadcastChunk("bash", "Password:", ChunkOpts{Tee: false})
	select {
	case f := <-c.Ch:
		t.Fatalf("partial word sent before the idle flush: %s", f)
	default:
	}
	select {
	case f := <-c.Ch:
		var msg struct{ Data string }
		body := strings.TrimPrefix(strings.SplitN(string(f), "\n", 3)[1], "data: ")
		if err := json.Unmarshal([]byte(body), &msg); err != nil || msg.Data != "Password:" {
			t.Fatalf("frame = %q (%v)", f, err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("held tail never flushed")
	}
}

func TestFlushSourceEmitsTheHeldTail(t *testing.T) {
	b := NewBroadcaster(64 * 1024)
	b.IdleFlush = time.Hour
	b.BroadcastChunk("install", "done https://u:"+fakeStreamToken+"@h/x", ChunkOpts{Tee: false})
	if got := replayOf(b, "install"); got != "done " {
		t.Fatalf("before flush: %q", got)
	}
	b.FlushSource("install")
	b.FlushSource("never-written")
	if got := replayOf(b, "install"); got != "done https://h/x" {
		t.Fatalf("after flush: %q", got)
	}
}

// Run with -race: concurrent writers, each its own stream, sharing sources
// and racing the idle flush.
func TestBroadcastChunkConcurrentSources(t *testing.T) {
	b := NewBroadcaster(1 << 20)
	b.IdleFlush = time.Millisecond
	c := b.Register()
	done := make(chan struct{})
	var frames strings.Builder
	go func() {
		for f := range c.Ch {
			frames.Write(f)
		}
		close(done)
	}()

	line := "remote: https://x-access-token:" + fakeStreamToken + "@github.com/o/r.git\n"
	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			source := fmt.Sprintf("task-%d", w%3)
			opts := ChunkOpts{Tee: false, Stream: fmt.Sprintf("pipe-%d", w)}
			for i := 0; i < 50; i++ {
				cut := (i*7 + w) % len(line)
				b.BroadcastChunk(source, line[:cut], opts)
				b.BroadcastChunk(source, line[cut:], opts)
			}
			b.FlushSource(source)
		}(w)
	}
	wg.Wait()
	time.Sleep(10 * time.Millisecond)
	b.Unregister(c)
	<-done
	if strings.Contains(frames.String(), "FAKEfake") {
		t.Fatal("token leaked under concurrent writers")
	}
}

// A task's stdout and stderr share its LogName; a stderr read landing between
// two halves of a stdout token must not break the token apart.
func TestBroadcastChunkKeepsPipesOfOneSourceApart(t *testing.T) {
	b := NewBroadcaster(64 * 1024)
	b.IdleFlush = time.Hour
	line := "token=" + fakeStreamToken + "\n"
	cut := strings.Index(line, "FAKE") + 5
	b.BroadcastChunk("dev", line[:cut], ChunkOpts{Tee: false, Stream: "stdout"})
	b.BroadcastChunk("dev", "warn: slow\n", ChunkOpts{Tee: false, Stream: "stderr"})
	b.BroadcastChunk("dev", line[cut:], ChunkOpts{Tee: false, Stream: "stdout"})
	got := replayOf(b, "dev")
	if strings.Contains(got, "FAKE") || strings.Contains(got, "fake") {
		t.Fatalf("token leaked: %q", got)
	}
	if got != "warn: slow\ntoken=ghs_***\n" {
		t.Fatalf("replay = %q", got)
	}
}
