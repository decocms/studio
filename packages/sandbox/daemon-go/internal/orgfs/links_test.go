package orgfs

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The end-to-end behavior lives in daemon.orgfs.e2e.test.ts. Here: the one
// invariant that suite cannot see — the memo must never cache a failed repoint.
func TestRepointDoesNotCacheAFailedLink(t *testing.T) {
	appRoot := t.TempDir()
	statusPath := filepath.Join(t.TempDir(), "status.json")
	writeStatus := func(dirs ...string) {
		var mounts []Mount
		for _, d := range dirs {
			p := filepath.Join(appRoot, "org", d)
			if err := os.MkdirAll(p, 0o755); err != nil {
				t.Fatal(err)
			}
			mounts = append(mounts, Mount{Volume: d, MountPath: p})
		}
		raw, _ := json.Marshal(sidecarStatus{Mounts: mounts})
		if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}

	// The outputs volume is not mounted yet — a sandbox provisioned before it
	// existed, or a sidecar still attaching.
	writeStatus(".uploads")
	if l.RepointForRun("t1") {
		t.Fatal("reported a repoint with no outputs mount")
	}
	if _, err := os.Lstat(filepath.Join(appRoot, "org", "output")); err == nil {
		t.Fatal("linked output into an unmounted volume")
	}

	// It appears. Had the failure been memoized, this would return true without
	// creating the link, and every write for this thread would go nowhere.
	writeStatus(".uploads", ".outputs")
	if !l.RepointForRun("t1") {
		t.Fatal("did not repoint once the outputs volume was mounted")
	}
	target, err := os.Readlink(filepath.Join(appRoot, "org", "output"))
	if err != nil {
		t.Fatalf("no output link after a reported repoint: %v", err)
	}
	if want := filepath.Join(".outputs", "t1"); target != want {
		t.Errorf("output → %q, want %q", target, want)
	}
}

// A write that lands before the first repoint materializes a REAL `org/output`
// on ephemeral disk (the fs write route MkdirAlls its parent). An empty one
// must be healed — replaced by the link — or the mount stays shadowed for the
// pod's whole life. A populated one holds agent bytes and must be left alone.
func TestRepointHealsAnEmptyRealOutputDir(t *testing.T) {
	appRoot := t.TempDir()
	statusPath := filepath.Join(t.TempDir(), "status.json")
	mountPath := filepath.Join(appRoot, "org", ".outputs")
	if err := os.MkdirAll(mountPath, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: ".outputs", MountPath: mountPath}}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}

	// Empty real dir in the link's place: healed.
	link := filepath.Join(appRoot, "org", "output")
	if err := os.MkdirAll(link, 0o755); err != nil {
		t.Fatal(err)
	}
	if !l.RepointForRun("t1") {
		t.Fatal("did not heal an empty real org/output dir")
	}
	if target, err := os.Readlink(link); err != nil || target != filepath.Join(".outputs", "t1") {
		t.Fatalf("output link = %q (err %v), want .outputs/t1", target, err)
	}

	// Populated real dir: agent bytes, never discarded.
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(link, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(link, "plan.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if l.RepointForRun("t2") {
		t.Fatal("reported a repoint over a populated real org/output dir")
	}
	if _, err := os.Stat(filepath.Join(link, "plan.md")); err != nil {
		t.Fatalf("populated dir was discarded: %v", err)
	}
}

// Nothing org-fs belongs in the checkout: a watcher rooted at the repo follows
// the link into the network mount. The exact link an older daemon planted is
// removed; anything else at `<repoDir>/org` is the repo's own.
func TestRepoOrgLink(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	setup := func(t *testing.T) (*Links, string) {
		appRoot := t.TempDir()
		repoDir := filepath.Join(appRoot, "repo")
		statusPath := filepath.Join(t.TempDir(), "status.json")
		mountPath := filepath.Join(appRoot, "org", ".outputs")
		for _, dir := range []string{repoDir, mountPath} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "outputs", MountPath: mountPath}}})
		if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		l := &Links{AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused"}
		t.Cleanup(func() { l.WaitSkillLinks(time.Second) })
		return l, filepath.Join(repoDir, "org")
	}

	// A marker file, not a link: nothing for a watcher to crawl, and a legacy
	// relative `org/...` write fails instead of landing in the checkout.
	assertMarker := func(t *testing.T, l *Links, marker string) {
		t.Helper()
		st, err := os.Lstat(marker)
		if err != nil || !st.Mode().IsRegular() {
			t.Fatalf("repo org = %v (err %v), want a marker file", st, err)
		}
		body, _ := os.ReadFile(marker)
		if !strings.Contains(string(body), filepath.Join(l.AppRoot, "org")) {
			t.Fatalf("marker = %q, want it to name the org-fs root", body)
		}
		if err := os.MkdirAll(filepath.Join(marker, "output"), 0o755); err == nil {
			t.Fatal("a relative org/... write created a directory in the checkout")
		}
		exclude, _ := os.ReadFile(filepath.Join(l.RepoDir, ".git", "info", "exclude"))
		if !strings.Contains(string(exclude), "/org\n") {
			t.Fatalf("exclude = %q, want /org", exclude)
		}
	}
	gitInit := func(t *testing.T, repoDir string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(repoDir, ".git", "info"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("marker written", func(t *testing.T) {
		l, marker := setup(t)
		gitInit(t, l.RepoDir)
		if !l.RepointForRun("t1") {
			t.Fatal("repoint failed")
		}
		l.EnsureLinks()
		assertMarker(t, l, marker)
	})

	t.Run("stale link replaced", func(t *testing.T) {
		l, marker := setup(t)
		gitInit(t, l.RepoDir)
		if err := os.Symlink("../org", marker); err != nil {
			t.Fatal(err)
		}
		l.RepointForRun("t1")
		assertMarker(t, l, marker)
	})

	t.Run("real dir kept", func(t *testing.T) {
		l, link := setup(t)
		if err := os.MkdirAll(link, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(link, "mine.txt"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		l.RepointForRun("t1")
		if _, err := os.Stat(filepath.Join(link, "mine.txt")); err != nil {
			t.Fatalf("touched the repo's own org/ dir: %v", err)
		}
	})

	t.Run("foreign symlink kept", func(t *testing.T) {
		l, link := setup(t)
		if err := os.Symlink("../elsewhere", link); err != nil {
			t.Fatal(err)
		}
		l.RepointForRun("t1")
		if target, err := os.Readlink(link); err != nil || target != "../elsewhere" {
			t.Fatalf("org link = %q (err %v), want the repo's own ../elsewhere", target, err)
		}
	})
}

// RepointForRun's grace wait for the sidecar's first mounts can take up to
// firstMountWait. If it held mu across that wait, every other org-fs call —
// notably WaitSkillLinks, whose whole job is to bound how long a run waits on
// org-fs — would be stuck behind it regardless of its own budget.
func TestRepointForRunDoesNotBlockOtherCallsWhileWaitingForMounts(t *testing.T) {
	appRoot := t.TempDir()
	// Never written: ActiveMounts stays empty, so RepointForRun falls into the
	// first-touch grace wait.
	statusPath := filepath.Join(t.TempDir(), "status.json")
	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}

	go l.RepointForRun("t1")
	time.Sleep(50 * time.Millisecond) // let it enter the wait

	start := time.Now()
	l.WaitSkillLinks(time.Second)
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("WaitSkillLinks took %s — blocked behind RepointForRun's mount wait", elapsed)
	}
}

// A wedged mount blocks even a mkdir for minutes. That call runs under `l.mu`,
// so unbounded it held the repoint, every other org-fs caller and
// WaitHomeReady's 90s budget for as long as the backend hung (21 minutes seen).
func TestRepointGivesUpOnAWedgedMkdir(t *testing.T) {
	appRoot := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	homeMount := filepath.Join(appRoot, "org", "home")
	statusPath := filepath.Join(t.TempDir(), "status.json")
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "home", MountPath: homeMount}}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	hang, entered := make(chan struct{}), make(chan struct{}, 1)
	t.Cleanup(func() { close(hang) })
	prevMkdir, prevBudget, prevWalk := mkdirAll, mountOpBudget, skillsWalkBudget
	mkdirAll = func(string, os.FileMode) error { entered <- struct{}{}; <-hang; return nil }
	mountOpBudget, skillsWalkBudget = 100*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() { mkdirAll, mountOpBudget, skillsWalkBudget = prevMkdir, prevBudget, prevWalk })

	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}
	done := make(chan struct{})
	go func() { l.RepointForRun("t1"); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("RepointForRun never returned: an unbounded mount call under l.mu")
	}
	if l.skillsReady() {
		t.Fatal("skills counted as linked on a mount that never answered")
	}
	<-entered // the parked call read mkdirAll before the cleanup restores it
}

// The walk is a call per skill, so it outlasts a single call's budget on a
// slow but working mount. Held to that budget it never linked, and every
// dispatch of an org with ~20 skills waited 90s for nothing.
func TestSkillsLinkOutlastsOneCallsBudget(t *testing.T) {
	appRoot := t.TempDir()
	configDir := filepath.Join(t.TempDir(), "config")
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	homeMount := filepath.Join(appRoot, "org", "home")
	statusPath := filepath.Join(t.TempDir(), "status.json")
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "home", MountPath: homeMount}}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	prevMkdir, prevBudget, prevWalk := mkdirAll, mountOpBudget, skillsWalkBudget
	mkdirAll = func(p string, m os.FileMode) error {
		time.Sleep(300 * time.Millisecond) // a slow mount, not a dead one
		return os.MkdirAll(p, m)
	}
	mountOpBudget, skillsWalkBudget = 100*time.Millisecond, 2*time.Second
	t.Cleanup(func() { mkdirAll, mountOpBudget, skillsWalkBudget = prevMkdir, prevBudget, prevWalk })

	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}
	l.mu.Lock()
	l.ensureSkillsLinkLocked()
	l.mu.Unlock()
	if !l.skillsReady() {
		t.Fatal("a walk slower than one call's budget never linked the skills")
	}
	if cur, err := os.Readlink(filepath.Join(configDir, "skills")); err != nil ||
		cur != filepath.Join(homeMount, "skills") {
		t.Fatalf("skills link = %q, %v", cur, err)
	}
}

func TestExpectedRequiresSidecarEnv(t *testing.T) {
	if (&Links{}).Expected() {
		t.Error("org-fs expected with no sidecar env — every call would pay the mount wait")
	}
	if !(&Links{ConfigPath: "/run/orgfs/config.json"}).Expected() {
		t.Error("a relay config path alone must mark org-fs expected")
	}
	var nilLinks *Links
	if nilLinks.Expected() {
		t.Error("nil Links reported org-fs expected")
	}
}

// The skills link is what makes an org skill both readable by Claude Code and
// durable when the agent writes one. Three invariants no mount-level test sees:
// an unmounted mount point is never linked (MkdirAll would put the org's skills
// on ephemeral disk), an EMPTY dir is linked without probing (it is the agent's
// only durable place to write a skill, and there is no file to hang on), and a
// POPULATED dir that does not read is not linked (Claude Code reads it during
// startup, so a hung read there kills the run).
func TestSkillsLinkNeedsAMountThatWorks(t *testing.T) {
	appRoot := t.TempDir()
	configDir := filepath.Join(t.TempDir(), "config")
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	statusPath := filepath.Join(t.TempDir(), "status.json")
	link := filepath.Join(configDir, "skills")
	homeMount := filepath.Join(appRoot, "org", "home")
	skillsDir := filepath.Join(homeMount, "skills")
	if err := os.MkdirAll(homeMount, 0o755); err != nil {
		t.Fatal(err)
	}
	setMounts := func(mounts ...Mount) {
		raw, _ := json.Marshal(sidecarStatus{Mounts: mounts})
		if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Mount point present, sidecar reporting nothing mounted there.
	setMounts(Mount{Volume: "outputs", MountPath: filepath.Join(appRoot, "org", ".outputs")})

	l := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}
	l.ensureSkillsLinkLocked()
	if _, err := os.Lstat(link); err == nil {
		t.Fatal("linked an unmounted mount point — the skills would die with the pod")
	}

	// Mounted and empty: linked with no probe, so the agent has somewhere durable
	// to write even while the backend's reads are wedged.
	setMounts(Mount{Volume: "home", MountPath: homeMount})
	l.ensureSkillsLinkLocked()
	target, err := os.Readlink(link)
	if err != nil {
		t.Fatalf("empty skills dir not linked — the agent would write to the repo: %v", err)
	}
	if target != skillsDir {
		t.Errorf("skills → %q, want %q", target, skillsDir)
	}

	// Populated but unreadable: not linked. A SKILL.md that exists (stat, served
	// from mount metadata) but cannot be read is exactly the wedged-backend shape.
	// Fresh Links — the first one memoized its success.
	if err := os.MkdirAll(filepath.Join(skillsDir, "wedged"), 0o755); err != nil {
		t.Fatal(err)
	}
	wedgedSkill := filepath.Join(skillsDir, "wedged", "SKILL.md")
	if err := os.WriteFile(wedgedSkill, []byte("---\nname: w\n---\n"), 0o000); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	unreadable := &Links{AppRoot: appRoot, StatusPath: statusPath, ConfigPath: "unused"}
	unreadable.ensureSkillsLinkLocked() // no SKILL.md in `wedged` → read fails
	if _, err := os.Lstat(link); err == nil {
		t.Fatal("linked a populated dir whose skill does not read — startup would hang")
	}
	if unreadable.skillsLinked {
		t.Fatal("memoized a failed link; a recovered mount would never be picked up")
	}

	// Populated and readable: linked.
	if err := os.Chmod(wedgedSkill, 0o644); err != nil {
		t.Fatal(err)
	}
	unreadable.ensureSkillsLinkLocked()
	if _, err := os.Readlink(link); err != nil {
		t.Errorf("healthy populated dir not linked: %v", err)
	}
}

// A pod that ships its own skills dir keeps it — org skills are additive.
func TestSkillsLinkNeverShadowsARealDir(t *testing.T) {
	appRoot := t.TempDir()
	configDir := filepath.Join(t.TempDir(), "config")
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	if err := os.MkdirAll(filepath.Join(configDir, "skills", "builtin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(appRoot, "org", "home"), 0o755); err != nil {
		t.Fatal(err)
	}

	(&Links{AppRoot: appRoot, ConfigPath: "unused"}).ensureSkillsLinkLocked()
	if _, err := os.Stat(filepath.Join(configDir, "skills", "builtin")); err != nil {
		t.Errorf("replaced the pod's own skills dir: %v", err)
	}
}

// Public sets are where an org's curated skills actually live, and they mount
// read-only — so they reach Claude Code as project skills in the checkout. The
// invariants: the repo's own skills survive, ours are rebuilt (no dangling
// symlink when a set loses a skill), and they never reach a commit.
// assertSkillPresent checks the skill was materialized on LOCAL disk — a real
// SKILL.md with content, not a symlink into the mount. That distinction is the
// whole point of the prefetch, so the assertion has to be able to see it.
func assertSkillPresent(t *testing.T, skillsDir, name string) {
	t.Helper()
	path := filepath.Join(skillsDir, name, "SKILL.md")
	st, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("skill %s not prefetched: %v", name, err)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("skill %s is a symlink into the mount, not a local copy", name)
	}
	if b, err := os.ReadFile(path); err != nil || len(b) == 0 {
		t.Fatalf("skill %s copied empty: %v", name, err)
	}
}

func TestPublicSkillLinks(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	writeSkill := func(set, skill string) {
		dir := filepath.Join(appRoot, "org", "public", set, skill)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// The repo ships a skill of its own, and a dir that is not a skill at all.
	ownSkill := filepath.Join(repoDir, ".claude", "skills", "repo-own")
	if err := os.MkdirAll(ownSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repoDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeSkill("core", "slides")
	writeSkill("core", "pdf")
	if err := os.MkdirAll(filepath.Join(appRoot, "org", "public", "core", "not-a-skill"), 0o755); err != nil {
		t.Fatal(err)
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, ConfigPath: "unused"}
	l.syncPublicSkills()

	skillsDir := filepath.Join(appRoot, skillPluginDirName, "skills")
	assertSkillPresent(t, skillsDir, "orgfs-core-slides")
	if _, err := os.Lstat(filepath.Join(skillsDir, "orgfs-core-not-a-skill")); err == nil {
		t.Error("copied a directory with no SKILL.md")
	}
	if _, err := os.Stat(ownSkill); err != nil {
		t.Errorf("clobbered the repo's own skill: %v", err)
	}

	// The point of the plugin dir: git is never involved. Nothing of ours lands
	// in the checkout, so there is no exclude to keep honest and no path an
	// older build's commit can leave stranded there.
	entries, err := os.ReadDir(filepath.Join(repoDir, ".claude", "skills"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), publicSkillPrefix) {
			t.Errorf("prefetched %q into the checkout", e.Name())
		}
	}
	// And the dir has to be a plugin, or the SDK loads none of it.
	manifest, err := os.ReadFile(filepath.Join(
		appRoot, skillPluginDirName, ".claude-plugin", "plugin.json",
	))
	if err != nil || !strings.Contains(string(manifest), skillPluginName) {
		t.Errorf("no plugin manifest: %q %v", manifest, err)
	}
	if l.SkillPluginDir() != filepath.Join(appRoot, skillPluginDirName) {
		t.Errorf("plugin dir not reported to the harness: %q", l.SkillPluginDir())
	}

	// A rebuild after `pdf` disappeared must not leave it dangling.
	if err := os.RemoveAll(filepath.Join(appRoot, "org", "public", "core", "pdf")); err != nil {
		t.Fatal(err)
	}
	l.publicSkillsRun = false
	l.syncPublicSkills()
	if _, err := os.Lstat(filepath.Join(skillsDir, "orgfs-core-pdf")); err == nil {
		t.Error("stale copy kept for a skill that no longer exists")
	}
	assertSkillPresent(t, skillsDir, "orgfs-core-slides")
}

func TestSyncedVolumeSkillLinks(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	statusPath := filepath.Join(t.TempDir(), "status.json")
	if err := os.MkdirAll(filepath.Join(repoDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	// A repo-sync volume mounts at `org/<volume>`; home and the hidden per-thread
	// volumes mount alongside it and must NOT be scanned for skills.
	for _, dir := range []string{"decocms-skills/unslopify", "home/skills/mine", ".outputs/t1"} {
		if err := os.MkdirAll(filepath.Join(appRoot, "org", dir), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(
			filepath.Join(appRoot, "org", dir, "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644,
		); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{
		{Volume: "decocms-skills", MountPath: filepath.Join(appRoot, "org", "decocms-skills")},
		{Volume: "home", MountPath: filepath.Join(appRoot, "org", "home")},
		{Volume: "outputs", MountPath: filepath.Join(appRoot, "org", ".outputs")},
	}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused"}
	l.syncPublicSkills()

	skillsDir := filepath.Join(appRoot, skillPluginDirName, "skills")
	assertSkillPresent(t, skillsDir, "orgfs-decocms-skills-unslopify")
	for _, name := range []string{"orgfs-home-skills", "orgfs-.outputs-t1"} {
		if _, err := os.Lstat(filepath.Join(skillsDir, name)); err == nil {
			t.Errorf("copied a non-skill-set volume: %s", name)
		}
	}
	// The copy must outlive the mount — that is what takes the harness's startup
	// scan off the network entirely.
	if err := os.RemoveAll(filepath.Join(appRoot, "org", "decocms-skills")); err != nil {
		t.Fatal(err)
	}
	assertSkillPresent(t, skillsDir, "orgfs-decocms-skills-unslopify")
}

// A set whose FIRST skill is unreadable must still expose the rest — the failure
// belongs to that object, not to the mount.
func TestUnreadableSkillDoesNotCondemnSet(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	if err := os.MkdirAll(filepath.Join(repoDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	setDir := filepath.Join(appRoot, "org", "public", "core")
	// "aaa-broken" sorts first, so it is the probe the old code condemned on. Its
	// SKILL.md is a DIRECTORY: `skillDirNames` still picks the skill up (that is a
	// stat, which passes) and the read then fails immediately — the EIO shape, not
	// a hang. A directory rather than a chmod so the case holds as root too.
	if err := os.MkdirAll(filepath.Join(setDir, "aaa-broken", "SKILL.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(setDir, "slides"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(setDir, "slides", "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644,
	); err != nil {
		t.Fatal(err)
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, ConfigPath: "unused"}
	if !l.syncPublicSkills() {
		t.Fatal("set condemned by one unreadable skill")
	}
	assertSkillPresent(t, filepath.Join(appRoot, skillPluginDirName, "skills"), "orgfs-core-slides")
}

func TestWaitSkillLinks(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	skill := filepath.Join(appRoot, "org", "public", "core", "slides")
	if err := os.MkdirAll(skill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repoDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, ConfigPath: "unused"}
	// No sync started yet — the waiter must not block.
	l.WaitSkillLinks(time.Second)

	l.mu.Lock()
	l.ensurePublicSkillLinksLocked()
	l.mu.Unlock()
	// The whole point: after this returns the links are on disk, so the harness's
	// one-shot startup scan cannot miss them.
	l.WaitSkillLinks(10 * time.Second)
	// The whole point of the barrier: the bytes are on disk before the run starts.
	assertSkillPresent(t, filepath.Join(appRoot, skillPluginDirName, "skills"), "orgfs-core-slides")
}

// Prefetched skills are real directories with real content now, not symlinks, so
// they look exactly like a skill the model authored. Adopting them would copy
// every public and synced skill into the org's home on every run.
func TestPrefetchedSkillsAreNotAdopted(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(t.TempDir(), "config"))
	statusPath := filepath.Join(t.TempDir(), "status.json")
	homeMount := filepath.Join(appRoot, "org", "home")
	if err := os.MkdirAll(filepath.Join(homeMount, "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	skill := filepath.Join(appRoot, "org", "public", "core", "slides")
	if err := os.MkdirAll(skill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "home", MountPath: homeMount}}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	// A real git repo — the exclusion is git's `--exclude-standard` reading
	// `.git/info/exclude`, so a fake .git directory would not exercise it.
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init"}, {"config", "user.email", "t@t"}, {"config", "user.name", "t"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused"}
	l.syncPublicSkills()
	assertSkillPresent(t, filepath.Join(appRoot, skillPluginDirName, "skills"), "orgfs-core-slides")

	l.AdoptStrayRepoSkills()

	if _, err := os.Stat(filepath.Join(homeMount, "skills", "orgfs-core-slides")); err == nil {
		t.Error("prefetched skill was adopted into the org home")
	}
	// And it is still where the harness expects it.
	assertSkillPresent(t, filepath.Join(appRoot, skillPluginDirName, "skills"), "orgfs-core-slides")
}

func TestAdoptStrayRepoSkills(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	statusPath := filepath.Join(t.TempDir(), "status.json")
	homeMount := filepath.Join(appRoot, "org", "home")
	if err := os.MkdirAll(filepath.Join(homeMount, "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{
		{Volume: "home", MountPath: homeMount},
	}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}

	writeSkill := func(name, body string) string {
		dir := filepath.Join(repoDir, ".claude", "skills", name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	git := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	// A committed skill (the repo legitimately owns it) and a dir with no
	// SKILL.md, both of which must survive untouched.
	tracked := writeSkill("repo-own", "---\nname: repo-own\n---\n")
	if err := os.MkdirAll(filepath.Join(repoDir, ".claude", "skills", "junk"), 0o755); err != nil {
		t.Fatal(err)
	}
	git("init", "-q")
	git("config", "user.email", "t@t.t")
	git("config", "user.name", "t")
	git("add", "-A")
	git("commit", "-qm", "init")

	// What the model actually did: authored a skill into the checkout, with a
	// nested file, where it would die with the branch.
	stray := writeSkill("rubber-duck", "---\nname: rubber-duck\n---\nquack\n")
	if err := os.WriteFile(filepath.Join(stray, "notes.md"), []byte("more"), 0o644); err != nil {
		t.Fatal(err)
	}

	l := &Links{AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused"}
	l.AdoptStrayRepoSkills()

	adopted := filepath.Join(homeMount, "skills", "rubber-duck")
	body, err := os.ReadFile(filepath.Join(adopted, "SKILL.md"))
	if err != nil {
		t.Fatalf("stray skill not adopted onto the mount: %v", err)
	}
	if !strings.Contains(string(body), "quack") {
		t.Errorf("adopted the wrong bytes: %q", body)
	}
	if _, err := os.Stat(filepath.Join(adopted, "notes.md")); err != nil {
		t.Errorf("nested file lost in the move: %v", err)
	}
	if _, err := os.Stat(stray); err == nil {
		t.Error("left the skill in the checkout too — the next commit ships it")
	}
	if _, err := os.Stat(filepath.Join(tracked, "SKILL.md")); err != nil {
		t.Errorf("moved a skill the repo owns: %v", err)
	}
	if _, err := os.Stat(filepath.Join(homeMount, "skills", "junk")); err == nil {
		t.Error("adopted a directory with no SKILL.md")
	}

	// A name the org already uses is left alone rather than overwritten.
	stray2 := writeSkill("rubber-duck", "---\nname: mine\n---\nlocal\n")
	l.AdoptStrayRepoSkills()
	if _, err := os.Stat(stray2); err != nil {
		t.Error("deleted a stray skill without adopting it")
	}
	if body, _ := os.ReadFile(filepath.Join(adopted, "SKILL.md")); !strings.Contains(string(body), "quack") {
		t.Error("clobbered the org's skill with a same-named local one")
	}
}

// Mid-checkout the repo's committed files list as untracked. Each state below
// is what a daemon clone path leaves on disk before it finishes; moving the
// repo's own skills out of it lets the next checkpoint commit their deletion.
func TestAdoptStrayRepoSkillsLeavesTheRepoOwnSkillsMidCheckout(t *testing.T) {
	setup := func(t *testing.T) (repoDir, homeSkills string, l *Links) {
		appRoot := t.TempDir()
		repoDir = filepath.Join(appRoot, "repo")
		homeMount := filepath.Join(appRoot, "org", "home")
		homeSkills = filepath.Join(homeMount, "skills")
		statusPath := filepath.Join(t.TempDir(), "status.json")
		if err := os.MkdirAll(homeSkills, 0o755); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "home", MountPath: homeMount}}})
		if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"repo-own/SKILL.md", "repo-own/ref.md"} {
			p := filepath.Join(repoDir, ".claude", "skills", f)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte("committed"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return repoDir, homeSkills, &Links{AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused"}
	}
	git := func(t *testing.T, dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.email=t@t.t", "-c", "user.name=t"}, args...)...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	assertKept := func(t *testing.T, repoDir, homeSkills string) {
		t.Helper()
		if _, err := os.Stat(filepath.Join(homeSkills, "repo-own")); err == nil {
			t.Error("adopted a skill the repo commits")
		}
		for _, f := range []string{"SKILL.md", "ref.md"} {
			if _, err := os.Stat(filepath.Join(repoDir, ".claude", "skills", "repo-own", f)); err != nil {
				t.Errorf("removed the repo's own %s from the checkout: %v", f, err)
			}
		}
	}

	// `git clone`: HEAD and objects are in place, the index is written last.
	t.Run("clone before the index is written", func(t *testing.T) {
		repoDir, homeSkills, l := setup(t)
		git(t, repoDir, "init", "-q")
		git(t, repoDir, "add", "-A")
		git(t, repoDir, "commit", "-qm", "init")
		if err := os.Remove(filepath.Join(repoDir, ".git", "index")); err != nil {
			t.Fatal(err)
		}
		l.AdoptStrayRepoSkills()
		assertKept(t, repoDir, homeSkills)
	})

	// `init` + `fetch` + `checkout -f FETCH_HEAD`: HEAD stays unborn until the
	// checkout ends.
	t.Run("init and fetch before HEAD is born", func(t *testing.T) {
		repoDir, homeSkills, l := setup(t)
		git(t, repoDir, "init", "-q")
		l.AdoptStrayRepoSkills()
		assertKept(t, repoDir, homeSkills)
	})

	// Settled checkout, and the model added a file to a committed skill: the
	// dir is the repo's, so none of it moves.
	t.Run("untracked file inside a committed skill", func(t *testing.T) {
		repoDir, homeSkills, l := setup(t)
		git(t, repoDir, "init", "-q")
		git(t, repoDir, "add", "-A")
		git(t, repoDir, "commit", "-qm", "init")
		if err := os.WriteFile(filepath.Join(repoDir, ".claude", "skills", "repo-own", "new.md"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		l.AdoptStrayRepoSkills()
		assertKept(t, repoDir, homeSkills)
	})
}

// A branch checkout keeps HEAD and the index valid while it rewrites the tree,
// so git alone cannot tell; the orchestrator can.
func TestAdoptStrayRepoSkillsWaitsForTheCheckout(t *testing.T) {
	appRoot := t.TempDir()
	repoDir := filepath.Join(appRoot, "repo")
	homeMount := filepath.Join(appRoot, "org", "home")
	statusPath := filepath.Join(t.TempDir(), "status.json")
	if err := os.MkdirAll(filepath.Join(homeMount, "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(sidecarStatus{Mounts: []Mount{{Volume: "home", MountPath: homeMount}}})
	if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-q"},
		{"-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	stray := filepath.Join(repoDir, ".claude", "skills", "rubber-duck")
	if err := os.MkdirAll(stray, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stray, "SKILL.md"), []byte("quack"), 0o644); err != nil {
		t.Fatal(err)
	}

	busy := true
	l := &Links{
		AppRoot: appRoot, RepoDir: repoDir, StatusPath: statusPath, ConfigPath: "unused",
		CheckoutBusy: func() bool { return busy },
	}
	l.AdoptStrayRepoSkills()
	if _, err := os.Stat(filepath.Join(stray, "SKILL.md")); err != nil {
		t.Fatal("moved a skill while the checkout was in progress")
	}

	busy = false
	l.AdoptStrayRepoSkills()
	if _, err := os.Stat(filepath.Join(homeMount, "skills", "rubber-duck", "SKILL.md")); err != nil {
		t.Fatalf("stray skill not adopted once the checkout settled: %v", err)
	}
}

// A repoint creates the thread's subtree before anything is written. With the
// flag on, moving to another thread removes the previous one's empty subtree
// and keeps one that holds files; with it off, nothing is removed.
func TestRepointPrunesThePreviousThreadsEmptyDir(t *testing.T) {
	for _, prune := range []bool{true, false} {
		appRoot := t.TempDir()
		statusPath := filepath.Join(t.TempDir(), "status.json")
		var mounts []Mount
		for _, d := range []string{".uploads", ".outputs"} {
			p := filepath.Join(appRoot, "org", d)
			if err := os.MkdirAll(p, 0o755); err != nil {
				t.Fatal(err)
			}
			mounts = append(mounts, Mount{Volume: d, MountPath: p})
		}
		raw, _ := json.Marshal(sidecarStatus{Mounts: mounts})
		if err := os.WriteFile(statusPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		l := &Links{
			AppRoot:              appRoot,
			StatusPath:           statusPath,
			ConfigPath:           "unused",
			PruneEmptyThreadDirs: prune,
		}
		exists := func(rel string) bool {
			_, err := os.Stat(filepath.Join(appRoot, "org", rel))
			return err == nil
		}

		if !l.RepointForRun("t1") {
			t.Fatal("repoint t1 failed")
		}
		if err := os.WriteFile(filepath.Join(appRoot, "org", ".outputs", "t1", "a.md"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if !l.RepointForRun("t2") {
			t.Fatal("repoint t2 failed")
		}
		if !exists(".outputs/t1/a.md") {
			t.Fatal("a thread's written output was removed")
		}
		if got := exists(".uploads/t1"); got == prune {
			t.Errorf("prune=%v: empty .uploads/t1 exists=%v", prune, got)
		}

		if !l.RepointForRun("t3") {
			t.Fatal("repoint t3 failed")
		}
		if got := exists(".outputs/t2"); got == prune {
			t.Errorf("prune=%v: empty .outputs/t2 exists=%v", prune, got)
		}
		if !exists(".outputs/t3") {
			t.Fatal("the current thread's dir is missing")
		}
	}
}
