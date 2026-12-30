package dispatch

import (
	"context"
	"crypto/tls"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"sync"
	"time"
)

// A sandbox can lose its outbound network while Studio still reaches it. The
// harness then waits on a connect that never completes, writing nothing: with
// packets dropped, Claude Code reports no retry for over a minute. So once a
// run has written nothing for `stallAfter`, the daemon checks whether it can
// still reach the model's host. Only then: a quiet run is checked, a talking
// one never is.
//
// A failed check is said at once (`offlineStatusFrame`), checked again with
// backoff, and ends the run as `offlineCode` once it has failed for
// `offlineBudget`: the harness could not have done anything meanwhile, and
// Studio continues the turn on a new sandbox instead of a chat that spins.
// Variables only so the test can shorten them.
var (
	stallAfter       = 5 * time.Second
	probeTimeout     = 3 * time.Second
	probeHealthyWait = 30 * time.Second
	offlineBudget    = 60 * time.Second
	offlineBackoff   = []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second}
	offlineTick      = time.Second
)

// Terminal code for a run ended because the sandbox lost its outbound
// network. TypeScript half: `SANDBOX_OFFLINE_TERMINAL_CODE` in
// packages/sandbox/dispatch/error-codes.ts.
const offlineCode = "sandbox_offline"

// The run-status chunk the chat shows while the check fails. Its stage is
// `sandbox-offline` in apps/api's run-status-stage.ts; the chunk never becomes
// part of the message.
var offlineStatusFrame = []byte(`{"chunks":[{"type":"data-run-status","id":"run-status","data":{"stage":"sandbox-offline"}}]}` + "\n")

// probeOutbound opens a TLS connection to `host`. Variable for the tests.
var probeOutbound = func(ctx context.Context, host string) error {
	dialer := &tls.Dialer{
		NetDialer: &net.Dialer{},
		Config:    &tls.Config{ServerName: hostOnly(host)},
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	conn, err := dialer.DialContext(ctx, "tcp", host)
	if err != nil {
		return err
	}
	return conn.Close()
}

func hostOnly(hostport string) string {
	host, _, err := net.SplitHostPort(hostport)
	if err != nil {
		return hostport
	}
	return host
}

// modelHost is where the run's model requests go, as host:port: the base URL
// its env points the harness at, or Anthropic's API.
func modelHost(env map[string]string) string {
	for _, key := range []string{"ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"} {
		u, err := url.Parse(env[key])
		if err != nil || u.Hostname() == "" {
			continue
		}
		port := u.Port()
		if port == "" {
			port = "443"
			if u.Scheme == "http" {
				port = "80"
			}
		}
		return net.JoinHostPort(u.Hostname(), port)
	}
	return "api.anthropic.com:443"
}

// offlineState is what a run's check found: why it ended the run, if it did.
type offlineState struct {
	mu     sync.Mutex
	reason string
}

func (o *offlineState) set(reason string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.reason = reason
}

func (o *offlineState) get() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.reason
}

// watchOffline checks `host` while the run is quiet, until ctx ends or it
// gives up on the network: then it records why in `state` and cancels the run.
// `lastFrame` is when the harness last wrote a frame. The returned stop joins
// the goroutine.
func watchOffline(
	ctx context.Context,
	entry *activeRun,
	runId string,
	host string,
	lastFrame func() time.Time,
	state *offlineState,
) func() {
	ctx, cancel := context.WithCancel(ctx)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(offlineTick)
		defer ticker.Stop()
		var offlineSince, nextProbe time.Time
		failures := 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			now := time.Now()
			if now.Sub(lastFrame()) < stallAfter {
				offlineSince, nextProbe, failures = time.Time{}, time.Time{}, 0
				continue
			}
			if now.Before(nextProbe) {
				continue
			}
			err := probeOutbound(ctx, host)
			if ctx.Err() != nil {
				return
			}
			now = time.Now()
			if err == nil {
				offlineSince, failures = time.Time{}, 0
				nextProbe = now.Add(probeHealthyWait)
				continue
			}
			if offlineSince.IsZero() {
				offlineSince = now
				slog.Warn("dispatch sandbox offline", "run_id", runId, "host", host, "err", err)
				entry.emit(offlineStatusFrame)
			}
			if now.Sub(offlineSince) >= offlineBudget {
				state.set(fmt.Sprintf(
					"[SANDBOX_UNREACHABLE] the sandbox lost its internet access: %s did not answer for %ds",
					host, int(offlineBudget.Seconds())))
				slog.Warn("dispatch sandbox offline; ending run", "run_id", runId, "host", host)
				entry.cancel()
				return
			}
			nextProbe = now.Add(offlineBackoff[min(failures, len(offlineBackoff)-1)])
			failures++
		}
	}()
	return func() {
		cancel()
		<-stopped
	}
}
