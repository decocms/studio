package setup

import (
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
)

func noNetworkRetryDelays(t *testing.T) {
	t.Helper()
	prev := gitx.NetworkRetryDelays
	gitx.NetworkRetryDelays = []time.Duration{0, 0, 0, 0}
	t.Cleanup(func() { gitx.NetworkRetryDelays = prev })
}

type retryLog struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *retryLog) add(s string) {
	l.mu.Lock()
	l.b.WriteString(s)
	l.mu.Unlock()
}

func (l *retryLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A step that fails `failures` times with `message`, then succeeds. The count
// lives in a file because each attempt is a fresh process.
func flakyStep(t *testing.T, failures int, message string) []string {
	t.Helper()
	counter := filepath.Join(t.TempDir(), "count")
	script := `n=$(cat "$1" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$1"; ` +
		`if [ $n -le $2 ]; then echo "$3" >&2; exit 128; fi; echo ok`
	return []string{"sh", "-c", script, "sh", counter, strconv.Itoa(failures), message}
}

func TestCloneNetworkStepRetries(t *testing.T) {
	noNetworkRetryDelays(t)
	const dns = "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com"
	const auth = "fatal: Authentication failed for 'https://github.com/o/r.git/'"
	cases := []struct {
		name      string
		failures  int
		message   string
		wantCode  int
		wantTries int
	}{
		{"dns blip then success", 3, dns, 0, 4},
		{"dns down for every attempt", 9, dns, 128, 5},
		{"auth failure is terminal", 9, auth, 128, 1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var log retryLog
			res := runNetworkStepCapture(flakyStep(t, c.failures, c.message), CloneDeps{OnChunk: log.add})
			if res.code != c.wantCode {
				t.Fatalf("code %d, want %d\n%s", res.code, c.wantCode, log.String())
			}
			if tries := strings.Count(log.String(), "$ sh "); tries != c.wantTries {
				t.Fatalf("%d attempts, want %d\n%s", tries, c.wantTries, log.String())
			}
			if retries := strings.Count(log.String(), "retrying in"); retries != c.wantTries-1 {
				t.Fatalf("%d retry notices, want %d", retries, c.wantTries-1)
			}
		})
	}
}

// End to end: a clone whose host does not resolve retries on the shared
// schedule before failing, instead of giving up after a few seconds.
func TestSpawnCloneRetriesUnresolvableHost(t *testing.T) {
	noNetworkRetryDelays(t)
	var log retryLog
	res := SpawnClone(CloneDeps{
		RepoDir:  filepath.Join(t.TempDir(), "repo"),
		CloneUrl: "https://host.invalid/owner/repo.git",
		OnChunk:  log.add,
	})
	if res.Code == 0 {
		t.Fatal("clone of an unresolvable host succeeded")
	}
	out := log.String()
	if !strings.Contains(out, "Could not resolve host") {
		t.Skipf("resolver did not report a DNS failure here:\n%s", out)
	}
	if tries := strings.Count(out, "$ git "); tries != len(gitx.NetworkRetryDelays)+1 {
		t.Fatalf("%d clone attempts, want %d\n%s", tries, len(gitx.NetworkRetryDelays)+1, out)
	}
}
