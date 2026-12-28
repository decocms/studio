package setup

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// A pushed branch must look pushed to `--not --remotes`, which the Freestyle
// retire sweep reads to decide whether a VM holds unsaved work.
func TestCloneTracksBranchesPushedAfterIt(t *testing.T) {
	origin := filepath.Join(t.TempDir(), "origin.git")
	runGit(t, t.TempDir(), "init", "-q", "--bare", "-b", "main", origin)
	seed := filepath.Join(t.TempDir(), "seed")
	runGit(t, t.TempDir(), "clone", "-q", origin, seed)
	runGit(t, seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one")
	runGit(t, seed, "push", "-q", "origin", "HEAD:main")

	for _, branch := range []string{"", "feature-x"} {
		t.Run("branch="+branch, func(t *testing.T) {
			repo := filepath.Join(t.TempDir(), "repo")
			res := SpawnClone(CloneDeps{
				RepoDir:  repo,
				CloneUrl: "file://" + origin,
				Branch:   branch,
				OnChunk:  func(string) {},
			})
			if res.Code != 0 {
				t.Fatalf("clone exit %d", res.Code)
			}
			// Not one branch for both runs: they share the origin, and their
			// commits are the same only when made in the same second.
			pushed := "pushed-later-" + branch
			runGit(t, repo, "checkout", "-q", "-B", pushed)
			runGit(t, repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "work")
			runGit(t, repo, "push", "-q", "-u", "origin", pushed)

			if got := runGit(t, repo, "log", "--branches", "--not", "--remotes", "--format=%H"); got != "" {
				t.Fatalf("pushed work still looks unpushed: %s", got)
			}
		})
	}
}
