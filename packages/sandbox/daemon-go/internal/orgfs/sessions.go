package orgfs

// Claude Code session persistence: the SDK's own conversation state, carried
// between the pod's Claude config dir and the org volume that outlives the pod.
//
// Why this exists: a thread's chat is interactive now, and the pod is not. A
// sandbox is reclaimed ~15 minutes after the last viewer leaves, so a follow-up
// sent an hour later lands in a fresh pod whose SDK session is empty — the model
// reads "make that button blue" with no idea what "that" is. The transcript is
// the only full-fidelity record of the turn (tool calls included; Studio's
// thread_message_parts has the rendered chat, not the agent's own context), so
// it is what has to survive.
//
// COPIED, never mounted. Claude Code reads the transcript on its STARTUP path,
// and org-fs is a network filesystem whose reads can block indefinitely — the
// same hazard `readableWithin` exists for in links.go, but on a file the run
// cannot choose to skip. Symlinking the config dir would turn a wedged backend
// into "every run produces nothing"; copying turns it into a slow dispatch, and
// at worst a session that starts fresh. That is the whole design.
//
// A save can overlap the thread's next turn (a clean run saves after its
// response closes, and a kept runner outlives the turn), so saves are ordered by
// `saveGen` and a restore never touches a session the pod already holds.

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// claude-code keeps its pre-harness-split dir so existing sessions still resume.
func sessionsDir(harness string) string {
	if harness == "claude-code" {
		return "claude-sessions"
	}
	return harness + "-sessions"
}

// The two things a resumable session is made of, mirrored on both sides:
//
//   - `projects/` is the SDK's own transcript tree
//     (`projects/<cwd-slug>/<sessionId>.jsonl`). Copied whole rather than
//     reaching for one file: the slug is a Claude Code internal, and a pod is
//     thread-scoped anyway, so "the tree" and "this thread's transcripts" are
//     the same set. Nothing here has to know the format — which also means the
//     restored tree only resolves if the next pod's cwd matches, i.e. as long as
//     WORKDIR is the same. Changing it deploy-wide costs every live thread its
//     session once, and nothing worse: an unresolvable id starts fresh.
//   - `session-id` is the id the harness resumes, which it keeps locally at
//     `deco-sessions/<threadId>` (see `sessionFile` in claude-code.ts). The two
//     must travel together — an id whose transcript is missing fails the run
//     outright, which is worse than starting fresh.
const (
	projectsSubdir  = "projects"
	sessionIdName   = "session-id"
	localSessionDir = "deco-sessions"
	// Both sides of the pointer must spell the file the same way or persistence
	// silently no-ops: restore writes a name the harness never reads, and save
	// reads one it never wrote. The harness owns the spelling (`sessionFile` in
	// claude-code.ts), so this mirrors it rather than the other way round.
	localSessionUnsafe = `[^A-Za-z0-9_-]`
	// Where a save writes each file before renaming it into the live tree.
	// Inside the store so that rename stays within one filesystem.
	projectsStaging = ".projects.staging"
)

// Ceiling on a saved session, charged per file by `copyTree`. A long coding
// thread's transcript is megabytes of JSONL and every turn pays to copy it both
// ways over a network filesystem.
//
// ponytail: past this the copy stops and the save is abandoned, so the next cold
// pod starts fresh — a slow dispatch on every future turn is a worse failure
// than one lost conversation. If real threads start hitting it, prune the
// transcript's oldest entries rather than raising the cap.
const sessionCopyBudgetBytes int64 = 64 << 20

// saveGen orders the pod's saves. `withinSessionBudget` deliberately does not
// serialize them — a leaked flight would hold any lock forever — so an abandoned
// save can wake up long after a later one finished and still be publishing.
// Letting it would put the older transcript over the newer one behind a live
// id: a conversation rewound by a turn. A save claims a generation before it
// copies and publishes each file only while it is still the newest.
var saveGen atomic.Uint64

// sessionBudget is one copy's byte allowance. Fresh per call: the budget bounds
// a single transfer, not the pod's lifetime.
func sessionBudget() *atomic.Int64 {
	budget := &atomic.Int64{}
	budget.Store(sessionCopyBudgetBytes)
	return budget
}

// How long either direction of a session transfer may take before the dispatch
// stops waiting for it. Every path below touches org-fs, a network filesystem
// whose reads BLOCK INDEFINITELY when the backend is wedged — the hazard
// `readableWithin` exists for in links.go, and the reason this file copies
// instead of symlinking. Copying only downgrades a wedged mount from "the run
// produces nothing" to "a slow dispatch" if the copy has a deadline; without
// one, the dispatch never writes its first byte and Studio declares the pod
// gone (`DAEMON_SILENCE_TIMEOUT_MS`) on a pod that is perfectly alive.
// var, not const, only so the wedged-mount tests do not each sit here for the
// full budget proving that they stop.
var sessionIOBudget = 30 * time.Second

// withinSessionBudget runs one direction of a transfer under that deadline.
//
// A timeout LEAKS its goroutine, deliberately and on the same bargain as
// `readableWithin`: the blocked syscall is quarantined here, where it costs a
// session, rather than in the dispatch, where it costs the run.
//
// Deliberately NOT serialized behind a lock. A leaked flight never returns, so a
// lock it holds is never released — one wedged read would then skip every
// session on the pod for as long as the pod lives, turning a per-turn
// degradation into a permanent one (measured: a real saved session stopped
// restoring after an unrelated wedged read). Two flights overlapping is instead
// made harmless where it would hurt: restore only fills gaps (`copyMissing`),
// and each save stages into its own directory.
func withinSessionBudget(op, threadId string, fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(sessionIOBudget):
		slog.Warn("claude session "+op+" abandoned: org-fs did not answer within budget",
			"thread", threadId, "budget", sessionIOBudget)
	}
}

// copyMissing copies src into dst like `copyTree`, but never overwrites a file
// that is already there.
//
// A pod is keyed by `(user, ref)`, not by thread, so two threads on one agent
// branch share one — and `projects/` is a single tree holding both their
// transcripts. Overwriting on restore would hand thread B's older snapshot to
// thread A's LIVE session and rewind it by a turn, the same corruption the
// "a live local session wins" check prevents for the thread being restored.
// Filling only the gaps gets B its transcript and leaves A's alone.
func copyMissing(src, dst string, budget *atomic.Int64) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	for _, e := range entries {
		from, to := filepath.Join(src, e.Name()), filepath.Join(dst, e.Name())
		if e.IsDir() {
			if err := copyMissing(from, to, budget); err != nil {
				return err
			}
			continue
		}
		if !e.Type().IsRegular() {
			continue
		}
		if _, err := os.Lstat(to); err == nil {
			continue
		}
		info, err := e.Info()
		if err != nil {
			return err
		}
		if budget.Add(-info.Size()) < 0 {
			budget.Add(info.Size())
			return fmt.Errorf("%w (at %s)", errSkillBudget, e.Name())
		}
		if err := copyFile(from, to, info.Mode().Perm()); err != nil {
			budget.Add(info.Size())
			return err
		}
	}
	return nil
}

// localSessionName is the pointer file's name for threadId, matching the
// harness's own sanitization character for character.
func localSessionName(threadId string) string {
	return localSessionUnsafeRe.ReplaceAllString(threadId, "_")
}

var localSessionUnsafeRe = regexp.MustCompile(localSessionUnsafe)

// transcriptPresent reports whether the transcript the id names is on local
// disk. The SDK files it as `projects/<cwd-slug>/<sessionId>.jsonl` and the slug
// is its own business, so this looks for the leaf by name rather than assuming
// where it sits.
func transcriptPresent(localProjects, sessionId string) bool {
	want := sessionId + ".jsonl"
	found := false
	filepath.WalkDir(localProjects, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if !d.IsDir() && (d.Name() == want || strings.HasSuffix(d.Name(), "-"+want)) {
			found = true
			return filepath.SkipAll
		}
		return nil
	})
	return found
}

// ClaudeConfigDir is the pod's Claude Code config dir — where the SDK keeps its
// transcripts and the harness keeps its session-id pointer.
func ClaudeConfigDir() string {
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); dir != "" {
		return dir
	}
	if home := os.Getenv("HOME"); home != "" {
		return filepath.Join(home, ".claude")
	}
	return ""
}

// Only transcript directories are copied. auth.json and config.toml must stay local.
func harnessSessionPaths(harness string) (string, string) {
	if harness == "codex" {
		if dir := os.Getenv("CODEX_HOME"); dir != "" {
			return dir, "sessions"
		}
		if home := os.Getenv("HOME"); home != "" {
			return filepath.Join(home, ".codex"), "sessions"
		}
		return "", "sessions"
	}
	return ClaudeConfigDir(), projectsSubdir
}

// sessionStore is the durable directory for threadId, and whether org-fs can
// serve it at all.
func (l *Links) sessionStore(harness, threadId string) (string, bool) {
	if l == nil || !l.Expected() || !safeSegment.MatchString(harness) ||
		!safeSegment.MatchString(threadId) {
		return "", false
	}
	if !l.volumeMounted("home") {
		return "", false
	}
	return filepath.Join(l.AppRoot, "org", "home", sessionsDir(harness), threadId), true
}

// RestoreSession copies threadId's saved session state onto local disk, so the
// harness's `resume` finds a transcript in a pod that never ran this thread.
//
// Best-effort in one direction only: a session that cannot be restored means a
// fresh conversation, which is exactly today's behaviour. It must never be a
// reason not to run.
//
// A local transcript already present WINS and nothing is copied — the pod that
// just ran this thread has the live session, and overwriting it with an older
// snapshot would rewind the conversation by a turn.
func (l *Links) RestoreSession(harness, threadId string) {
	withinSessionBudget("restore", threadId, func() { l.restoreSession(harness, threadId) })
}

func (l *Links) restoreSession(harness, threadId string) {
	store, ok := l.sessionStore(harness, threadId)
	if !ok {
		return
	}
	local, transcriptDir := harnessSessionPaths(harness)
	if local == "" {
		return
	}

	idPath := filepath.Join(local, localSessionDir, localSessionName(threadId))
	if _, err := os.Stat(idPath); err == nil {
		// This pod already holds the session. Nothing to restore.
		return
	}

	savedId, err := os.ReadFile(filepath.Join(store, sessionIdName))
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("claude session restore: id unreadable", "thread", threadId, "err", err)
		}
		return
	}
	id := strings.TrimSpace(string(savedId))
	if id == "" {
		return
	}

	// Transcript first: the id is the claim that a transcript exists, so writing
	// it before the copy succeeds would point the harness at nothing and fail the
	// run it was meant to help.
	src := filepath.Join(store, transcriptDir)
	if _, err := os.Stat(src); err != nil {
		slog.Warn("claude session restore: id saved with no transcript; starting fresh",
			"thread", threadId, "session", id)
		return
	}
	localProjects := filepath.Join(local, transcriptDir)
	if err := copyMissing(src, localProjects, sessionBudget()); err != nil {
		slog.Warn("claude session restore: transcript copy failed",
			"thread", threadId, "err", err)
		return
	}
	// "The copy did not error" is NOT "the transcript is there": `copyTree`
	// returns nil for a tree that listed empty, which org-fs does whenever the
	// backend answers a readdir it cannot yet serve. Writing the id then hands
	// the harness a session the SDK never had, and THAT fails the whole run
	// ("No conversation found with session ID") — strictly worse than the fresh
	// start we are trying to improve on. So verify the named transcript.
	if !transcriptPresent(localProjects, id) {
		slog.Warn("claude session restore: transcript did not land; starting fresh",
			"thread", threadId, "session", id)
		return
	}

	if err := os.MkdirAll(filepath.Dir(idPath), 0o755); err != nil {
		slog.Warn("claude session restore: local dir failed", "thread", threadId, "err", err)
		return
	}
	if err := os.WriteFile(idPath, []byte(id), 0o644); err != nil {
		slog.Warn("claude session restore: id write failed", "thread", threadId, "err", err)
		return
	}
	slog.Info("claude session restored", "thread", threadId, "session", id)
}

// SaveSession copies threadId's session state back onto the org volume, so the
// next pod can resume it. Called after the harness exits, however it exited: a
// crashed turn's transcript is still the conversation the follow-up needs.
//
// No local session means nothing to save — notably NOT a reason to delete what
// is stored. A run that died before the harness wrote its id would otherwise
// take the previous turns down with it.
func (l *Links) SaveSession(harness, threadId string) {
	withinSessionBudget("save", threadId, func() { l.saveSession(harness, threadId) })
}

func (l *Links) saveSession(harness, threadId string) {
	store, ok := l.sessionStore(harness, threadId)
	if !ok {
		return
	}
	local, transcriptDir := harnessSessionPaths(harness)
	if local == "" {
		return
	}

	id, err := os.ReadFile(filepath.Join(local, localSessionDir, localSessionName(threadId)))
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("claude session save: id unreadable", "thread", threadId, "err", err)
		}
		return
	}
	if strings.TrimSpace(string(id)) == "" {
		return
	}

	src := filepath.Join(local, transcriptDir)
	if _, err := os.Stat(src); err != nil {
		// A run that produced no transcript. Leave the stored session alone —
		// deleting it would take the earlier turns with it.
		return
	}

	// Published file by file through a staging dir that is never renamed: see
	// `publishTree` for why a directory swap leaks a copy per turn on org-fs.
	started := time.Now()
	gen := saveGen.Add(1)
	if err := os.MkdirAll(store, 0o755); err != nil {
		slog.Warn("claude session save: store dir failed", "thread", threadId, "err", err)
		return
	}
	pruneStaleStaging(store)
	// Its OWN staging dir, not a shared name: a save abandoned at the budget goes
	// on writing where nobody looks, and must not collide with the next one.
	staging, err := os.MkdirTemp(store, projectsStaging+"-")
	if err != nil {
		slog.Warn("claude session save: staging dir failed", "thread", threadId, "err", err)
		return
	}
	defer os.RemoveAll(staging)
	err = publishTree(src, filepath.Join(store, transcriptDir), staging, sessionCopyBudgetBytes,
		func() bool { return saveGen.Load() == gen })
	if err != nil {
		slog.Warn("claude session save: transcript copy failed", "thread", threadId, "err", err)
		return
	}
	// Id last, mirroring restore: it is the pointer, and a pointer written before
	// the thing it points at is a pointer to nothing if the copy dies halfway.
	// A newer save that claimed its generation after the last file still has to
	// copy before it renames, so whatever this one renamed is overwritten; only
	// the id needs the check again.
	if saveGen.Load() != gen {
		slog.Warn("claude session save: superseded; keeping the newer session id", "thread", threadId)
		return
	}
	if err := os.WriteFile(filepath.Join(store, sessionIdName), id, 0o644); err != nil {
		slog.Warn("claude session save: id write failed", "thread", threadId, "err", err)
		return
	}
	slog.Info("claude session saved", "thread", threadId, "took", time.Since(started))
}

// errSuperseded stops a save that a newer one has overtaken.
var errSuperseded = errors.New("superseded by a newer save")

// publishTree lays src over live one file at a time: each file is written into
// staging and renamed onto its final path the moment it closes. Every file lands
// whole, so a reclaimed pod never leaves a partial transcript under a live name.
//
// Not a directory swap. org-fs is an rclone mount with `--vfs-write-back 1s`:
// a closed file starts uploading a second later, and renaming anything whose
// upload has started makes rclone cancel and re-upload under the new name while
// the PUT already in flight still lands at the old one. Renaming a whole staged
// tree after copying it left each turn's transcript behind under the deleted
// staging dir, where nothing lists or prunes it but the volume quota counts it.
// A file renamed right after it closes has not started uploading.
//
// ponytail: a pause of over a second between close and rename still leaks that
// one file; waiting for rclone's pending uploads (`vfs/stats`) would close it.
func publishTree(src, live, staging string, limit int64, current func() bool) error {
	// Sized up front so a transcript already over the limit leaves the stored
	// session untouched rather than half-replaced.
	var total int64
	err := filepath.WalkDir(src, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		total += info.Size()
		return nil
	})
	if err != nil {
		return err
	}
	if total > limit {
		return fmt.Errorf("%w (%d bytes)", errSkillBudget, total)
	}
	n := 0
	left := limit
	return filepath.WalkDir(src, func(from string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, from)
		if err != nil {
			return err
		}
		to := filepath.Join(live, rel)
		if d.IsDir() {
			return os.MkdirAll(to, 0o755)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		n++
		tmp := filepath.Join(staging, strconv.Itoa(n))
		// The transcript can grow between the scan and here (a save overlaps
		// the next turn), so the limit is also charged on the bytes copied.
		copied, err := copyFileUpTo(from, tmp, left)
		if err != nil {
			return err
		}
		left -= copied
		if !current() {
			return errSuperseded
		}
		return os.Rename(tmp, to)
	})
}

// copyFileUpTo copies src to dst unless src holds more than limit bytes.
func copyFileUpTo(src, dst string, limit int64) (int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return 0, err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, info.Mode().Perm())
	if err != nil {
		return 0, err
	}
	copied, err := io.CopyN(out, in, limit+1)
	if cerr := out.Close(); err == nil || errors.Is(err, io.EOF) {
		err = cerr
	}
	if err != nil {
		return copied, err
	}
	if copied > limit {
		return copied, fmt.Errorf("%w (at %s)", errSkillBudget, filepath.Base(src))
	}
	return copied, nil
}

// pruneStaleStaging clears staging dirs left behind by abandoned saves. Anything
// older than twice the budget cannot belong to a flight still in the air, and
// nothing else in the store is named this way.
func pruneStaleStaging(store string) {
	entries, err := os.ReadDir(store)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), projectsStaging) {
			continue
		}
		info, err := e.Info()
		if err != nil || time.Since(info.ModTime()) < 2*sessionIOBudget {
			continue
		}
		os.RemoveAll(filepath.Join(store, e.Name()))
	}
}
