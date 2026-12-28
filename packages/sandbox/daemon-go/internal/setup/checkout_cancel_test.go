package setup

import (
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/config"
	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
	"github.com/decocms/studio/sandbox-daemon/internal/lifecycle"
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
	if res := o.Shutdown(10 * time.Second); !res.Drained || res.TreeStep != "" {
		t.Fatalf("Shutdown = %+v, want drained with no tree step", res)
	}
	wantAbandoned(t, done)
	// Nothing starts after Shutdown either.
	if err := o.checkoutBranch("feature-d"); !errors.Is(err, context.Canceled) {
		t.Fatalf("checkout after Shutdown: %v", err)
	}
}

// hangingRemote is an http remote that accepts connections and never answers,
// like a fetch stuck on a slow network.
func hangingRemote(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		for _, c := range conns {
			c.Close()
		}
		mu.Unlock()
	})
	return "http://" + ln.Addr().String() + "/owner/repo.git"
}

func waitForLog(t *testing.T, log *chunkLog, want string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !strings.Contains(log.String(), want) {
		if time.Now().After(deadline) {
			t.Fatalf("log never showed %q:\n%s", want, log.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A network step stuck mid-request must not hold up the shutdown publish: it
// never writes the tree, so Shutdown kills it instead of waiting it out.
func TestShutdownKillsAHangingNetworkStep(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "main")
	runGit(t, repo, "remote", "add", "origin", hangingRemote(t))
	var log chunkLog
	o := newCancellableOrchestrator(repo, &log)
	done := make(chan error, 1)
	go func() { done <- o.checkoutBranch("feature-b") }()
	waitForLog(t, &log, "ls-remote")
	time.Sleep(200 * time.Millisecond) // let git connect and block

	start := time.Now()
	res := o.Shutdown(10 * time.Second)
	if !res.Drained || res.TreeStep != "" {
		t.Fatalf("Shutdown = %+v, want drained with no tree step", res)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("Shutdown waited %s on a network step", took)
	}
	wantAbandoned(t, done)
}

// Only a step writing the tree holds the publish back, and Shutdown names it.
// No tree write starts once Shutdown has run.
func TestShutdownReportsATreeWriteStillRunning(t *testing.T) {
	var log chunkLog
	o := newCancellableOrchestrator(t.TempDir(), &log)
	o.checkoutBranchName = "feature-b"
	release := make(chan struct{})
	started := make(chan struct{})
	writing := make(chan struct{})
	go func() {
		defer close(writing)
		defer o.beginGitOp()()
		o.writeTree(o.ctx, "checkout refs/remotes/origin/feature-b", func() int {
			close(started)
			<-release
			return 0
		})
	}()
	<-started

	res := o.Shutdown(50 * time.Millisecond)
	if res.Drained || res.TreeStep != "checkout refs/remotes/origin/feature-b" || res.Branch != "feature-b" {
		t.Fatalf("Shutdown = %+v, want the running tree step", res)
	}
	close(release)
	<-writing

	if _, err := o.writeTree(o.ctx, "checkout x", func() int {
		t.Fatal("a tree write started after Shutdown")
		return 0
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("writeTree after Shutdown: %v", err)
	}
}

// A clone killed by Shutdown is not a failed clone: the phase stays cloning
// (which also keeps the shutdown publish off the partial tree).
func TestShutdownDuringCloneIsNotCloneFailed(t *testing.T) {
	cloneUrl := hangingRemote(t)
	store := config.NewStore()
	store.Hydrate(&config.TenantConfig{Git: &config.GitConfig{Repository: &config.GitRepository{
		CloneUrl: &cloneUrl,
	}}})
	var log chunkLog
	life := lifecycle.New(&log)
	o := newCancellableOrchestrator(filepath.Join(t.TempDir(), "repo"), &log)
	o.deps.LogsDir = t.TempDir()
	o.deps.Store = store
	o.deps.Lifecycle = life

	done := make(chan bool, 1)
	go func() { done <- o.stepCloneInner() }()
	waitForLog(t, &log, "$ git")
	time.Sleep(200 * time.Millisecond)

	if res := o.Shutdown(10 * time.Second); !res.Drained {
		t.Fatalf("Shutdown = %+v, want the clone stopped", res)
	}
	select {
	case ok := <-done:
		if ok {
			t.Fatal("clone step reported success")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("clone step kept running")
	}
	if phase := life.Current().Phase; phase != events.PhaseCloning {
		t.Fatalf("phase = %s, want cloning", phase)
	}
	if !strings.Contains(log.String(), "clone stopped") {
		t.Fatalf("log does not say the clone stopped:\n%s", log.String())
	}
}
