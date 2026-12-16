package gitx

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ResolveRemoteDefaultBranch reads origin/HEAD, falling back to main.
func ResolveRemoteDefaultBranch(repoDir string) string {
	base, ok := Try([]string{"symbolic-ref", "--short", "refs/remotes/origin/HEAD"}, RunOpts{Cwd: repoDir})
	if ok {
		base = strings.TrimSpace(base)
		base = strings.TrimPrefix(base, "origin/")
		if base != "" {
			return base
		}
	}
	return "main"
}

func localBranchExists(repoDir, branch string) bool {
	_, ok := Try([]string{"show-ref", "--verify", "--quiet", "refs/heads/" + branch}, RunOpts{Cwd: repoDir})
	return ok
}

type CheckoutBranchParams struct {
	RepoDir string
	Branch  string
	// RunStep spawns git argv directly. No shell: `branch` is config-supplied
	// and git permits `;`, `$` and backticks in ref names.
	RunStep func(argv []string) int
	// RunNetwork runs a step that talks to the remote (the `ls-remote` probe,
	// the fetch) and returns its exit code and output, so a transient network
	// failure can be told apart from an auth or not-found error and retried.
	// It should kill the step when Ctx is done: these steps never write the
	// working tree, so stopping one costs nothing. Optional: without it those
	// steps go through RunStep and are not retried.
	RunNetwork func(argv []string) (int, string)
	Log        func(message string)
	// Ctx abandons the checkout: a retry wait returns at once and no further
	// step starts. Cancelled on shutdown and when the configured branch moves
	// on. Nil means context.Background().
	Ctx context.Context
	// WriteTree runs write, the steps that change the working tree (the
	// checkout and the stash around it), or returns ctx.Err() without running
	// it once ctx is done. step names it for logs. Optional; the orchestrator
	// sets it so shutdown can tell whether a tree write is in flight and know
	// that none starts after it cancels.
	WriteTree func(ctx context.Context, step string, write func() int) (int, error)
}

func (p CheckoutBranchParams) ctx() context.Context {
	if p.Ctx == nil {
		return context.Background()
	}
	return p.Ctx
}

const lsRemoteNoMatch = 2

// NetworkRetryDelays is the wait before each retry of a git network step that
// failed on the network: five attempts spread over about a minute, enough to
// ride out a DNS blip or a dropped connection on a pod that just started. Used
// by the checkout probe here and by the clone path (setup/clone.go). A var so
// tests can run without sleeping.
var NetworkRetryDelays = []time.Duration{4 * time.Second, 8 * time.Second, 16 * time.Second, 32 * time.Second}

// transientNetworkErrors are git/curl messages for failures that a retry can
// fix. Auth failures and a missing repository are not here: they stay
// terminal. Shared by the checkout probe and the clone path.
var transientNetworkErrors = []string{
	"Could not resolve host",
	"early EOF",
	"unexpected disconnect",
	"Connection reset by peer",
	"Connection timed out",
	"Connection refused",
	"Failed to connect to",
	"Operation too slow",
	"transfer closed with",
	"RPC failed",
	"the remote end hung up",
	"TLS connection was non-properly terminated",
	"gnutls_handshake() failed",
	"The requested URL returned error: 502",
	"The requested URL returned error: 503",
	"The requested URL returned error: 504",
}

// IsTransientNetworkError reports whether git output names a failure worth
// retrying.
func IsTransientNetworkError(output string) bool {
	for _, e := range transientNetworkErrors {
		if strings.Contains(output, e) {
			return true
		}
	}
	return false
}

// RetryNetwork runs a git network step until it succeeds, fails with output
// that is not a network error (auth, not found, a missing branch: terminal), or
// NetworkRetryDelays runs out. onRetry, when set, is called before each wait
// with the delay, the attempt about to run (2-based) and the attempt count.
//
// When ctx is done, a wait in progress ends at once and no further attempt
// runs: RetryNetwork returns the last attempt's result with ctx.Err(). A step
// already running is up to run to stop (SpawnStepArgvContext kills it); one
// that fails after ctx is done is reported as ctx.Err() too, not retried.
func RetryNetwork(ctx context.Context, run func() (int, string), onRetry func(delay time.Duration, attempt, attempts int)) (int, string, error) {
	if err := ctx.Err(); err != nil {
		return -1, "", err
	}
	code, output := run()
	for i, delay := range NetworkRetryDelays {
		if code != 0 && ctx.Err() != nil {
			return code, output, ctx.Err()
		}
		if code == 0 || !IsTransientNetworkError(output) {
			break
		}
		if onRetry != nil {
			onRetry(delay, i+2, len(NetworkRetryDelays)+1)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return code, output, ctx.Err()
		case <-timer.C:
		}
		code, output = run()
	}
	if code != 0 && ctx.Err() != nil {
		return code, output, ctx.Err()
	}
	return code, output, nil
}

// runNetworkStep runs one step that talks to the remote, retrying network
// failures with backoff. Exit codes in answers (ls-remote's 2: no such branch)
// return at once, as does any failure whose output is not a network error. The
// error is non-nil only when p.Ctx abandoned the checkout.
func runNetworkStep(p CheckoutBranchParams, argv []string, answers ...int) (int, error) {
	ctx := p.ctx()
	if p.RunNetwork == nil {
		if err := ctx.Err(); err != nil {
			return -1, err
		}
		return p.RunStep(argv), nil
	}
	code, _, err := RetryNetwork(ctx, func() (int, string) {
		code, output := p.RunNetwork(argv)
		for _, a := range answers {
			if code == a {
				output = ""
			}
		}
		return code, output
	}, func(delay time.Duration, attempt, attempts int) {
		if p.Log != nil {
			p.Log(fmt.Sprintf("\r\n[orchestrator] network error reaching the remote, retrying in %s (attempt %d/%d)\r\n",
				delay, attempt, attempts))
		}
	})
	return code, err
}

// probeRemoteBranch runs the `ls-remote --exit-code` probe. Exit 0 (found)
// and 2 (no such branch) are answers.
func probeRemoteBranch(p CheckoutBranchParams, argv []string) (int, error) {
	return runNetworkStep(p, argv, lsRemoteNoMatch)
}

// switchTree runs checkoutStashingBlockers through p.WriteTree. Once started
// it runs to the end: a checkout or stash cut off halfway leaves a tree worse
// than either branch.
func (p CheckoutBranchParams) switchTree(target string, checkout []string) (int, error) {
	write := func() int { return checkoutStashingBlockers(p, target, checkout) }
	if p.WriteTree != nil {
		return p.WriteTree(p.ctx(), "checkout "+target, write)
	}
	if err := p.ctx().Err(); err != nil {
		return -1, err
	}
	return write(), nil
}

// abandoned wraps the reason a checkout stopped early. Callers test it with
// errors.Is(err, context.Canceled).
func abandoned(branch string, err error) error {
	return fmt.Errorf("checkout of %s abandoned: %w", branch, err)
}

// CheckoutBranch checks out `branch` in an existing clone: remote branch →
// fetch+reset, local-only → checkout, absent → fork from default branch.
func CheckoutBranch(p CheckoutBranchParams) error {
	if err := AssertValidRemoteBranchName(p.Branch); err != nil {
		return err
	}
	if head, ok := Try([]string{"rev-parse", "--abbrev-ref", "HEAD"}, RunOpts{Cwd: p.RepoDir}); ok {
		if strings.TrimSpace(head) == p.Branch {
			return nil
		}
	}
	git := func(extra ...string) []string {
		return append(CheckoutBaseArgv(p.RepoDir), extra...)
	}
	refspec := func(b string) string {
		return fmt.Sprintf("+refs/heads/%s:refs/remotes/origin/%s", b, b)
	}

	probe, err := probeRemoteBranch(p, git("ls-remote", "--exit-code", "--heads", "origin", p.Branch))
	if err != nil {
		return abandoned(p.Branch, err)
	}

	if probe == 0 {
		code, err := runNetworkStep(p, git("fetch", "--depth", "1", "origin", refspec(p.Branch)))
		if err != nil {
			return abandoned(p.Branch, err)
		}
		if code != 0 {
			return fmt.Errorf("git fetch origin %s exited %d", p.Branch, code)
		}
		code, err = p.switchTree("refs/remotes/origin/"+p.Branch, git("checkout", "-B", p.Branch, "refs/remotes/origin/"+p.Branch))
		if err != nil {
			return abandoned(p.Branch, err)
		}
		if code != 0 {
			return fmt.Errorf("git checkout -B %s exited %d", p.Branch, code)
		}
		return nil
	}

	if probe == lsRemoteNoMatch {
		if err := p.ctx().Err(); err != nil {
			return abandoned(p.Branch, err)
		}
		if localBranchExists(p.RepoDir, p.Branch) {
			p.Log(fmt.Sprintf("[orchestrator] branch '%s' not on remote; checking out local branch\r\n", p.Branch))
			code, err := p.switchTree("refs/heads/"+p.Branch, git("checkout", p.Branch))
			if err != nil {
				return abandoned(p.Branch, err)
			}
			if code != 0 {
				return fmt.Errorf("git checkout %s exited %d", p.Branch, code)
			}
			return nil
		}
		defaultBranch := ResolveRemoteDefaultBranch(p.RepoDir)
		if !IsSafeRefName(defaultBranch) {
			return fmt.Errorf("refusing unsafe default branch name %q", defaultBranch)
		}
		p.Log(fmt.Sprintf("[orchestrator] branch '%s' not on remote; creating from default branch '%s'\r\n", p.Branch, defaultBranch))
		code, err := runNetworkStep(p, git("fetch", "--depth", "1", "origin", refspec(defaultBranch)))
		if err != nil {
			return abandoned(p.Branch, err)
		}
		if code != 0 {
			return fmt.Errorf("git fetch origin %s exited %d", defaultBranch, code)
		}
		code, err = p.switchTree("refs/remotes/origin/"+defaultBranch, git("checkout", "-B", p.Branch, "refs/remotes/origin/"+defaultBranch))
		if err != nil {
			return abandoned(p.Branch, err)
		}
		if code != 0 {
			return fmt.Errorf("git checkout -B %s exited %d", p.Branch, code)
		}
		return nil
	}

	return fmt.Errorf("git ls-remote --heads origin %s exited %d", p.Branch, probe)
}

// checkoutStashingBlockers runs one checkout and, when uncommitted changes to
// tracked files block it, stashes those files and tries once more.
//
// A sandbox tree is dirty without anyone editing it: a dev server rewrites the
// generated files a repo tracks on every boot. Git refuses to switch when the
// target branch changes one of them, and that failure is terminal for the clone
// step, with nothing in the UI able to clear the tree.
//
// Stash, not discard: the same refusal protects real edits, and the daemon
// cannot tell the two apart. Only the files `target` changes: every other edit
// still rides along to the new branch, as it does when nothing blocks.
func checkoutStashingBlockers(p CheckoutBranchParams, target string, checkout []string) int {
	code := p.RunStep(checkout)
	if code == 0 {
		return code
	}
	blockers := editsTargetChanges(p.RepoDir, target)
	if len(blockers) == 0 {
		return code
	}
	stashHead := func() string {
		sha, _ := Try([]string{"rev-parse", "-q", "--verify", "refs/stash"}, RunOpts{Cwd: p.RepoDir})
		return strings.TrimSpace(sha)
	}
	before := stashHead()
	stash := append(CheckoutBaseArgv(p.RepoDir), "stash", "push", "-m", "before checkout of "+p.Branch, "--")
	for _, path := range blockers {
		stash = append(stash, ":(literal)"+path)
	}
	// `stash push` exits 0 with nothing to save, so the ref is what says whether
	// an entry exists. Popping without one would apply somebody's older stash.
	if p.RunStep(stash) != 0 || stashHead() == before {
		return code
	}
	p.Log("[orchestrator] uncommitted changes blocked the checkout; they are in `git stash list`, retrying\r\n")
	if retry := p.RunStep(checkout); retry != 0 {
		p.RunStep(append(CheckoutBaseArgv(p.RepoDir), "stash", "pop"))
		return retry
	}
	return 0
}

// editsTargetChanges lists tracked files edited since HEAD that `target` also
// changes: the edits git refuses to overwrite.
func editsTargetChanges(repoDir, target string) []string {
	names := func(args ...string) []string {
		out, ok := Try(append([]string{"diff", "--name-only", "-z", "--no-renames"}, args...), RunOpts{Cwd: repoDir})
		if !ok {
			return nil
		}
		return strings.FieldsFunc(out, func(r rune) bool { return r == 0 })
	}
	changedByTarget := map[string]bool{}
	for _, path := range names("HEAD", target) {
		changedByTarget[path] = true
	}
	var blockers []string
	for _, path := range names("HEAD") {
		if changedByTarget[path] {
			blockers = append(blockers, path)
		}
	}
	return blockers
}

// CheckoutBaseArgv is the argv prefix for checkout's git steps.
func CheckoutBaseArgv(repoDir string) []string {
	return []string{
		"git",
		"-c", "safe.directory=*",
		"-c", "credential.helper=",
		"-c", "http.connectTimeout=10",
		"-c", "http.lowSpeedLimit=1",
		"-c", "http.lowSpeedTime=10",
		"-C", repoDir,
	}
}

// The protected branch list is a plain data file, not interpolated into the
// script, so an unusual (but valid) ref name can't inject shell syntax here.
const protectedBranchHook = `#!/bin/sh
protected="$(dirname "$0")/protected-branches"
while IFS=' ' read -r _local_ref _local_sha remote_ref _remote_sha; do
  branch="${remote_ref#refs/heads/}"
  if grep -qxF "$branch" "$protected" 2>/dev/null; then
    echo "error: pushing to '$branch' is not allowed from a sandbox" >&2
    exit 1
  fi
done
exit 0
`

// ProtectedBranches lists branches a sandbox must never push to directly,
// including the repo's actual default (not every repo uses main/master). Shared
// by the pre-push hook and Publish's in-code guard — the hook alone is not
// enough, since publish pushes with --no-verify.
func ProtectedBranches(repoDir string) []string {
	out := []string{"main", "master"}
	if def := ResolveRemoteDefaultBranch(repoDir); def != "" && def != "main" && def != "master" {
		out = append(out, def)
	}
	return out
}

// Same shape as the pre-push hook above: the path list is a data file, never
// interpolated into the script.
//
// This exists because the agent commits through Bash (`git add -A && git
// commit`), which no daemon-side publish filter can see. One deco site's
// `deno task dev` rewrote its tracked, compiled `static/tailwind.css` in
// minified form; an agent's `git add -A` swallowed it; and because every
// thread's synthetic branch descends from the last one, EVERY later pull
// request on that repo carried the same 30k-line reformat — and later runs
// spent turns proving it wasn't theirs before reverting it.
//
// Unstaging (rather than failing the commit) is deliberate: the artifact is
// never what the agent meant to commit, so there is nothing for it to fix, and
// a hard failure would just cost a turn. If the artifact was the ONLY staged
// change, git then reports "no changes added to commit", which is the correct
// answer to that commit.
//
// This wrapper runs a repo's OWN pre-commit hook first (saved as
// `pre-commit.local` below), if the install step that ran just before us wrote
// one — lefthook/husky format-and-lint-on-commit is exactly the kind of check
// an agent's commit inside the sandbox should still be held to, and the naive
// unconditional overwrite silently dropped it project-wide.
const buildArtifactHookMarker = "# decocms-sandbox-build-artifact-hook"

const buildArtifactHook = "#!/bin/sh\n" + buildArtifactHookMarker + `
here="$(dirname "$0")"
if [ -x "$here/pre-commit.local" ]; then
  "$here/pre-commit.local" "$@" || exit $?
fi
artifacts="$here/build-artifacts"
[ -f "$artifacts" ] || exit 0
while IFS= read -r p; do
  [ -n "$p" ] || continue
  git restore --staged -- "$p" 2>/dev/null || true
done < "$artifacts"
exit 0
`

// InstallSandboxHooks writes the local-only git hooks a sandbox checkout needs:
// pre-push branch protection and pre-commit build-artifact unstaging. Called
// again after any install step, whose scripts (lefthook, husky postinstall)
// overwrite `.git/hooks`.
func InstallSandboxHooks(repoDir string) error {
	hooksDir := filepath.Join(repoDir, ".git", "hooks")
	if err := os.MkdirAll(hooksDir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(hooksDir, "pre-push"), []byte(protectedBranchHook), 0o755); err != nil {
		return err
	}
	list := strings.Join(ProtectedBranches(repoDir), "\n") + "\n"
	if err := os.WriteFile(filepath.Join(hooksDir, "protected-branches"), []byte(list), 0o644); err != nil {
		return err
	}
	// An install step (lefthook, husky) may have just written its OWN
	// pre-commit hook; preserve it under a fixed name so our wrapper can still
	// run it, instead of silently replacing it every time we reinstall.
	preCommitPath := filepath.Join(hooksDir, "pre-commit")
	if existing, err := os.ReadFile(preCommitPath); err == nil &&
		!strings.Contains(string(existing), buildArtifactHookMarker) {
		if err := os.WriteFile(filepath.Join(hooksDir, "pre-commit.local"), existing, 0o755); err != nil {
			return err
		}
	}
	if err := os.WriteFile(preCommitPath, []byte(buildArtifactHook), 0o755); err != nil {
		return err
	}
	artifacts := strings.Join(BuildArtifacts, "\n") + "\n"
	return os.WriteFile(filepath.Join(hooksDir, "build-artifacts"), []byte(artifacts), 0o644)
}

// ConfigureGitIdentity sets who the checkout commits as and, when the pod holds
// a signing key for that committer, that its commits are signed.
func ConfigureGitIdentity(repoDir, keyDir, userName, userEmail string, signing CommitSigning) error {
	if userName == "" || userEmail == "" {
		return nil
	}
	if _, err := Run([]string{"config", "user.name", userName}, RunOpts{Cwd: repoDir}); err != nil {
		return err
	}
	if _, err := Run([]string{"config", "user.email", userEmail}, RunOpts{Cwd: repoDir}); err != nil {
		return err
	}
	return configureCommitSigning(repoDir, keyDir, userEmail, signing)
}
