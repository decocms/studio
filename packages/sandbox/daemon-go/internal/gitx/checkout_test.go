package gitx

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A remote where `feature` changes a file main already tracks and adds one main
// does not have.
func originWithFeatureChangingTrackedFile(t *testing.T) string {
	t.Helper()
	origin := filepath.Join(t.TempDir(), "origin")
	git(t, t.TempDir(), "init", "-q", "-b", "main", origin)
	git(t, origin, "config", "user.email", "t@example.com")
	git(t, origin, "config", "user.name", "t")
	writeFile(t, origin, "generated.json", "main\n")
	writeFile(t, origin, "untouched.txt", "same on both branches\n")
	git(t, origin, "add", ".")
	git(t, origin, "commit", "-q", "-m", "main")
	git(t, origin, "checkout", "-q", "-b", "feature")
	writeFile(t, origin, "generated.json", "feature\n")
	writeFile(t, origin, "added.txt", "only on feature\n")
	git(t, origin, "add", ".")
	git(t, origin, "commit", "-q", "-m", "feature")
	git(t, origin, "checkout", "-q", "main")
	return origin
}

// checkoutIn runs CheckoutBranch the way the orchestrator does: every step is
// the real git argv, spawned without a shell.
func checkoutIn(t *testing.T, repo, branch string) (error, string) {
	t.Helper()
	var log strings.Builder
	err := CheckoutBranch(CheckoutBranchParams{
		RepoDir: repo,
		Branch:  branch,
		RunStep: func(argv []string) int {
			err := exec.Command(argv[0], argv[1:]...).Run()
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				return exit.ExitCode()
			}
			if err != nil {
				t.Fatalf("spawn %v: %v", argv, err)
			}
			return 0
		},
		Log: func(message string) { log.WriteString(message) },
	})
	return err, log.String()
}

func currentBranch(t *testing.T, repo string) string {
	t.Helper()
	return strings.TrimSpace(git(t, repo, "rev-parse", "--abbrev-ref", "HEAD"))
}

func stashCount(t *testing.T, repo string) int {
	t.Helper()
	return len(strings.Fields(git(t, repo, "stash", "list", "--format=%H")))
}

// A dev server rewrites tracked generated files on every boot. When the target
// branch changes the same file, git refuses the switch, and the clone step used
// to end in clone-failed with nothing in the UI able to clear the tree.
func TestCheckoutBranchStashesChangesThatBlockTheSwitch(t *testing.T) {
	// A pod can have no git identity at all; the stash must not need one.
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	origin := originWithFeatureChangingTrackedFile(t)
	repo := shallowCloneOfMain(t, origin)
	git(t, repo, "config", "--unset", "user.email")
	git(t, repo, "config", "--unset", "user.name")
	git(t, repo, "config", "user.useConfigOnly", "true")
	writeFile(t, repo, "generated.json", "rewritten by the dev server\n")

	err, log := checkoutIn(t, repo, "feature")
	if err != nil {
		t.Fatalf("checkout must recover from a dirty tree: %v", err)
	}
	if got := currentBranch(t, repo); got != "feature" {
		t.Fatalf("branch: got %q, want feature", got)
	}
	if got := read(t, repo, "generated.json"); got != "feature\n" {
		t.Fatalf("the tree must be the target branch's, got %q", got)
	}
	if got := git(t, repo, "show", "stash@{0}:generated.json"); got != "rewritten by the dev server\n" {
		t.Fatalf("the blocked change must survive in the stash, got %q", got)
	}
	if !strings.Contains(log, "stash") {
		t.Fatalf("the sandbox log must say where the changes went, got %q", log)
	}
}

// Git already carries a change the target branch does not touch. Stashing it
// too would hide work that was never in the way.
func TestCheckoutBranchCarriesChangesThatDoNotBlock(t *testing.T) {
	origin := originWithFeatureChangingTrackedFile(t)
	repo := shallowCloneOfMain(t, origin)
	writeFile(t, repo, "untouched.txt", "edited locally\n")

	if err, _ := checkoutIn(t, repo, "feature"); err != nil {
		t.Fatal(err)
	}
	if got := read(t, repo, "untouched.txt"); got != "edited locally\n" {
		t.Fatalf("an unblocking change rides along, got %q", got)
	}
	if n := stashCount(t, repo); n != 0 {
		t.Fatalf("nothing blocked, so nothing is stashed; got %d entries", n)
	}
}

// Only the blocking edit goes to the stash; an edit the target does not touch
// stays in the tree, as it would if nothing had blocked.
func TestCheckoutBranchStashesOnlyTheBlockingChanges(t *testing.T) {
	origin := originWithFeatureChangingTrackedFile(t)
	// A name that is a glob matching untouched.txt as a pathspec: it must stash
	// this file alone.
	const glob = "untouch*"
	writeFile(t, origin, glob, "main\n")
	git(t, origin, "add", ".")
	git(t, origin, "commit", "-q", "-m", "glob on main")
	git(t, origin, "checkout", "-q", "feature")
	git(t, origin, "merge", "-q", "main")
	writeFile(t, origin, glob, "feature\n")
	git(t, origin, "commit", "-q", "-am", "glob on feature")
	git(t, origin, "checkout", "-q", "main")
	repo := shallowCloneOfMain(t, origin)
	writeFile(t, repo, glob, "rewritten by the dev server\n")
	writeFile(t, repo, "untouched.txt", "edited locally\n")

	if err, _ := checkoutIn(t, repo, "feature"); err != nil {
		t.Fatal(err)
	}
	if got := read(t, repo, "untouched.txt"); got != "edited locally\n" {
		t.Fatalf("the unblocking edit must stay in the tree, got %q", got)
	}
	if got := git(t, repo, "stash", "show", "--name-only", "stash@{0}"); strings.TrimSpace(got) != glob {
		t.Fatalf("the stash must hold only the blocking file, got %q", got)
	}
}

// An untracked file in the target's way still blocks after the stash. The tree
// must come back as it was, not stay half-emptied on the old branch.
func TestCheckoutBranchRestoresTheTreeWhenTheRetryFails(t *testing.T) {
	origin := originWithFeatureChangingTrackedFile(t)
	repo := shallowCloneOfMain(t, origin)
	writeFile(t, repo, "generated.json", "rewritten by the dev server\n")
	writeFile(t, repo, "added.txt", "untracked, and feature adds this path\n")

	if err, _ := checkoutIn(t, repo, "feature"); err == nil {
		t.Fatal("an untracked file in the way is still a failed checkout")
	}
	if got := currentBranch(t, repo); got != "main" {
		t.Fatalf("branch: got %q, want main", got)
	}
	if got := read(t, repo, "generated.json"); got != "rewritten by the dev server\n" {
		t.Fatalf("the stashed change must be back in the tree, got %q", got)
	}
	if n := stashCount(t, repo); n != 0 {
		t.Fatalf("the stash must be popped again; got %d entries", n)
	}
}

// With nothing tracked to stash, the retry path must not pop a stash that was
// already there: that would drop someone's older work onto the tree.
func TestCheckoutBranchLeavesAnOlderStashAlone(t *testing.T) {
	origin := originWithFeatureChangingTrackedFile(t)
	repo := shallowCloneOfMain(t, origin)
	writeFile(t, repo, "untouched.txt", "older work\n")
	git(t, repo, "stash", "push", "-q")
	writeFile(t, repo, "added.txt", "untracked, and feature adds this path\n")

	if err, _ := checkoutIn(t, repo, "feature"); err == nil {
		t.Fatal("an untracked file in the way is still a failed checkout")
	}
	if n := stashCount(t, repo); n != 1 {
		t.Fatalf("the older stash must be untouched; got %d entries", n)
	}
	if got := read(t, repo, "untouched.txt"); got != "same on both branches\n" {
		t.Fatalf("the older stash must not be applied, got %q", got)
	}
}
