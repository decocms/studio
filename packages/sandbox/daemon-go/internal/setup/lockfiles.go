package setup

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
	"github.com/decocms/studio/sandbox-daemon/internal/paths"
)

// knownLockfiles are the lockfiles a JavaScript package manager writes.
var knownLockfiles = []string{
	"bun.lock",
	"bun.lockb",
	"pnpm-lock.yaml",
	"yarn.lock",
	"package-lock.json",
}

// ExcludeForeignLockfiles hides a lockfile the sandbox's install wrote when the
// repo commits a different package manager's lockfile — bun installing a repo
// whose source of truth is yarn.lock writes a bun.lock beside it. Left
// untracked, the agent (or the autosave's `git add -A`) commits it, and the
// repo gains a second lockfile its CI never reads.
//
// Only a lockfile nothing in the repo tracks is excluded, and only while some
// other lockfile is tracked: a repo with no committed lockfile keeps today's
// behaviour (the generated one shows up as a change to commit). It looks in the
// install root and every directory up to the repo root, because a workspace
// install writes the lockfile at the workspace root, above the app's path.
//
// Returns the repo-relative paths it excluded. Best-effort: any git failure
// excludes nothing.
func ExcludeForeignLockfiles(repoDir, installRoot string) []string {
	if repoDir == "" || !paths.HasGitRepo(repoDir) {
		return nil
	}
	tracked := trackedLockfiles(repoDir)
	if len(tracked) == 0 {
		return nil
	}
	var excluded []string
	for _, dir := range dirsUpTo(installRoot, repoDir) {
		for _, name := range knownLockfiles {
			if tracked[name] {
				continue
			}
			if st, err := os.Stat(filepath.Join(dir, name)); err != nil || st.IsDir() {
				continue
			}
			rel, err := filepath.Rel(repoDir, filepath.Join(dir, name))
			if err != nil {
				continue
			}
			rel = filepath.ToSlash(rel)
			gitx.EnsureExclude(repoDir, "/"+rel)
			excluded = append(excluded, rel)
		}
	}
	return excluded
}

// trackedLockfiles is the set of lockfile names tracked anywhere in the repo.
func trackedLockfiles(repoDir string) map[string]bool {
	args := []string{"ls-files", "-z", "--"}
	for _, name := range knownLockfiles {
		args = append(args, ":(glob)**/"+name)
	}
	out, ok := gitx.Try(args, gitx.RunOpts{Cwd: repoDir})
	if !ok {
		return nil
	}
	tracked := map[string]bool{}
	for _, p := range strings.Split(out, "\x00") {
		if p != "" {
			tracked[filepath.Base(p)] = true
		}
	}
	return tracked
}

// dirsUpTo lists dir and its parents up to and including root. A dir outside
// root yields just root, so nothing outside the checkout is ever touched.
func dirsUpTo(dir, root string) []string {
	root = filepath.Clean(root)
	dir = filepath.Clean(dir)
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return []string{root}
	}
	var out []string
	for {
		out = append(out, dir)
		if dir == root {
			return out
		}
		dir = filepath.Dir(dir)
	}
}
