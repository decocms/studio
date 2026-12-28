package setup

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/decocms/studio/sandbox-daemon/internal/config"
)

func enrichedWithCommands(pm, path, install, dev string) *config.Enriched {
	cfg := enriched(pm)
	pmc := cfg.Application.PackageManager
	if path != "" {
		pmc.Path = &path
	}
	if install != "" {
		pmc.InstallCommand = &install
	}
	if dev != "" {
		pmc.DevCommand = &dev
	}
	return cfg
}

func TestFingerprintCarriesTheInstallOverride(t *testing.T) {
	plain := Fingerprint(enriched("yarn"), "head-1")
	if got := Fingerprint(enrichedWithCommands("yarn", "", "", ""), "head-1"); got != plain {
		t.Fatal("no override must keep the fingerprint a pre-override daemon computed")
	}
	withInstall := Fingerprint(enrichedWithCommands("yarn", "", "bun install", ""), "head-1")
	if withInstall == plain {
		t.Fatal("an install override must change the fingerprint, or switching to it skips the install")
	}
	if Fingerprint(enrichedWithCommands("yarn", "", "bun install --filter app", ""), "head-1") == withInstall {
		t.Fatal("a different install override must change the fingerprint")
	}
	// The dev override does not touch the tree, so it must not force a reinstall.
	if Fingerprint(enrichedWithCommands("yarn", "", "", "bun run dev"), "head-1") != plain {
		t.Fatal("a dev override alone must not change the install fingerprint")
	}
}

// The override runs in the package path, like the default install, and skips
// the manifest probe.
func TestSpawnInstallRunsTheOverrideInThePackagePath(t *testing.T) {
	repoDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repoDir, "apps", "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := enrichedWithCommands("yarn", "apps/web", "pwd > ran-here", "")
	var log strings.Builder
	code, ran := SpawnInstall(cfg, repoDir, nil, func(s string) { log.WriteString(s) })
	if !ran || code != 0 {
		t.Fatalf("ran=%v code=%d log=%s", ran, code, log.String())
	}
	out, err := os.ReadFile(filepath.Join(repoDir, "apps", "web", "ran-here"))
	if err != nil {
		t.Fatalf("override did not run in the package path: %v\n%s", err, log.String())
	}
	if want, _ := filepath.EvalSymlinks(filepath.Join(repoDir, "apps", "web")); strings.TrimSpace(string(out)) != want &&
		strings.TrimSpace(string(out)) != filepath.Join(repoDir, "apps", "web") {
		t.Fatalf("cwd = %q", out)
	}
	if strings.Contains(log.String(), "yarn install") {
		t.Fatalf("default install ran alongside the override: %s", log.String())
	}
}

func TestSpawnInstallWithoutOverrideKeepsTheManifestProbe(t *testing.T) {
	repoDir := t.TempDir()
	cfg := enrichedWithCommands("yarn", "", "", "")
	var log strings.Builder
	if _, ran := SpawnInstall(cfg, repoDir, nil, func(s string) { log.WriteString(s) }); ran {
		t.Fatal("default install ran without a package.json")
	}
	if !strings.Contains(log.String(), "no package manifest") {
		t.Fatalf("expected the skip notice, got %q", log.String())
	}
}

func TestMainStartCommandUsesTheDevOverride(t *testing.T) {
	cwd := t.TempDir()
	if err := os.WriteFile(filepath.Join(cwd, "package.json"), []byte(`{"scripts":{"dev":"next dev"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	cmd, ok := buildMainStartCommand(enrichedWithCommands("yarn", "", "", "bun run dev --turbo"), cwd)
	if !ok {
		t.Fatal("no start command")
	}
	if cmd.Cmd != "cd "+cwd+" && bun run dev --turbo" || cmd.Cwd != cwd {
		t.Fatalf("got %+v", cmd)
	}
	// Logged as the dev task, so stopDevTask and the port sniffer find it.
	if cmd.Source != "dev" {
		t.Fatalf("source = %q, want dev", cmd.Source)
	}

	plain, ok := buildMainStartCommand(enrichedWithCommands("yarn", "", "", ""), cwd)
	if !ok || plain.Cmd != "cd "+cwd+" && yarn run dev" {
		t.Fatalf("without an override the script lookup should run: %+v", plain)
	}

	// Extra apps go through buildStartCommandAt and never take the main app's override.
	extra, ok := buildStartCommandAt(enrichedWithCommands("yarn", "", "", "bun run dev --turbo"), cwd)
	if !ok || extra.Cmd != "cd "+cwd+" && yarn run dev" {
		t.Fatalf("extra app picked up the dev override: %+v", extra)
	}
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// A yarn workspaces monorepo installed with bun from one of its apps: bun
// writes bun.lock at the workspace root, above the app's path.
func TestExcludeForeignLockfilesHidesTheGeneratedLockfile(t *testing.T) {
	repo := t.TempDir()
	git(t, repo, "init", "-q")
	writeFile(t, filepath.Join(repo, "package.json"), `{"workspaces":["apps/*"]}`)
	writeFile(t, filepath.Join(repo, "yarn.lock"), "# yarn lockfile v1\n")
	writeFile(t, filepath.Join(repo, "apps", "web", "package.json"), `{}`)
	git(t, repo, "add", "-A")
	git(t, repo, "commit", "-q", "-m", "init")

	writeFile(t, filepath.Join(repo, "bun.lock"), "{}\n")

	got := ExcludeForeignLockfiles(repo, filepath.Join(repo, "apps", "web"))
	if !slices.Equal(got, []string{"bun.lock"}) {
		t.Fatalf("excluded %v, want [bun.lock]", got)
	}
	status, _ := exec.Command("git", "-C", repo, "status", "--porcelain").Output()
	if strings.Contains(string(status), "bun.lock") {
		t.Fatalf("bun.lock still shows as a change: %q", status)
	}
	exclude, _ := os.ReadFile(filepath.Join(repo, ".git", "info", "exclude"))
	if !strings.Contains(string(exclude), "/bun.lock\n") {
		t.Fatalf("exclude file: %q", exclude)
	}
}

func TestExcludeForeignLockfilesLeavesOtherReposAlone(t *testing.T) {
	t.Run("no committed lockfile", func(t *testing.T) {
		repo := t.TempDir()
		git(t, repo, "init", "-q")
		writeFile(t, filepath.Join(repo, "package.json"), `{}`)
		git(t, repo, "add", "-A")
		git(t, repo, "commit", "-q", "-m", "init")
		writeFile(t, filepath.Join(repo, "package-lock.json"), "{}\n")
		if got := ExcludeForeignLockfiles(repo, repo); len(got) != 0 {
			t.Fatalf("excluded %v in a repo with no committed lockfile", got)
		}
	})

	t.Run("same package manager", func(t *testing.T) {
		repo := t.TempDir()
		git(t, repo, "init", "-q")
		writeFile(t, filepath.Join(repo, "yarn.lock"), "# yarn lockfile v1\n")
		git(t, repo, "add", "-A")
		git(t, repo, "commit", "-q", "-m", "init")
		writeFile(t, filepath.Join(repo, "yarn.lock"), "# changed\n")
		if got := ExcludeForeignLockfiles(repo, repo); len(got) != 0 {
			t.Fatalf("excluded the repo's own lockfile: %v", got)
		}
	})

	t.Run("not a git repo", func(t *testing.T) {
		dir := t.TempDir()
		writeFile(t, filepath.Join(dir, "bun.lock"), "{}\n")
		if got := ExcludeForeignLockfiles(dir, dir); len(got) != 0 {
			t.Fatalf("excluded %v without a .git", got)
		}
	})
}

func TestDirsUpTo(t *testing.T) {
	root := filepath.Join(string(filepath.Separator), "app", "repo")
	got := dirsUpTo(filepath.Join(root, "apps", "web"), root)
	want := []string{filepath.Join(root, "apps", "web"), filepath.Join(root, "apps"), root}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if got := dirsUpTo(filepath.Join(string(filepath.Separator), "elsewhere"), root); !slices.Equal(got, []string{root}) {
		t.Fatalf("outside root: %v", got)
	}
}
