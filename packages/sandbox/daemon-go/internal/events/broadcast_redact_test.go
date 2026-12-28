package events

import (
	"strings"
	"testing"
)

// Whatever a writer forgets to redact, the replay that /_sandbox/events serves
// to a new subscriber and the live frame must not carry a URL credential.
func TestBroadcastChunkRedactsCredentials(t *testing.T) {
	const fake = "ghs" + "_FAKEfakeFAKEfake0123456789abcdefABCD"
	b := NewBroadcaster(64 * 1024)
	c := b.Register()
	b.BroadcastChunk("setup", "$ git clone https://x-access-token:"+fake+"@github.com/o/r.git /app\r\n", ChunkOpts{Tee: false})

	frame := string(<-c.Ch)
	for _, snap := range b.ReplaySnapshot() {
		frame += snap.Data
	}
	if strings.Contains(frame, fake) || strings.Contains(frame, "x-access-token") {
		t.Fatalf("credential reached the event stream: %s", frame)
	}
	if !strings.Contains(frame, "https://github.com/o/r.git") {
		t.Fatalf("expected the bare URL, got: %s", frame)
	}
}
