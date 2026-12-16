package setup

import (
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/config"
	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/lifecycle"
	"github.com/decocms/studio/sandbox-daemon/internal/proc"
)

type checkoutLogBroadcaster struct {
	mu  sync.Mutex
	log strings.Builder
}

func (b *checkoutLogBroadcaster) BroadcastChunk(_, data string, _ ...events.ChunkOpts) {
	b.mu.Lock()
	b.log.WriteString(data)
	b.mu.Unlock()
}
func (b *checkoutLogBroadcaster) Emit(string, any) {}

func (b *checkoutLogBroadcaster) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.log.String()
}

// A branch change whose checkout fails must not leave the previous branch's
// dev server answering on the preview URL: it is stopped, and the sandbox
// reports clone-failed rather than the serving state it had before.
func TestFailedCheckoutStopsTheDevServer(t *testing.T) {
	repo := t.TempDir()
	for _, args := range [][]string{
		{"init", "-q", "-b", "main"},
		// A remote that is not a repository: ls-remote fails with a
		// non-network error, which is terminal without retries.
		{"remote", "add", "origin", filepath.Join(t.TempDir(), "missing.git")},
	} {
		if out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}

	cloneUrl := "https://github.com/owner/repo.git"
	branch := "feature-x"
	store := config.NewStore()
	store.Hydrate(&config.TenantConfig{Git: &config.GitConfig{Repository: &config.GitRepository{
		CloneUrl: &cloneUrl, Branch: &branch,
	}}})

	b := &checkoutLogBroadcaster{}
	tasks := proc.NewTaskManager(proc.TaskManagerDeps{
		LogsDir:        t.TempDir(),
		BroadcastChunk: func(string, string, string, bool) {},
	})
	t.Cleanup(tasks.Shutdown)
	life := lifecycle.New(b)
	o := &Orchestrator{deps: OrchestratorDeps{
		RepoDir:     repo,
		LogsDir:     t.TempDir(),
		Store:       store,
		Broadcaster: b,
		Lifecycle:   life,
		TaskManager: tasks,
	}}

	// The previous branch's dev server, serving.
	tasks.Spawn(proc.TaskSpec{Command: "sleep 60", Mode: "pipe", LogName: "dev"})
	if _, _, ok := tasks.RunningCommandByLogName("dev"); !ok {
		t.Fatal("dev task did not start")
	}
	life.Transition(events.LifecycleState{Phase: events.PhaseRunning, Port: 3000})

	done := make(chan bool, 1)
	go func() { done <- o.stepCloneInner() }()
	select {
	case ok := <-done:
		if ok {
			t.Fatal("clone step succeeded with an unreachable remote")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("clone step did not finish")
	}

	if got := life.Current(); got.Phase != events.PhaseCloneFailed || got.Error == "" {
		t.Fatalf("lifecycle = %+v, want clone-failed with an error", got)
	}
	if _, _, ok := tasks.RunningCommandByLogName("dev"); ok {
		t.Fatal("the previous branch's dev server is still running")
	}
	o.mu.Lock()
	interrupted := o.interruptedRunning
	o.mu.Unlock()
	if interrupted.Phase != "" {
		t.Fatalf("interrupted running state kept: %+v", interrupted)
	}
	if !strings.Contains(b.String(), "stopping the dev server") {
		t.Fatalf("log does not say the dev server was stopped:\n%s", b.String())
	}
}
