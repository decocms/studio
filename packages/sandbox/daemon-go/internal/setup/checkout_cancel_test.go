package setup

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
)

// A repo whose origin refuses connections, so the checkout probe fails with a
// retryable network error and then sits in its (here: hour-long) backoff.
func repoWithUnreachableOrigin(t *testing.T) string {
	t.Helper()
	prev := gitx.NetworkRetryDelays
	gitx.NetworkRetryDelays = []time.Duration{time.Hour}
	t.Cleanup(func() { gitx.NetworkRetryDelays = prev })

	srv := httptest.NewServer(nil)
	url := srv.URL + "/owner/repo.git"
	srv.Close() // the port now refuses connections
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "main")
	runGit(t, repo, "remote", "add", "origin", url)
	return repo
}

func newCancellableOrchestrator(repo string, log *chunkLog) *Orchestrator {
	o := &Orchestrator{deps: OrchestratorDeps{RepoDir: repo, Broadcaster: log}}
	o.ctx, o.cancel = context.WithCancel(context.Background())
	return o
}

// startCheckout runs checkoutBranch in the background and returns once its
// probe is waiting to retry.
func startCheckout(t *testing.T, o *Orchestrator, log *chunkLog, branch string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- o.checkoutBranch(branch) }()
	deadline := time.Now().Add(30 * time.Second)
	for !strings.Contains(log.String(), "retrying in") {
		if time.Now().After(deadline) {
			t.Fatalf("probe never reached its retry wait:\n%s", log.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	return done
}

func wantAbandoned(t *testing.T, done <-chan error) {
	t.Helper()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want an abandoned checkout", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("checkout kept waiting")
	}
}

// A branch switch while the previous branch's probe is retrying drops that
// checkout instead of queueing behind its backoff.
func TestStaleCheckoutIsDroppedWhenTheBranchMovesOn(t *testing.T) {
	var log chunkLog
	o := newCancellableOrchestrator(repoWithUnreachableOrigin(t), &log)
	done := startCheckout(t, o, &log, "feature-b")

	o.dropStaleCheckout("feature-b") // same branch: keeps going
	select {
	case err := <-done:
		t.Fatalf("checkout of the configured branch was dropped: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	o.dropStaleCheckout("feature-c")
	wantAbandoned(t, done)
	if strings.Count(log.String(), "$ git ") != 1 {
		t.Fatalf("ran git again after the drop:\n%s", log.String())
	}
}

// Shutdown ends the retry wait and reports the checkout stopped, so the
// shutdown sync can publish without a fetch or checkout running under it.
func TestShutdownStopsACheckoutInItsRetryWait(t *testing.T) {
	var log chunkLog
	o := newCancellableOrchestrator(repoWithUnreachableOrigin(t), &log)
	done := startCheckout(t, o, &log, "feature-b")
	if !o.Shutdown(10 * time.Second) {
		t.Fatal("Shutdown timed out waiting for the checkout")
	}
	wantAbandoned(t, done)
	// Nothing starts after Shutdown either.
	if err := o.checkoutBranch("feature-d"); !errors.Is(err, context.Canceled) {
		t.Fatalf("checkout after Shutdown: %v", err)
	}
}
