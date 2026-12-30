package dispatch

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// shortOffline shrinks the check's clocks for one test.
func shortOffline(t *testing.T, probe func(context.Context, string) error) {
	t.Helper()
	saved := []time.Duration{stallAfter, probeHealthyWait, offlineBudget, offlineTick}
	savedBackoff, savedProbe := offlineBackoff, probeOutbound
	stallAfter, probeHealthyWait, offlineBudget, offlineTick =
		20*time.Millisecond, time.Hour, 100*time.Millisecond, 5*time.Millisecond
	offlineBackoff = []time.Duration{10 * time.Millisecond}
	probeOutbound = probe
	t.Cleanup(func() {
		stallAfter, probeHealthyWait, offlineBudget, offlineTick = saved[0], saved[1], saved[2], saved[3]
		offlineBackoff, probeOutbound = savedBackoff, savedProbe
	})
}

func quietRun() (*activeRun, *httptest.ResponseRecorder, context.Context) {
	ctx, cancel := context.WithCancel(context.Background())
	rec := httptest.NewRecorder()
	run := &activeRun{ctx: ctx, cancel: cancel, done: make(chan struct{})}
	run.attach(newBodyWriter(rec))
	return run, rec, ctx
}

// Today's outage: the run is quiet because its connect hangs, and the check
// is what notices. The chat is told at once, and the run ends with the reason.
func TestAQuietRunWithoutNetworkIsToldThenEnded(t *testing.T) {
	var probes atomic.Int32
	shortOffline(t, func(context.Context, string) error {
		probes.Add(1)
		return errors.New("i/o timeout")
	})
	run, rec, ctx := quietRun()
	state := &offlineState{}
	since := time.Now()
	stop := watchOffline(ctx, run, "run-1", "api.example.test:443",
		func() time.Time { return since }, state)
	defer stop()

	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the run was never ended")
	}
	if got := strings.Count(rec.Body.String(), `"stage":"sandbox-offline"`); got != 1 {
		t.Fatalf("status frames = %d, want 1: %q", got, rec.Body.String())
	}
	if !strings.Contains(state.get(), "[SANDBOX_UNREACHABLE] the sandbox lost its internet access: api.example.test:443") {
		t.Fatalf("reason = %q", state.get())
	}
	if probes.Load() < 2 {
		t.Fatalf("probes = %d: a failed check is retried before the run ends", probes.Load())
	}
}

// A blip: the check fails once and then passes. The run goes on.
func TestANetworkThatComesBackKeepsTheRun(t *testing.T) {
	var probes atomic.Int32
	shortOffline(t, func(context.Context, string) error {
		if probes.Add(1) == 1 {
			return errors.New("connection refused")
		}
		return nil
	})
	run, _, ctx := quietRun()
	state := &offlineState{}
	since := time.Now()
	stop := watchOffline(ctx, run, "run-1", "api.example.test:443",
		func() time.Time { return since }, state)
	time.Sleep(300 * time.Millisecond)
	stop()
	if ctx.Err() != nil || state.get() != "" {
		t.Fatalf("a network that came back ended the run: %q", state.get())
	}
	if probes.Load() != 2 {
		t.Fatalf("probes = %d, want 2 (the healthy wait is an hour)", probes.Load())
	}
}

// A run that keeps writing is never checked.
func TestATalkingRunIsNeverChecked(t *testing.T) {
	var probes atomic.Int32
	shortOffline(t, func(context.Context, string) error {
		probes.Add(1)
		return errors.New("unreachable")
	})
	run, _, ctx := quietRun()
	state := &offlineState{}
	stop := watchOffline(ctx, run, "run-1", "api.example.test:443",
		func() time.Time { return time.Now() }, state)
	time.Sleep(200 * time.Millisecond)
	stop()
	if probes.Load() != 0 || ctx.Err() != nil {
		t.Fatalf("probes = %d, ended = %v", probes.Load(), ctx.Err() != nil)
	}
}

func TestModelHostFollowsTheRunsBaseURL(t *testing.T) {
	cases := []struct {
		env  map[string]string
		want string
	}{
		{map[string]string{}, "api.anthropic.com:443"},
		{map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.example.test/api"}, "gateway.example.test:443"},
		{map[string]string{"ANTHROPIC_BASE_URL": "http://proxy.example.test:8080"}, "proxy.example.test:8080"},
		{map[string]string{"OPENAI_BASE_URL": "https://llm.example.test/v1"}, "llm.example.test:443"},
		{map[string]string{"ANTHROPIC_BASE_URL": "not a url"}, "api.anthropic.com:443"},
	}
	for _, c := range cases {
		if got := modelHost(c.env); got != c.want {
			t.Errorf("modelHost(%v) = %q, want %q", c.env, got, c.want)
		}
	}
}
