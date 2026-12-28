package setup

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/decocms/studio/sandbox-daemon/internal/events"
)

// Shaped like a GitHub App installation token; not a real one.
const fakeCloneToken = "ghs" + "_FAKEfakeFAKEfake0123456789abcdefABCD"

type chunkLog struct {
	mu sync.Mutex
	b  strings.Builder
}

func (c *chunkLog) add(s string) {
	c.mu.Lock()
	c.b.WriteString(s)
	c.mu.Unlock()
}

func (c *chunkLog) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.b.String()
}

func (c *chunkLog) BroadcastChunk(_, data string, _ ...events.ChunkOpts) { c.add(data) }
func (c *chunkLog) Emit(string, any)                                     {}

// A git remote that answers every request with 404, so each step fails fast
// after git has seen (and may repeat) the credentialed URL.
func notFoundRemote(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.NotFound(w, nil)
	}))
	t.Cleanup(srv.Close)
	return "http://x-access-token:" + fakeCloneToken + "@" + strings.TrimPrefix(srv.URL, "http://") + "/owner/repo.git"
}

func assertNoCredential(t *testing.T, out string) {
	t.Helper()
	for _, secret := range []string{fakeCloneToken, "x-access-token:", "FAKEfake"} {
		if strings.Contains(out, secret) {
			t.Fatalf("log leaked %q:\n%s", secret, out)
		}
	}
}

func TestCloneLogOmitsCredentials(t *testing.T) {
	cloneUrl := notFoundRemote(t)
	for _, branch := range []string{"", "feature-x"} {
		t.Run("branch="+branch, func(t *testing.T) {
			var log chunkLog
			res := SpawnClone(CloneDeps{
				RepoDir:  filepath.Join(t.TempDir(), "repo"),
				CloneUrl: cloneUrl,
				Branch:   branch,
				OnChunk:  log.add,
			})
			if res.Code == 0 {
				t.Fatal("clone against a 404 remote succeeded")
			}
			out := log.String()
			// The step did run and echo, with the URL minus its userinfo.
			if !strings.Contains(out, "$ git ") || !strings.Contains(out, "/owner/repo.git") {
				t.Fatalf("expected the git echo with the bare URL, got:\n%s", out)
			}
			assertNoCredential(t, out)
		})
	}
}

// The checkout path talks to `origin`, whose stored URL carries the token, so
// git's stderr is the channel to cover there.
func TestCheckoutLogOmitsCredentials(t *testing.T) {
	cloneUrl := notFoundRemote(t)
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "main")
	runGit(t, repo, "remote", "add", "origin", cloneUrl)

	var log chunkLog
	o := &Orchestrator{deps: OrchestratorDeps{RepoDir: repo, Broadcaster: &log}}
	if err := o.checkoutBranch("feature-x"); err == nil {
		t.Fatal("checkout against a 404 remote succeeded")
	}
	out := log.String()
	if !strings.Contains(out, "ls-remote") {
		t.Fatalf("expected the ls-remote echo, got:\n%s", out)
	}
	assertNoCredential(t, out)
}

func TestRunRedactedStepRedactsOutput(t *testing.T) {
	var log chunkLog
	code := runRedactedStep(context.Background(),
		[]string{"sh", "-c", `printf 'remote: https://x-access-token:%s@github.com/o/r.git\n' "$0" >&2`, fakeCloneToken},
		log.add, normalizeCarriageReturns,
	)
	if code != 0 {
		t.Fatalf("exit %d", code)
	}
	out := log.String()
	if !strings.Contains(out, "remote: https://github.com/o/r.git") {
		t.Fatalf("expected redacted output line, got:\n%s", out)
	}
	assertNoCredential(t, out)
}
