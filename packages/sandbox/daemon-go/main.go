package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/activity"
	"github.com/decocms/studio/sandbox-daemon/internal/auth"
	"github.com/decocms/studio/sandbox-daemon/internal/config"
	"github.com/decocms/studio/sandbox-daemon/internal/decofile"
	"github.com/decocms/studio/sandbox-daemon/internal/devwatch"
	"github.com/decocms/studio/sandbox-daemon/internal/dispatch"
	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
	"github.com/decocms/studio/sandbox-daemon/internal/httpx"
	"github.com/decocms/studio/sandbox-daemon/internal/lifecycle"
	"github.com/decocms/studio/sandbox-daemon/internal/orgfs"
	"github.com/decocms/studio/sandbox-daemon/internal/probe"
	"github.com/decocms/studio/sandbox-daemon/internal/proc"
	"github.com/decocms/studio/sandbox-daemon/internal/proxy"
	"github.com/decocms/studio/sandbox-daemon/internal/routes"
	"github.com/decocms/studio/sandbox-daemon/internal/setup"
	"github.com/decocms/studio/sandbox-daemon/internal/telemetry"
	"github.com/decocms/studio/sandbox-daemon/internal/toolscatalog"
	"github.com/decocms/studio/sandbox-daemon/internal/worktree"
)

const sandboxPrefix = "/_sandbox"

func randomUUID() string {
	b := make([]byte, 16)
	rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	s := hex.EncodeToString(b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", s[0:8], s[8:12], s[12:16], s[16:20], s[20:32])
}

func isSandboxPath(pathname string) bool {
	return pathname == sandboxPrefix || strings.HasPrefix(pathname, sandboxPrefix+"/")
}

// Zero for the boot-to-serving measurement. A package var so it is stamped at
// process start — anything later would silently exclude whatever ran before it.
var processStartedAt = time.Now()

type daemon struct {
	// A thread's workspace prep started ahead of its run (POST /prepare), taken
	// by the next run of that thread.
	prepMu      sync.Mutex
	prepPending map[string]chan struct{}

	mu              sync.Mutex
	readyOnce       sync.Once
	token           string
	bootId          string
	appRoot         string
	repoDir         string
	tmpDir          string
	currentStatus   events.DaemonStatus
	lastRunningPort int
	baselineTimer   *time.Timer
	firstWorkLogged bool

	// Dev-server liveness watchdog (see internal/devwatch). devTracker owns the
	// grace/budget bookkeeping; devWatchMu guards it (kept off the hot d.mu).
	devWatchMu sync.Mutex
	devTracker *devwatch.Tracker
	// Longest successful `starting`→`running` this process has seen, in ms. It
	// sizes the watchdog's post-restart window (see restartGraceForBoot). Held
	// separately from the tracker because a boot can finish before devWatchLoop
	// has constructed one — the loop replays this value on startup.
	observedBootMs atomic.Int64

	broadcaster  *events.Broadcaster
	sniffer      *proc.PortSniffer
	store        *config.Store
	installState *setup.InstallState
	lifecycle    *lifecycle.Manager
	phases       *proc.PhaseManager
	tasks        *proc.TaskManager
	branchStatus *gitx.BranchStatusMonitor
	autosave     *gitx.Autosaver
	orchestrator *setup.Orchestrator
	prober       *probe.Prober
	proxyHandler *proxy.Handler
	dispatchReg  *dispatch.Registry
	dispatchDeps dispatch.Deps
	orgFsLinks   *orgfs.Links

	fileChangedMu    sync.Mutex
	fileChangedTimer *time.Timer
	pendingPaths     map[string]struct{}

	decofileDeps        routes.DecofileDeps
	decofileMu          sync.Mutex
	lastDecofileVersion string

	shuttingDown bool

	// treeLock serializes every mutation of the shared working tree. Shared
	// sandboxes put every org member's writes through this one daemon.
	treeLock worktree.Lock

	health http.HandlerFunc
	mux    *http.ServeMux

	// Bounded metric flush on the SIGTERM path; nil when metrics are off.
	otelShutdown func(context.Context) error
}

// sandboxHandlers is the daemon API's leaf handlers, built once and mounted
// under each prefix by registerSandboxRoutes.
type sandboxHandlers struct {
	events, scripts, decofile             http.HandlerFunc
	configRead, configUpdate, orgfsConfig http.HandlerFunc
	tasksList, tasksGet, tasksDelete      http.HandlerFunc
	tasksKill, tasksKillAll, tasksStream  http.HandlerFunc
	toolsSync, exec                       http.HandlerFunc
	mcpLogin                              *routes.McpLogin
	fs, git, setup                        map[string]http.HandlerFunc
}

// prepareThread starts a thread's workspace prep (org home, saved session,
// skill links) in the background, once until a run takes it.
func (d *daemon) prepareThread(harness, threadId string) {
	d.prepMu.Lock()
	defer d.prepMu.Unlock()
	if _, ok := d.prepPending[threadId]; ok {
		return
	}
	if d.prepPending == nil {
		d.prepPending = map[string]chan struct{}{}
	}
	done := make(chan struct{})
	d.prepPending[threadId] = done
	go func() {
		defer close(done)
		d.orgFsLinks.WaitHomeReady(threadId)
		d.orgFsLinks.RestoreSession(harness, threadId)
		d.orgFsLinks.WaitSkillLinks(skillLinkWait)
	}()
}

func (d *daemon) takePrepared(threadId string) chan struct{} {
	d.prepMu.Lock()
	defer d.prepMu.Unlock()
	done := d.prepPending[threadId]
	delete(d.prepPending, threadId)
	return done
}

var prepareIdPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)

func (d *daemon) handlePrepare(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Harness  string `json:"harness"`
		ThreadId string `json:"threadId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil ||
		!prepareIdPattern.MatchString(body.ThreadId) || !prepareIdPattern.MatchString(body.Harness) {
		http.Error(w, "harness and threadId are required", http.StatusBadRequest)
		return
	}
	d.prepareThread(body.Harness, body.ThreadId)
	w.WriteHeader(http.StatusAccepted)
}

func (d *daemon) getToken() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.token
}

func (d *daemon) setToken(next string) {
	d.mu.Lock()
	d.token = next
	d.mu.Unlock()
	os.Setenv("DAEMON_TOKEN", next)
}

func (d *daemon) setStatus(next events.DaemonStatus) {
	d.mu.Lock()
	d.currentStatus = next
	d.mu.Unlock()
	d.broadcaster.Emit("status", next)
}

func (d *daemon) getStatus() events.DaemonStatus {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.currentStatus
}

func (d *daemon) getDevPort() int {
	if port := d.sniffer.Current(); port != 0 {
		return port
	}
	if cfg := d.store.Read(); cfg != nil {
		if port, ok := cfg.Port(); ok {
			return port
		}
	}
	return 0
}

// devPortFor routes a preview request to the dev server of the app its host
// names, and anything else to the main app.
func (d *daemon) devPortFor(r *http.Request) int {
	if app, ok := d.extraAppFor(r); ok {
		return app.Port
	}
	return d.getDevPort()
}

func (d *daemon) extraAppFor(r *http.Request) (setup.ExtraAppState, bool) {
	slug := proxy.AppSlugFromRequest(r)
	if slug == "" || d.orchestrator == nil {
		return setup.ExtraAppState{}, false
	}
	return d.orchestrator.ExtraApp(slug)
}

// serveStoppedExtraApp answers for an app whose dev script is not running:
// a page load restarts it, and an app that cannot start says why.
func (d *daemon) serveStoppedExtraApp(w http.ResponseWriter, r *http.Request) bool {
	app, ok := d.extraAppFor(r)
	if !ok || !app.Stopped {
		return false
	}
	if proxy.AcceptsHTML(r) && d.orchestrator.RestartExtraApp(proxy.AppSlugFromRequest(r)) {
		proxy.ServeStarting(w)
		return true
	}
	proxy.ServeAppStopped(w, app.Path, app.Reason, app.Log)
	return true
}

// devTaskRunning reports whether a dev-script task (`dev`/`start`) is alive
// right now — the evidence that a serving port belongs to this sandbox's dev
// server rather than to something that merely outlived it.
func (d *daemon) devTaskRunning() bool {
	for _, t := range d.tasks.List([]string{proc.StatusRunning}) {
		if proc.IsWellKnownStarter(t.LogName) {
			return true
		}
	}
	return false
}

func (d *daemon) getActiveTasks() []events.ActiveTaskSummary {
	running := d.tasks.List([]string{proc.StatusRunning})
	out := make([]events.ActiveTaskSummary, 0, len(running))
	for _, t := range running {
		out = append(out, events.ActiveTaskSummary{ID: t.ID, Command: t.Command, LogName: t.LogName})
	}
	return out
}

const fileChangedDebounce = 300 * time.Millisecond

// How long a dispatch waits for the org-fs skill prefetch before starting the
// harness anyway.
//
// Sized for the SLOW path, not the fast one. The bulk route fetches a set in one
// request and finishes in about a second, so nobody waits this long in practice;
// the budget is slack for the per-file fallback, which takes ~30s for a hundred
// skills. It was 15s, which the fallback overran — and because publishing is now
// all-or-nothing per set, overrunning means a run starts with a set MISSING
// rather than with a silent arbitrary fraction of it. Waiting once beats
// answering the wrong question, so the ceiling is generous and loud when hit.
const skillLinkWait = 40 * time.Second

// How long a dispatch waits on a clone that shows no progress. Generous: the
// wait ends when the clone does, so this only bounds a wedged one.
const checkoutStall = 2 * time.Minute

func (d *daemon) emitFileChanged(path string) {
	d.fileChangedMu.Lock()
	defer d.fileChangedMu.Unlock()
	d.pendingPaths[path] = struct{}{}
	if d.fileChangedTimer != nil {
		d.fileChangedTimer.Stop()
	}
	d.fileChangedTimer = time.AfterFunc(fileChangedDebounce, func() {
		d.fileChangedMu.Lock()
		paths := d.pendingPaths
		d.pendingPaths = map[string]struct{}{}
		d.fileChangedTimer = nil
		d.fileChangedMu.Unlock()
		touchedBlocks := false
		for p := range paths {
			d.broadcaster.Emit("file-changed", map[string]string{"path": p})
			if decofile.IsBlockPath(p) {
				touchedBlocks = true
			}
		}
		if touchedBlocks {
			go d.announceDecofileVersion()
		}
	})
}

// announceDecofileVersion recomputes the merged blocks' version and, if it
// changed, broadcasts it. The single trigger point for both "tree just
// landed" (lifecycle.OnTransition) and "a blocks file changed"
// (emitFileChanged) — the unchanged-hash guard means the two paths can't
// double-emit.
func (d *daemon) announceDecofileVersion() {
	merged, ok := routes.ReadDecofile(d.decofileDeps)
	if !ok {
		return
	}
	d.decofileMu.Lock()
	if merged.Version == d.lastDecofileVersion {
		d.decofileMu.Unlock()
		return
	}
	d.lastDecofileVersion = merged.Version
	d.decofileMu.Unlock()
	d.broadcaster.Emit("decofile", map[string]any{"version": merged.Version})
}

func (d *daemon) getDecofileVersion() (string, bool) {
	d.decofileMu.Lock()
	defer d.decofileMu.Unlock()
	return d.lastDecofileVersion, d.lastDecofileVersion != ""
}

func (d *daemon) onProbeChange(s probe.State) {
	phase := d.lifecycle.Current().Phase
	if s.Status == probe.StatusOnline && s.Port != 0 {
		d.mu.Lock()
		isCrashedRecovery := phase == events.PhaseCrashed && s.Port == d.lastRunningPort
		d.mu.Unlock()
		// `start-failed` is a verdict, not a fact, and a serving dev server
		// refutes it — but only OUR dev server does. The watchdog reaches that
		// phase by giving up after a bounded number of restarts, so the last
		// respawn is still booting when it fires; when that boot finally
		// serves — as it did on the sandbox this branch exists for, five
		// minutes later — the sandbox is working and the UI must stop saying
		// "Blocos indisponíveis". Without this the phase latches for the life
		// of the pod and only an explicit RestartDev clears it, throwing away
		// the very server that just proved itself and paying for another cold
		// boot.
		//
		// The dev-task check is what keeps this from being credulous: the probe
		// falls back to the *configured* application.port (getDevPort), which
		// some unrelated or stale process can be sitting on long after the dev
		// script died. A terminal verdict is only overturned while a dev task
		// is actually alive to own the port.
		startFailedRecovery := phase == events.PhaseStartFailed && d.devTaskRunning()
		recovered := startFailedRecovery || isCrashedRecovery
		if phase != events.PhaseStarting && phase != events.PhaseRunning && !recovered {
			return
		}
		d.mu.Lock()
		d.lastRunningPort = s.Port
		d.mu.Unlock()
		wasDown := phase != events.PhaseRunning
		d.lifecycle.Transition(events.LifecycleState{
			Phase: events.PhaseRunning, Port: s.Port, HtmlSupport: s.HtmlSupport,
		})
		if wasDown {
			d.broadcaster.Emit("reload", map[string]any{})
			go d.orchestrator.PublishPendingGolden()
		}
		d.mu.Lock()
		if d.baselineTimer == nil {
			d.baselineTimer = time.AfterFunc(3*time.Second, func() {
				d.mu.Lock()
				d.baselineTimer = nil
				d.mu.Unlock()
				d.branchStatus.ArmBaseline()
			})
		}
		d.mu.Unlock()
	} else if s.Status == probe.StatusOffline {
		if phase != events.PhaseRunning {
			return
		}
		d.lifecycle.Transition(events.LifecycleState{Phase: events.PhaseCrashed})
		d.sniffer.Reset()
		d.mu.Lock()
		if d.baselineTimer != nil {
			d.baselineTimer.Stop()
			d.baselineTimer = nil
		}
		d.mu.Unlock()
		// The `crashed` transition arms the baseline (see OnTransition) if the
		// pending timer never got to. It is deliberately NOT cleared here: a
		// dead dev server says nothing about which paths are the user's work,
		// and dropping the baseline reported a pristine branch as dirty — which
		// the header reads as "Review changes".
	}
}

// How much of a dead dev server's output reaches the pod log. Enough for a
// stack trace or a compiler error, small enough that a crash-loop cannot flood
// the log pipeline.
const deadDevTailBytes = 4000

// logDeadDevServer writes the tail of a dev server's own output to the daemon's
// stdout when it dies unexpectedly.
//
// Task chunks are broadcast with Tee:false, so a dev server's stdout/stderr
// goes to SSE subscribers and a pod-local log file and nowhere else. When the
// montecarlo sandbox's dev server died mid-session there was consequently no
// record anywhere of WHY — the pod log jumped straight from the last proxied
// request to "connection refused", and the log file died with the pod. The
// process's last words are exactly what a postmortem needs, so they go to
// stdout, where the cluster's log pipeline can keep them.
//
// Intentional kills (our own restarts, an install stopping the dev task) are
// skipped: those are expected exits and say nothing.
func (d *daemon) logDeadDevServer(s proc.TaskSummary, label string, exitCode int) {
	if s.Intentional || !proc.IsWellKnownStarter(s.LogName) {
		return
	}
	out, ok := d.tasks.Output(s.ID)
	if !ok {
		return
	}
	slog.Error("dev server exited",
		"task", label,
		"status", s.Status,
		"exit_code", exitCode,
		"timed_out", s.TimedOut,
		"stderr_tail", tailBytes(out.Stderr, deadDevTailBytes),
		"stdout_tail", tailBytes(out.Stdout, deadDevTailBytes),
	)
}

// tailBytes returns the last n bytes of s, marked when it truncated.
func tailBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

// restartGraceForBoot converts an observed `starting`→`running` duration into
// the window a respawn should get. Doubling is not tuning for its own sake: a
// restart re-runs the same work the measured boot did, on a machine that is now
// also serving a user and possibly an agent, so the honest expectation is "at
// least as long, probably longer". Under-waiting kills a healthy boot; the only
// cost of over-waiting is that a genuinely broken dev server takes longer to
// surface its terminal error, which is the far cheaper mistake.
func restartGraceForBoot(bootMs int64) time.Duration {
	return time.Duration(bootMs) * time.Millisecond * 2
}

// noteBootDuration records a successful boot and widens the watchdog's
// post-restart window to match. Safe before devWatchLoop has built a tracker:
// the value is kept on the daemon and replayed when the loop starts.
func (d *daemon) noteBootDuration(ms int64) {
	if ms <= 0 {
		return
	}
	for {
		prev := d.observedBootMs.Load()
		if ms <= prev {
			break
		}
		if d.observedBootMs.CompareAndSwap(prev, ms) {
			break
		}
	}
	d.devWatchMu.Lock()
	defer d.devWatchMu.Unlock()
	if d.devTracker != nil {
		d.devTracker.RaiseRestartGrace(restartGraceForBoot(ms))
	}
}

// restartablePhase reports the phases where a dev server is meant to be up, so
// the watchdog respawns a dead one there but never interrupts a legitimate
// build (installing/cloning/checking-out) or loops on a terminal *-failed.
// probeResetsOn reports the transitions after which the probe must forget what
// it saw. The probe only notifies on a change, and only `starting` is promoted
// to `running`. Without a reset on entering `starting`, a probe that saw the
// previous dev server and never counted it offline (install restarts dev inside
// the 30s slow poll) stays `online` silently, and the sandbox sits in
// `starting` while serving.
func probeResetsOn(prev, next string) bool {
	if prev == events.PhaseRunning && next != events.PhaseRunning {
		return true
	}
	return next == events.PhaseStarting && prev != events.PhaseStarting
}

func restartablePhase(phase string) bool {
	switch phase {
	case events.PhaseRunning, events.PhaseStarting, events.PhaseCrashed:
		return true
	default:
		return false
	}
}

// devWatchLoop respawns the dev server when it dies out from under a live daemon
// (idle-freeze, crash, or a stale port after a reclaim) — the case the proxy
// otherwise papers over with an endless "Server is starting…". Bounded by the
// tracker's MaxRestarts; on exhaustion it surfaces a real start-failed.
func (d *daemon) devWatchLoop() {
	tick := envDuration("SANDBOX_DEV_WATCH_TICK_MS", 3*time.Second, 100*time.Millisecond)
	d.devWatchMu.Lock()
	d.devTracker = devwatch.NewTracker(devwatch.Config{
		Grace:        envDuration("SANDBOX_DEV_WATCH_GRACE_MS", devwatch.DefaultGracePeriod, time.Second),
		RestartGrace: envDuration("SANDBOX_DEV_WATCH_RESTART_GRACE_MS", devwatch.DefaultRestartGrace, time.Second),
		StableWindow: envDuration("SANDBOX_DEV_WATCH_STABLE_MS", devwatch.DefaultStableWindow, time.Second),
		MaxRestarts:  envInt("SANDBOX_DEV_WATCH_MAX_RESTARTS", devwatch.DefaultMaxRestarts, 1),
	})
	if ms := d.observedBootMs.Load(); ms > 0 {
		d.devTracker.RaiseRestartGrace(restartGraceForBoot(ms))
	}
	d.devWatchMu.Unlock()
	for {
		time.Sleep(tick)
		d.mu.Lock()
		down := d.shuttingDown
		d.mu.Unlock()
		if down {
			return
		}
		d.devWatchTick()
	}
}

// envDuration reads a millisecond count from env, clamped to at least min, and
// falls back to def when unset or unparseable. The floor stops a fat-fingered
// value (ms entered as if seconds) from turning a poll loop into a hot spin.
func envDuration(name string, def, min time.Duration) time.Duration {
	if v := os.Getenv(name); v != "" {
		if ms, err := strconv.Atoi(v); err == nil && ms > 0 {
			d := time.Duration(ms) * time.Millisecond
			if d < min {
				return min
			}
			return d
		}
	}
	return def
}

// envInt reads an int from env, clamped to at least min, def when unset/bad.
func envInt(name string, def, min int) int {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			if n < min {
				return min
			}
			return n
		}
	}
	return def
}

func (d *daemon) devWatchTick() {
	phase := d.lifecycle.Current().Phase
	sniffed := d.sniffer.Current()
	d.mu.Lock()
	lastRunning := d.lastRunningPort
	d.mu.Unlock()
	// A port is "known" only once the dev server has actually announced one — it
	// was sniffed from the dev output, or the probe confirmed it serving earlier
	// this session. A merely *configured* application.port does NOT count: it is
	// set before the server binds, so treating it as known would let the
	// watchdog restart a dev server that is simply still starting up.
	portKnown := sniffed != 0 || lastRunning != 0
	// Read synchronously, not via a mirror an out-of-order callback could
	// leave stale (see probe.Prober.Current).
	serving := d.prober.Current().Status == probe.StatusOnline

	d.devWatchMu.Lock()
	action := d.devTracker.Observe(devwatch.Snapshot{
		Now:         time.Now(),
		Serving:     serving,
		Restartable: restartablePhase(phase),
		PortKnown:   portKnown,
	})
	attempt, maxRestarts := d.devTracker.Attempts(), d.devTracker.MaxRestarts()
	d.devWatchMu.Unlock()

	switch action {
	case devwatch.ActionRestart:
		d.broadcaster.BroadcastChunk("setup", fmt.Sprintf(
			"[orchestrator] dev server unreachable — restarting (attempt %d/%d)\r\n",
			attempt, maxRestarts))
		// Drop the stale sniffed port and probe state so the respawned dev
		// server's port is relearned from its fresh output.
		d.sniffer.Reset()
		d.prober.Reset()
		go d.orchestrator.RestartDev()
	case devwatch.ActionGiveUp:
		d.broadcaster.BroadcastChunk("setup", fmt.Sprintf(
			"[orchestrator] dev server did not stay up after %d restarts — giving up\r\n",
			maxRestarts))
		d.lifecycle.Transition(events.LifecycleState{
			Phase: events.PhaseStartFailed,
			Error: fmt.Sprintf(
				"dev server did not stay up after %d automatic restarts",
				maxRestarts),
		})
	case devwatch.ActionNone:
	}
}

var corsHeaders = map[string]string{
	"Access-Control-Allow-Origin":  "*",
	"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
	"Access-Control-Allow-Headers": "Content-Type, Accept, Cache-Control, Authorization",
}

func corsPreflight(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	for k, v := range corsHeaders {
		h.Set(k, v)
	}
	w.WriteHeader(204)
}

// authed gates a handler on the daemon token. Also wraps the catch-all, so an
// unauthenticated caller cannot enumerate routes.
func (d *daemon) authed(fn http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !auth.TokenOK(r, d.getToken()) {
			httpx.Error(w, 401, "unauthorized")
			return
		}
		fn(w, r)
	}
}

// linked ensures this run's org-fs links before the handler runs. Hosted
// harnesses drive the sandbox through fs/exec without a /dispatch envelope, so
// the links must be ensured here too, keyed on x-thread-id. Applied to the fs
// and exec routes only: gating /orgfs-config would deadlock provisioning on
// mounts that appear only after that POST.
func (d *daemon) linked(fn http.HandlerFunc) http.HandlerFunc {
	return d.authed(func(w http.ResponseWriter, r *http.Request) {
		if threadId := r.Header.Get("x-thread-id"); threadId != "" {
			d.orgFsLinks.RepointForRun(threadId)
		} else {
			d.orgFsLinks.EnsureLinks()
		}
		fn(w, r)
	})
}

// The workspace-touching routes. One list because it is also the set that
// needs this run's org-fs links: registration and the org-fs link hook are the
// same loop below, so they cannot drift apart.
var fsRouteNames = []string{
	"read", "write", "unlink", "mkdir", "rename", "edit", "grep", "glob",
	"bash",
}

// The subset of the above that mutates the tree, and so runs under the worktree
// lock. `bash` mutates too but cannot be held: it is long-running and taking the
// lock around it would stall every other writer for the length of a command —
// so a bash write can still interleave with a publish. Git routes that only read
// (status, diff) are likewise unguarded; the UI polls them.
var mutatingFsRoutes = map[string]bool{
	"write": true, "edit": true, "unlink": true, "mkdir": true,
	"rename": true,
}

var mutatingGitRoutes = map[string]bool{
	"publish": true, "discard": true, "rebase": true,
}

// treeGuarded serializes a handler against every other tree mutation.
func (d *daemon) treeGuarded(fn http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		defer d.treeLock.Acquire()()
		fn(w, r)
	}
}

// registerSandboxRoutes mounts the daemon's own API under /_sandbox.
func (d *daemon) registerSandboxRoutes(mux *http.ServeMux, pre string, h sandboxHandlers) {
	// Unauthenticated: liveness, the event stream, script discovery, the draft
	// decofile pull, preflight.
	mux.HandleFunc("GET "+pre+"/idle", routes.Idle())
	mux.HandleFunc("GET "+pre+"/events", h.events)
	mux.HandleFunc("GET "+pre+"/scripts", h.scripts)
	mux.HandleFunc("GET "+pre+"/decofile", h.decofile)
	mux.HandleFunc("OPTIONS "+pre, corsPreflight)
	mux.HandleFunc("OPTIONS "+pre+"/", corsPreflight)

	// Dispatch checks the token itself, so it can answer over SSE.
	mux.HandleFunc("POST "+pre+"/dispatch", func(w http.ResponseWriter, r *http.Request) {
		d.dispatchReg.HandleDispatch(w, r, d.dispatchDeps)
	})
	mux.HandleFunc("DELETE "+pre+"/runs/{runId}", func(w http.ResponseWriter, r *http.Request) {
		d.dispatchReg.HandleCancel(w, r, d.getToken)
	})
	mux.HandleFunc("POST "+pre+"/runs/{runId}/messages", func(w http.ResponseWriter, r *http.Request) {
		d.dispatchReg.HandleLiveMessage(w, r, d.getToken)
	})
	mux.HandleFunc("POST "+pre+"/runs/{runId}/detach", func(w http.ResponseWriter, r *http.Request) {
		d.dispatchReg.HandleDetach(w, r, d.getToken)
	})

	mux.HandleFunc("GET "+pre+"/config", d.authed(h.configRead))
	mux.HandleFunc("PUT "+pre+"/config", d.authed(h.configUpdate))
	mux.HandleFunc("POST "+pre+"/config", d.authed(h.configUpdate))
	mux.HandleFunc("POST "+pre+"/orgfs-config", d.authed(h.orgfsConfig))
	mux.HandleFunc("POST "+pre+"/prepare", d.authed(d.handlePrepare))

	mux.HandleFunc("GET "+pre+"/tasks", d.authed(h.tasksList))
	mux.HandleFunc("POST "+pre+"/tasks/kill-all", d.authed(h.tasksKillAll))
	mux.HandleFunc("GET "+pre+"/tasks/{id}", d.authed(h.tasksGet))
	mux.HandleFunc("DELETE "+pre+"/tasks/{id}", d.authed(h.tasksDelete))
	mux.HandleFunc("GET "+pre+"/tasks/{id}/stream", d.authed(h.tasksStream))
	mux.HandleFunc("POST "+pre+"/tasks/{id}/kill", d.authed(h.tasksKill))

	mux.HandleFunc("POST "+pre+"/tools/sync", d.authed(h.toolsSync))
	mux.HandleFunc("POST "+pre+"/mcp-login", d.authed(h.mcpLogin.Start))
	mux.HandleFunc("POST "+pre+"/mcp-login/finish", d.authed(h.mcpLogin.Finish))
	for _, step := range []string{"clone", "install", "start"} {
		mux.HandleFunc("POST "+pre+"/setup/"+step, d.authed(h.setup[step]))
	}

	for name, fn := range h.git {
		if mutatingGitRoutes[name] {
			fn = d.treeGuarded(fn)
		}
		mux.HandleFunc("GET "+pre+"/git/"+name, d.authed(fn))
		mux.HandleFunc("POST "+pre+"/git/"+name, d.authed(fn))
	}

	for _, name := range fsRouteNames {
		fn := h.fs[name]
		if mutatingFsRoutes[name] {
			fn = d.treeGuarded(fn)
		}
		mux.HandleFunc("POST "+pre+"/"+name, d.linked(fn))
	}

	mux.HandleFunc("POST "+pre+"/exec/{name}", d.linked(h.exec))
	mux.HandleFunc("POST "+pre+"/exec/{name}/kill", d.linked(func(w http.ResponseWriter, r *http.Request) {
		killed := d.tasks.KillByLogName(r.PathValue("name"), true, syscall.SIGTERM)
		httpx.JSON(w, 200, map[string]any{"killed": killed})
	}))

	notFound := d.authed(func(w http.ResponseWriter, r *http.Request) {
		httpx.Error(w, 404, "Not found: "+r.URL.Path)
	})
	mux.HandleFunc(pre, notFound)
	mux.HandleFunc(pre+"/", notFound)
}

// countsAsUse: whether a request resets the idle clock the providers pause and
// reap by. The daemon's own API counts only with the bearer (Studio, the
// harness); a preview counts only as a page load. The preview URL is public,
// and an open tab's HMR socket and background fetches would otherwise keep the
// sandbox awake for as long as the tab stays open. A live run bumps the clock
// itself, per frame and keepalive.
func countsAsUse(r *http.Request, token string) bool {
	if isSandboxPath(r.URL.Path) {
		return r.URL.Path != sandboxPrefix+"/idle" && auth.TokenOK(r, token)
	}
	return r.Header.Get("Sec-Fetch-Mode") == "navigate"
}

func (d *daemon) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path

	if p != "/health" && p != sandboxPrefix+"/idle" {
		if countsAsUse(r, d.getToken()) {
			activity.Bump()
		}
		d.mu.Lock()
		if !d.firstWorkLogged {
			d.firstWorkLogged = true
			slog.Info("daemon first request", "boot_id", d.bootId, "method", r.Method, "path", p)
		}
		d.mu.Unlock()
	}

	if proxy.IsWebSocketUpgrade(r) && !isSandboxPath(p) {
		proxy.ServeWs(w, r, proxy.WsDeps{
			GetDevPort: func() int { return d.devPortFor(r) },
		})
		return
	}
	if r.Method == "GET" && p == "/health" {
		d.health(w, r)
		return
	}
	// Only the daemon's own API goes through the mux. The dev-server proxy stays
	// off it: ServeMux cleans and 301-redirects paths, which is right for our
	// routes and wrong for whatever the tenant's server serves.
	if isSandboxPath(p) {
		d.mux.ServeHTTP(w, r)
		return
	}
	// Before the extra-app check: a page load there restarts a stopped app,
	// which would bring it back up on the wrong branch.
	if d.serveCheckoutFailed(w, r) {
		return
	}
	if d.serveStoppedExtraApp(w, r) {
		return
	}
	d.proxyHandler.ServeHTTP(w, r)
}

// serveCheckoutFailed answers the preview while the requested branch could not
// be checked out. Whatever still listens on the dev port belongs to another
// branch (the orchestrator stops the dev server on that failure, but the port
// can outlive it), and proxying to it showed that branch's page under this
// branch's preview URL with nothing to say so.
func (d *daemon) serveCheckoutFailed(w http.ResponseWriter, r *http.Request) bool {
	if d.lifecycle == nil {
		return false
	}
	state := d.lifecycle.Current()
	if state.Phase != events.PhaseCloneFailed {
		return false
	}
	proxy.ServeCheckoutFailed(w, r, state.Error)
	return true
}

func (d *daemon) shutdown() {
	d.mu.Lock()
	if d.shuttingDown {
		d.mu.Unlock()
		return
	}
	d.shuttingDown = true
	d.mu.Unlock()

	d.tasks.Shutdown()
	d.branchStatus.Stop()
	// Before the sync below: Stop waits out an in-flight checkpoint, so the two
	// publishes cannot interleave on the tree lock.
	if d.autosave != nil {
		d.autosave.Stop()
	}
	// Before the publish, and unconditionally: a running harness holds CLIs that
	// would otherwise keep writing into the tree the publish is about to commit.
	d.dispatchReg.CancelAll()
	cfg := d.store.Read()
	// A checkout does not take the tree lock, so stop it before the publish: a
	// probe waking from its retry wait must not fetch or switch branches under
	// it. An abandoned checkout leaves HEAD on the old branch, which Publish
	// pushes to, so the tree is consistent once it has stopped. Shutdown kills
	// network steps at once (they never write the tree) and waits only on a
	// checkout or stash already writing it; 15s plus the publish's push stays
	// well inside the pod's 90s grace.
	treeBusy := false
	if d.orchestrator != nil {
		res := d.orchestrator.Shutdown(15 * time.Second)
		if res.TreeStep != "" {
			// The pushed branch is the only durable copy of the user's work, so
			// this is lossy: say exactly what was skipped.
			treeBusy = true
			branch := ""
			if cfg != nil {
				branch = cfg.Branch()
			}
			slog.Warn("shutdown: a checkout was still writing the tree after 15s; skipping the publish",
				"branch", branch, "checkoutTo", res.Branch, "step", res.TreeStep)
			telemetry.RecordPublish(context.Background(), "skipped", 0)
		} else if !res.Drained {
			slog.Warn("shutdown: a git network step outlived the 15s wait; publishing anyway, it does not write the tree")
		}
	}

	// A clone in flight or failed leaves a partial tree that is not the user's
	// work; committing it would push a broken snapshot onto their branch. So
	// does a checkout still writing the tree.
	phase := d.lifecycle.Current().Phase
	treeIsOurs := phase != events.PhaseCloning && phase != events.PhaseCloneFailed && !treeBusy
	if cfg != nil && cfg.Branch() != "" && treeIsOurs {
		publishStartedAt := time.Now()
		release := d.treeLock.Acquire()
		err := gitx.Publish(gitx.PublishDeps{
			RepoDir:     d.repoDir,
			GetCloneUrl: func() string { return cfg.CloneUrl() },
			GetOperator: d.operatorIdentity,
			// "skip", not "throw": an invalid block must not abort the whole
			// shutdown sync and lose the user's other valid work.
			OnInvalidBlock:  gitx.InvalidBlockSkip,
			RebaseOnDiverge: true,
		}, "chore(daemon): sync all local changes to remote on shutdown")
		release()
		status := "done"
		if err != nil {
			status = "failed"
			slog.Error("shutdown publish failed", "err", err)
		}
		telemetry.RecordPublish(context.Background(), status, time.Since(publishStartedAt).Milliseconds())
	}
	// Flush the current export window. os.Exit below skips main's deferred
	// shutdown, so without this a sandbox torn down inside the 30s interval
	// reports nothing — and short-lived pods are exactly the boots a cold-start
	// comparison cares about. Bounded at 2s, AFTER the publish: an unreachable
	// collector must not spend the grace period that saves the user's work.
	// The TS daemon races the same 2s budget at the same point.
	if d.otelShutdown != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = d.otelShutdown(ctx)
		cancel()
	}
	os.Exit(0)
}

func (d *daemon) operatorIdentity() *gitx.CoAuthorIdentity {
	cfg := d.store.Read()
	if cfg == nil || cfg.Operator == nil || cfg.Operator.UserName == nil {
		return nil
	}
	id := &gitx.CoAuthorIdentity{UserName: *cfg.Operator.UserName}
	if cfg.Operator.UserEmail != nil {
		id.UserEmail = *cfg.Operator.UserEmail
	}
	return id
}

// runGoldenUploader is the node-level bridge from the L1 hostPath store to the
// shared one. Same binary as the daemon on purpose: the logic and the archive
// format live in internal/setup, which Go's `internal/` rule keeps unimportable
// from outside this module — and reusing the sandbox image means there is no
// second artifact to build, publish or keep in lockstep.
//
// It is NOT the daemon: no HTTP server, no lifecycle, no tenant. It runs as node
// infrastructure precisely because a sandbox pod must never hold write access to
// a store shared across nodes.
func runGoldenUploader() {
	opts := setup.UploaderOpts{
		CacheRoot:  os.Getenv("DEPS_CACHE_ROOT"),
		RemoteRoot: os.Getenv("GOLDEN_CACHE_REMOTE"),
		Env:        os.Getenv("SANDBOX_ENV"),
		Log:        func(m string) { slog.Info(m) },
	}
	if opts.CacheRoot == "" || opts.RemoteRoot == "" {
		slog.Error("golden-uploader needs DEPS_CACHE_ROOT (node-local store) and " +
			"GOLDEN_CACHE_REMOTE (shared store, writable here)")
		os.Exit(2)
	}
	interval := 5 * time.Minute
	if v := os.Getenv("GOLDEN_UPLOAD_INTERVAL_SECONDS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			interval = time.Duration(n) * time.Second
		}
	}
	slog.Info("golden-uploader start", "cache_root", opts.CacheRoot,
		"remote_root", opts.RemoteRoot, "interval", interval.String())

	// Metrics on the same terms as the daemon: opt-in via
	// OTEL_EXPORTER_OTLP_ENDPOINT, best-effort, no-op when unset.
	//
	// NOT optional in practice, and the reason this call exists at all: main()
	// dispatches this subcommand and returns before reaching the daemon's own
	// Init, so without this line the sweep counters are recorded into the global
	// no-op provider and emit nothing. The uploader runs on every sandbox node,
	// so the alternative to a metric is grepping a log line across the fleet —
	// which is how this tier already sat inert for months unnoticed.
	otelShutdown, err := telemetry.Init(context.Background(), randomUUID(), "go")
	if err != nil {
		slog.Warn("otlp metrics disabled: exporter init failed", "err", err)
	}
	// Runs after RunUploader returns, i.e. after SIGTERM closed `stop`. Flushes
	// the sweep that just finished; nothing here is on a boot's critical path,
	// so it can have the full grace period rather than the daemon's clipped one.
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := otelShutdown(ctx); err != nil {
			slog.Warn("otlp shutdown", "err", err)
		}
	}()

	stop := make(chan struct{})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sig
		// A sweep in flight keeps running: it writes to a final key and verifies
		// before reporting, so being cut short leaves no readable half-object.
		slog.Info("golden-uploader stopping")
		close(stop)
	}()
	setup.RunUploader(opts, interval, stop)
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stdout, nil)))

	// One binary, two roles. Subcommand rather than a separate image so the
	// uploader cannot drift from the archive format the daemon reads.
	if len(os.Args) > 1 && os.Args[1] == "golden-uploader" {
		runGoldenUploader()
		return
	}

	bootId := os.Getenv("DAEMON_BOOT_ID")
	if bootId == "" {
		bootId = randomUUID()
		os.Setenv("DAEMON_BOOT_ID", bootId)
	}

	// Unconditional, first thing after the logger exists: each daemon ships in
	// its own image, so this line is what ties a pod's logs to the
	// implementation that produced them — the canary's panels split on it, and
	// CI asserts each image logs the impl it claims. The TS daemon emits the
	// same `impl=` key.
	slog.Info("daemon boot", "impl", "go", "boot_id", bootId)

	// Metrics are opt-in via OTEL_EXPORTER_OTLP_ENDPOINT and best-effort: a
	// collector that is unreachable, misconfigured or absent must never keep a
	// sandbox from booting, so a failure here is logged and execution continues
	// with the no-op provider. The SIGTERM path flushes too, but only after the
	// git-sync that saves the user's work and only within a bounded budget — see
	// daemon.shutdown().
	otelShutdown, err := telemetry.Init(context.Background(), bootId, "go")
	if err != nil {
		slog.Warn("otlp metrics disabled: exporter init failed", "err", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = otelShutdown(ctx)
	}()

	appRoot := os.Getenv("WORKDIR")
	if appRoot == "" {
		appRoot = os.Getenv("APP_ROOT")
	}
	if appRoot == "" {
		appRoot = "/"
	}
	portStr := os.Getenv("DAEMON_PORT")
	if portStr == "" {
		portStr = os.Getenv("PROXY_PORT")
	}
	if portStr == "" {
		portStr = "9000"
	}
	os.Setenv("DAEMON_PORT", portStr)
	port, err := strconv.Atoi(portStr)
	if err != nil {
		slog.Error("invalid port", "port", portStr)
		os.Exit(1)
	}

	repoDir := filepath.Join(appRoot, "repo")
	tmpDir := filepath.Join(appRoot, "tmp")
	os.MkdirAll(repoDir, 0o755)
	// 0o700 and created up front: the submodule fetch parks a git-credentials
	// file here, and it must not land in a dir the daemon merely hoped existed.
	os.MkdirAll(tmpDir, 0o700)
	// Before the orchestrator can run: clears a credentials file a previous boot
	// was SIGKILLed before deleting.
	setup.SweepSubmoduleCredentials(tmpDir)

	d := &daemon{
		token:         os.Getenv("DAEMON_TOKEN"),
		bootId:        bootId,
		appRoot:       appRoot,
		repoDir:       repoDir,
		tmpDir:        tmpDir,
		currentStatus: events.DaemonStatus{State: "running"},
		pendingPaths:  map[string]struct{}{},
		otelShutdown:  otelShutdown,
	}

	d.broadcaster = events.NewBroadcaster(routes.ReplayBytesCapacity)
	d.sniffer = proc.NewPortSniffer()
	d.broadcaster.ChunkObserver = func(source, data string) {
		d.sniffer.Observe(source, data)
		if d.orchestrator != nil {
			d.orchestrator.ObserveExtraAppChunk(source, data)
		}
	}

	d.store = config.NewStore()
	d.decofileDeps = routes.DecofileDeps{RepoDir: repoDir, Store: d.store}
	d.installState = setup.NewInstallState()
	d.lifecycle = lifecycle.New(d.broadcaster)
	d.lifecycle.OnStartPhase = func(status string, durationMs int64) {
		telemetry.RecordPhase(context.Background(), "start", status, durationMs)
		if status == "done" {
			d.noteBootDuration(durationMs)
		}
	}
	d.lifecycle.OnTransition = func(prev, next events.LifecycleState) {
		if prev.Phase == events.PhaseRunning && next.Phase != events.PhaseRunning {
			d.sniffer.Reset()
		}
		if d.prober != nil && probeResetsOn(prev.Phase, next.Phase) {
			d.prober.Reset()
		}
		if prev.Phase != next.Phase {
			slog.Info("lifecycle transition", "from", prev.Phase, "to", next.Phase)
		}
		// Every path to a serving sandbox ends here, so one hook covers cold
		// boot, golden restore and resume alike. Once per process: a dev server
		// that crashes and comes back re-enters `running`, and counting that as
		// a second cold start would flatter every average it appears in.
		if next.Phase == events.PhaseRunning {
			d.readyOnce.Do(func() {
				telemetry.RecordReady(context.Background(), time.Since(processStartedAt).Milliseconds())
			})
		}
		// Boot outcomes where no dev server is coming (or the one we had died):
		// nothing else will write to the checkout on its own, so this is the last
		// honest moment to record what boot left dirty. The `running` path arms on
		// a 3s delay instead (see onProbeChange); whichever fires first wins.
		// Without these, a repo whose dev server never came up had no baseline at
		// all, so every generated artifact read as the user's work.
		// Off the probe/transition thread: arming shells out to git, and this hook
		// runs on the health-probe path.
		switch next.Phase {
		case events.PhaseInstallFailed, events.PhaseStartFailed, events.PhaseCrashed:
			go d.branchStatus.ArmBaseline()
		}
		// Working tree just landed (see events.IsWorkingTreeReadyPhase). Announce
		// the initial draft version here too, not only from emitFileChanged: a
		// clone doesn't write through the daemon's fs routes, so on a fresh
		// sandbox no `.deco/blocks` write is ever observed to trigger it.
		if events.IsWorkingTreeReadyPhase(next.Phase) && !events.IsWorkingTreeReadyPhase(prev.Phase) {
			go d.announceDecofileVersion()
		}
	}

	d.phases = proc.NewPhaseManager()
	// One hook covers every phase: clone, install and dev-server start all go
	// through Begin/Done, so per-phase boot cost needs no per-call-site
	// instrumentation and a phase added later is measured for free.
	d.phases.OnFinish = func(name, status string, durationMs int64) {
		telemetry.RecordPhase(context.Background(), name, status, durationMs)
	}
	d.tasks = proc.NewTaskManager(proc.TaskManagerDeps{
		LogsDir:      tmpDir,
		PhaseManager: d.phases,
		OnChange: func() {
			d.broadcaster.Emit("tasks", map[string]any{"active": d.getActiveTasks()})
		},
		BroadcastChunk: func(source, stream, data string, tee bool) {
			d.broadcaster.BroadcastChunk(source, data, events.ChunkOpts{Tee: tee, Stream: stream})
		},
		FlushChunks: d.broadcaster.FlushSource,
	})
	d.tasks.OnTaskExit(func(s proc.TaskSummary) {
		label := s.LogName
		if label == "" {
			label = s.ID
		}
		// ExitCode is a *int; logging it directly printed the pointer address
		// ("exit_code=0xc0027f06a0") for every task exit in production.
		exitCode := -1
		if s.ExitCode != nil {
			exitCode = *s.ExitCode
		}
		slog.Info("task exit", "task", label, "status", s.Status, "exit_code", exitCode)
		d.logDeadDevServer(s, label, exitCode)
	})

	// The watcher is what makes edits the daemon did not perform itself visible —
	// a CLI harness writes through `bash`, so the fs routes never see them.
	d.branchStatus = gitx.NewBranchStatusMonitor(repoDir, d.broadcaster, d.emitFileChanged)

	d.orchestrator = setup.NewOrchestrator(setup.OrchestratorDeps{
		AppRoot:       appRoot,
		RepoDir:       repoDir,
		LogsDir:       tmpDir,
		Store:         d.store,
		TaskManager:   d.tasks,
		SetStatus:     d.setStatus,
		GetStatus:     d.getStatus,
		Broadcaster:   d.broadcaster,
		InstallState:  d.installState,
		Lifecycle:     d.lifecycle,
		BranchStatus:  d.branchStatus,
		CommitSigning: gitx.CommitSigningFromEnv(),
	})
	d.store.Subscribe(func(e config.ApplyEvent) {
		d.orchestrator.Handle(e.Transition)
	})

	d.prober = probe.Start(probe.Deps{
		GetPort:  d.getDevPort,
		OnChange: d.onProbeChange,
		OnLog:    func(msg string) { d.broadcaster.BroadcastChunk("setup", msg) },
		Fast:     envDuration("SANDBOX_PROBE_FAST_MS", 0, 100*time.Millisecond),
		Slow:     envDuration("SANDBOX_PROBE_SLOW_MS", 0, 100*time.Millisecond),
	})
	// Respawn the dev server if it dies out from under the live daemon (idle
	// freeze, crash, stale port after a reclaim). Dies with the process.
	go d.devWatchLoop()

	d.proxyHandler = proxy.New(proxy.Deps{
		GetDevPort: d.devPortFor,
		Log: func(msg string) {
			d.broadcaster.BroadcastChunk("daemon",
				fmt.Sprintf("[daemon] %s %s\r\n", time.Now().UTC().Format(time.RFC3339Nano), msg))
		},
	})

	// Org-fs: this daemon links, the privileged sidecar mounts (see
	// internal/orgfs/links.go). Inert unless the pod sets the sidecar env.
	d.orgFsLinks = &orgfs.Links{
		AppRoot:    appRoot,
		RepoDir:    repoDir,
		StatusPath: os.Getenv("ORGFS_SIDECAR_STATUS_PATH"),
		ConfigPath: os.Getenv("ORGFS_SIDECAR_CONFIG_PATH"),
		// Default off: a repoint runs on every dispatch.
		PruneEmptyThreadDirs: os.Getenv("ORGFS_PRUNE_EMPTY_THREAD_DIRS") == "1",
		CheckoutBusy:         d.orchestrator.CheckoutInFlight,
	}
	// Beside the status file: that is where the sidecar looks for it.
	if p := d.orgFsLinks.StatusPath; p != "" {
		go activity.Stamp(filepath.Join(filepath.Dir(p), "activity"), 10*time.Second)
	}
	// The golden cache's remote tier needs `zstd` in the image; without it every
	// restore and publish fails into a normal install, silently apart from this.
	if setup.RemoteEnabled() {
		if _, err := exec.LookPath("zstd"); err != nil {
			slog.Warn("GOLDEN_CACHE_REMOTE is set but zstd is not on PATH — " +
				"the shared golden tier will miss on every boot")
		}
	}

	catalogSync := toolscatalog.NewCoalescer(
		toolscatalog.Opts{AppRoot: appRoot, RepoDir: repoDir},
		toolscatalog.DefaultSyncMinInterval,
	)

	d.dispatchReg = dispatch.NewRegistry()
	// Checkpoint a running agent's tree to its own branch every couple of
	// minutes. Without it, a pod killed with no grace period (OOM, node loss)
	// loses everything the agent had not committed itself — the shutdown sync
	// below only runs on SIGTERM.
	//
	// AUTOSAVE_DISABLED is the kill switch: this runs unattended on every
	// sandbox's boot/dispatch path and pushes to the user's remote, so a
	// surprise (e.g. GitHub rate-limiting the fleet, an unwanted branch
	// history) needs to be turned off fleet-wide without a daemon redeploy.
	if os.Getenv("AUTOSAVE_DISABLED") == "" {
		d.autosave = gitx.NewAutosaver(gitx.AutosaveDeps{
			Publish: gitx.PublishDeps{
				RepoDir: repoDir,
				GetCloneUrl: func() string {
					if cfg := d.store.Read(); cfg != nil {
						return cfg.CloneUrl()
					}
					return ""
				},
				GetOperator: d.operatorIdentity,
				// Same disposition as the shutdown sync: one invalid block must not
				// cost the user every other change in the checkpoint.
				OnInvalidBlock: gitx.InvalidBlockSkip,
				// Never force-push from a checkpoint. Losing one checkpoint beats
				// clobbering a concurrent writer's commit.
				ReconcileRemote: false,
			},
			Lock: &d.treeLock,
			Configured: func() bool {
				cfg := d.store.Read()
				return cfg != nil && cfg.Branch() != ""
			},
			// Also for two ticks after the last request: a VM provider may delete
			// a paused sandbox without the SIGTERM that runs the shutdown sync, so
			// edits made outside a run need a checkpoint before it goes quiet.
			RunActive: func() bool {
				return d.dispatchReg.HasActiveRuns() ||
					activity.Idle().IdleMs < (2*gitx.AutosaveInterval).Milliseconds()
			},
			Dirty:    func() bool { return gitx.IsDirty(repoDir) },
			OnResult: d.branchStatus.RecordPush,
		})
		d.autosave.Start()
	}
	// Default off: it holds back every dispatch that lands mid-clone.
	waitForCheckout := os.Getenv("DISPATCH_WAIT_FOR_CHECKOUT") == "1"
	// Default off: it ends a quiet run whose sandbox cannot reach the model.
	offlineCheck := os.Getenv("DISPATCH_OFFLINE_CHECK") == "1"
	d.dispatchDeps = dispatch.Deps{
		DaemonToken:      d.getToken,
		AppRoot:          appRoot,
		HarnessRunnerCmd: dispatch.ParseRunnerCmd(os.Getenv("HARNESS_RUNNER_CMD")),
		OfflineCheck:     offlineCheck,
		// The tenant env Studio pushed on the config channel — the harness's model
		// credential lives there, and it reaches the harness as its spawn
		// environment, so it dies with the run.
		// Plus the provider CLI's token (GH_TOKEN for `gh`, GITLAB_TOKEN,
		// GITLAB_HOST and GLAB_IS_OAUTH2 for `glab`), so the harness can open
		// the pull/merge request its prompt asks for: `git push` already works
		// off the credentialed `origin`, but the CLIs read a token from the
		// environment and there is none in the pod.
		//
		// Read back from the clone URL rather than pushed separately, so it cannot
		// drift from what the working tree pushes with, and it grants the harness
		// nothing it could not already read out of `.git/config`.
		RunEnv: func() map[string]string {
			cfg := d.store.Read()
			if cfg == nil {
				return nil
			}
			env := make(map[string]string, len(cfg.Env)+3)
			for k, v := range config.CliEnvFromCloneUrl(cfg.CloneUrl()) {
				env[k] = v
			}
			// The org's prefetched skills, as a local plugin the harness loads by
			// absolute path. Empty until a sync published something, so a pod with
			// no org skills hands the SDK nothing to load.
			if dir := d.orgFsLinks.SkillPluginDir(); dir != "" {
				env["CLAUDE_CODE_PLUGIN_DIRS"] = dir
			}
			// Tenant env last: an explicit provider token from Studio wins.
			for k, v := range cfg.Env {
				env[k] = v
			}
			return env
		},
		// Everything the harness needs from the org, in place before it starts:
		// `<appRoot>/org/output` pointed at this run's thread subtree, the org's
		// skills linked where the SDK scans, this thread's Claude Code session
		// restored, and `.deco/tools/` refreshed from the run's MCP endpoint.
		//
		// `WaitHomeReady` BLOCKS (bounded) rather than degrading to no link. A run
		// that starts before its skills and its transcript are there does not
		// fail — it answers wrongly and silently, which is the worse outcome. See
		// `WaitHomeReady` for why this one place waits where the rest fail open.
		BeforeRun: func(info dispatch.RunInfo) map[string]int64 {
			ms := map[string]int64{}
			last := time.Now()
			step := func(name string) {
				ms[name] = time.Since(last).Milliseconds()
				last = time.Now()
			}
			// The harness's `glab` authenticates from RunEnv, but the task
			// manager's PTYs never see RunEnv, so the credential also goes in
			// glab's config file — refreshed per run, because the clone URL's
			// token rotates.
			writeGlabConfig(d.store.Read())
			step("glab")
			// A run dispatched right after the config push otherwise starts on
			// a checkout the clone is still writing, and sees an empty repo.
			if waitForCheckout {
				if !d.orchestrator.WaitCheckout(checkoutStall) {
					slog.Warn("checkout stalled; running on a partial checkout",
						"run_id", info.ThreadId)
				}
				step("checkout")
			}
			// Two different waits, in dependency order. This one is for the org
			// HOME volume to be attached at all: it is what the thread's saved
			// Claude Code session is restored from, and what the user-scope skills
			// link points into. It also does the repoint, so a mount that shows up
			// mid-wait is picked up.
			prepared := d.takePrepared(info.ThreadId)
			if prepared != nil {
				<-prepared
				step("prepared")
			}
			d.orgFsLinks.WaitHomeReady(info.ThreadId)
			step("home")
			// Restored by the prep, and no run of this thread since could change it.
			if prepared == nil {
				d.orgFsLinks.RestoreSession(info.Harness, info.ThreadId)
			}
			step("session")
			// And this one is for the public skill-link sync the repoint kicked off
			// off-thread. Claude Code scans its skill dirs once at startup, so a
			// symlink that lands after that is invisible for the entire run.
			// Bounded — a miss costs this run's late skills, not the run.
			d.orgFsLinks.WaitSkillLinks(skillLinkWait)
			step("skills")
			catalogSync.Sync(toolscatalog.Endpoint{
				URL:       info.McpURL,
				Headers:   info.McpHeaders,
				ExpiresAt: info.McpExpiresAt,
			})
			step("tools-catalog")
			slog.Info("dispatch before-run", "run_id", info.ThreadId, "ms", ms)
			return ms
		},
		// What must outlive the pod, moved off it. A skill the model authored into
		// the checkout would die with the branch; the SDK session would die with
		// the pod, taking the thread's conversation with it. Runs on every exit
		// path — a crashed turn's transcript is still what the follow-up needs.
		AfterRun: func(info dispatch.RunInfo) {
			d.orgFsLinks.AdoptStrayRepoSkills()
			d.orgFsLinks.SaveSession(info.Harness, info.ThreadId)
		},
		MemoryDir: d.orgFsLinks.MemoryDir,
	}

	fsDeps := routes.FsDeps{
		AppRoot: appRoot,
		RepoDir: repoDir,
		OnWorkingTreeWrite: func(path string) {
			d.branchStatus.MarkUserTouched(path)
			d.branchStatus.Refresh()
			d.emitFileChanged(path)
		},
	}
	gitDeps := routes.GitDeps{
		AppRoot: appRoot,
		RepoDir: repoDir,
		GetCloneUrl: func() string {
			if cfg := d.store.Read(); cfg != nil {
				return cfg.CloneUrl()
			}
			return ""
		},
		GetOperator: d.operatorIdentity,
	}
	tasksDeps := routes.TasksDeps{TaskManager: d.tasks}
	getOrch := func() routes.OrchestratorState {
		return routes.OrchestratorState{
			Running: d.orchestrator.IsRunning(),
			Pending: d.orchestrator.PendingCount(),
		}
	}
	isReady := func() bool { return d.lifecycle.Current().Phase == events.PhaseRunning }

	d.health = routes.Health(routes.HealthDeps{
		DaemonBootId:    bootId,
		GetReady:        isReady,
		GetOrchestrator: getOrch,
		GetConfigured:   func() bool { return d.store.Read() != nil },
	})

	h := sandboxHandlers{
		scripts: routes.Scripts(func() []string {
			if cached, ok := d.orchestrator.DiscoveredScripts(); ok {
				return cached
			}
			cfg := d.store.Read()
			if cfg == nil || cfg.PmName() == "" {
				return []string{}
			}
			cwd := cfg.PmPath()
			if cwd == "" {
				cwd = repoDir
			} else if !filepath.IsAbs(cwd) {
				cwd = filepath.Join(repoDir, cwd)
			}
			return proc.DiscoverScripts(cwd, cfg.PmName())
		}),
		events: routes.EventsStream(routes.EventsDeps{
			Broadcaster:              d.broadcaster,
			GetLifecycle:             d.lifecycle.Current,
			GetDiscoveredScripts:     d.orchestrator.DiscoveredScripts,
			GetActiveTasks:           d.getActiveTasks,
			GetStatus:                d.getStatus,
			GetBranchMeta:            d.branchStatus.GetLast,
			GetDecofileVersion:       d.getDecofileVersion,
			OnDecofileVersionUnknown: func() { go d.announceDecofileVersion() },
		}),
		decofile: routes.Decofile(d.decofileDeps),
		configRead: routes.ConfigRead(routes.ConfigDeps{
			DaemonBootId:    bootId,
			Store:           d.store,
			GetOrchestrator: getOrch,
			GetReady:        isReady,
			GetTasks:        func() []proc.Phase { return d.phases.Recent(20) },
			RepoDir:         repoDir,
		}),
		configUpdate: routes.ConfigUpdate(routes.ConfigDeps{
			DaemonBootId:   bootId,
			Store:          d.store,
			SetDaemonToken: d.setToken,
		}),
		orgfsConfig: routes.OrgFsConfig(routes.OrgFsDeps{
			ConfigPath: os.Getenv("ORGFS_SIDECAR_CONFIG_PATH"),
			// The relayed config is also the daemon's own org-fs credential: the
			// skill prefetch uses it to pull a whole set in one API request rather
			// than walking the mount file by file.
			OnConfig: func(baseUrl, orgSlug, token string) {
				d.orgFsLinks.SetAPIConfig(orgfs.APIConfig{
					BaseUrl: baseUrl, OrgSlug: orgSlug, Token: token,
				})
			},
		}),
		fs: map[string]http.HandlerFunc{
			"read":   routes.Read(fsDeps),
			"write":  routes.Write(fsDeps),
			"unlink": routes.Unlink(fsDeps),
			"mkdir":  routes.Mkdir(fsDeps),
			"rename": routes.Rename(fsDeps),
			"edit":   routes.Edit(fsDeps),
			"grep":   routes.Grep(fsDeps),
			"glob":   routes.Glob(fsDeps),
			"bash":   routes.Bash(routes.BashDeps{RepoDir: repoDir, TaskManager: d.tasks}),
		},
		git: map[string]http.HandlerFunc{
			"status":  routes.GitStatus(gitDeps),
			"diff":    routes.GitDiff(gitDeps),
			"publish": routes.GitPublish(gitDeps),
			"discard": routes.GitDiscard(gitDeps),
			"rebase":  routes.GitRebase(gitDeps),
		},
		setup: map[string]http.HandlerFunc{
			"clone": routes.Setup("clone", func(bool) { d.orchestrator.ResumeFrom(setup.StepClone) }),
			// `force` is honoured by install and start; each documents what it
			// bypasses on the orchestrator. It is carried into the queued step
			// rather than applied here, so a step already in flight cannot undo
			// it.
			"install": routes.Setup("install", d.orchestrator.ResumeInstall),
			"start":   routes.Setup("start", d.orchestrator.ResumeStart),
		},
		tasksList:    routes.TasksList(tasksDeps),
		tasksGet:     routes.TasksGet(tasksDeps),
		tasksKill:    routes.TasksKill(tasksDeps),
		tasksKillAll: routes.TasksKillAll(tasksDeps),
		tasksDelete:  routes.TasksDelete(tasksDeps),
		tasksStream:  routes.TasksStream(tasksDeps),
		exec: routes.Exec(routes.ExecDeps{
			RepoDir:     repoDir,
			Store:       d.store,
			TaskManager: d.tasks,
			Lifecycle:   d.lifecycle,
			GetStatus:   d.getStatus,
			SetStatus:   d.setStatus,
		}),
		toolsSync: routes.ToolsSync(routes.ToolsDeps{AppRoot: appRoot, RepoDir: repoDir}),
		mcpLogin:  routes.NewMcpLogin(),
	}

	d.mux = http.NewServeMux()
	d.registerSandboxRoutes(d.mux, sandboxPrefix, h)

	if diskCfg, found, err := config.ReadDiskConfig(repoDir); err != nil {
		slog.Error("ignoring malformed .decocms/daemon.json", "error", err)
	} else if found {
		if reason := config.Validate(diskCfg); reason != "" {
			slog.Error("ignoring invalid .decocms/daemon.json", "reason", reason)
		} else {
			d.store.Hydrate(diskCfg)
			d.orchestrator.Handle(config.Transition{Kind: config.KindBootstrap, Config: diskCfg})
		}
	}
	if d.store.Read() == nil {
		slog.Info("daemon ready, unclaimed — waiting for workload config", "boot_id", bootId)
	}

	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigs
		d.shutdown()
	}()

	server := &http.Server{
		Addr:              fmt.Sprintf("0.0.0.0:%d", port),
		Handler:           d,
		ReadHeaderTimeout: 30 * time.Second,
	}
	slog.Error("http server exited", "err", server.ListenAndServe())
	os.Exit(1)
}

// writeGlabConfig puts the git credential where `glab` reads it, for a GitLab
// checkout. Best-effort and silent: the CLI is a convenience for the harness,
// and the clone/push path does not depend on it — a failure here must never
// fail a run. No-op (and removes a stale file) for any non-GitLab remote, so a
// pod that switches repos cannot leave another provider's token behind.
//
// ⚠️ SECURITY: the file embeds a live token — 0600, and never logged.
func writeGlabConfig(cfg *config.Enriched) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return
	}
	path := config.GlabConfigPath(home)
	content := ""
	if cfg != nil {
		content = config.GlabConfigFromCloneUrl(cfg.CloneUrl())
	}
	if content == "" {
		os.Remove(path)
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return
	}
	// Remove first: WriteFile's mode applies only on create, so writing over a
	// leftover would inherit its permissions. glab refuses anything but 0600.
	os.Remove(path)
	os.WriteFile(path, []byte(content), 0o600)
}
