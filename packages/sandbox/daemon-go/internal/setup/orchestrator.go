package setup

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/config"
	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/gitx"
	"github.com/decocms/studio/sandbox-daemon/internal/lifecycle"
	"github.com/decocms/studio/sandbox-daemon/internal/paths"
	"github.com/decocms/studio/sandbox-daemon/internal/proc"
	"github.com/decocms/studio/sandbox-daemon/internal/telemetry"
)

type Step string

const (
	StepClone   Step = "clone"
	StepInstall Step = "install"
	StepStart   Step = "start"
)

var stepRank = map[Step]int{StepClone: 3, StepInstall: 2, StepStart: 1}

const installLogMaxBytes = 10 * 1024 * 1024

type orchestratorBroadcaster interface {
	BroadcastChunk(source, data string, opts ...events.ChunkOpts)
	Emit(name string, payload any)
}

type OrchestratorDeps struct {
	AppRoot      string
	RepoDir      string
	LogsDir      string
	Store        *config.Store
	TaskManager  *proc.TaskManager
	SetStatus    func(next events.DaemonStatus)
	GetStatus    func() events.DaemonStatus
	Broadcaster  orchestratorBroadcaster
	InstallState *InstallState
	Lifecycle    *lifecycle.Manager
	BranchStatus *gitx.BranchStatusMonitor
	// CommitSigning is what the pod signs commits with; zero means unsigned.
	CommitSigning gitx.CommitSigning
}

type Orchestrator struct {
	deps OrchestratorDeps

	mu                sync.Mutex
	queue             []Step
	running           bool
	checkingOut       bool
	currentBranchHead string
	latestScripts     []string
	hasScripts        bool
	// A fresh install not yet published as a golden — published by
	// PublishPendingGolden() once the dev server is confirmed healthy. Nil when
	// the boot restored an existing golden (nothing new to publish).
	pendingGolden *GoldenParams
	// The `running` state a checkout interrupted, restored by stepStartInner
	// when the dev server turns out never to have stopped. Zero otherwise.
	interruptedRunning events.LifecycleState
	// "Run this step even though the usual short-circuit says it is already
	// done." Set by ResumeInstall/ResumeStart and consumed by the step itself,
	// so the intent travels WITH the queued step: a caller that mutated shared
	// state instead would have it overwritten by whatever is already in flight.
	forceInstall bool
	forceStart   bool

	// Held for the duration of a secondary-checkout sweep. Its own lock, not
	// `mu`: the sweep runs OFF the step queue (see CloneSecondariesNow) and must
	// not block, or be blocked by, the primary's pipeline. Two concurrent sweeps
	// would both pass the same HasGitRepo check and fork two clones into one dir.
	secondaryMu sync.Mutex

	// Bumped per chunk of setup output: WaitCheckout's progress signal.
	outputSeq atomic.Int64

	appsMu     sync.Mutex
	apps       map[string]*extraApp
	sniffersMu sync.Mutex
	sniffers   map[string]*proc.PortSniffer

	// ctx is cancelled by Shutdown; every clone and checkout derives from it.
	ctx    context.Context
	cancel context.CancelFunc
	// The checkout in flight, if any: the branch it targets and how to drop
	// it once the configured branch moves on. Guarded by mu.
	checkoutBranchName string
	checkoutCancel     context.CancelFunc
	// Clones and checkouts in flight, so Shutdown can wait them out;
	// gitOpsIdle, when set, is closed once the count drops to zero. Guarded
	// by mu.
	gitOps     int
	gitOpsIdle chan struct{}
	// treeStep names the checkout step writing the working tree, if one is.
	// Guarded by mu.
	treeStep string
}

func NewOrchestrator(deps OrchestratorDeps) *Orchestrator {
	o := &Orchestrator{
		deps:     deps,
		apps:     map[string]*extraApp{},
		sniffers: map[string]*proc.PortSniffer{},
	}
	o.ctx, o.cancel = context.WithCancel(context.Background())
	deps.TaskManager.OnTaskExit(func(s proc.TaskSummary) {
		if s.LogName == "" || !proc.IsWellKnownStarter(s.LogName) {
			return
		}
		// Counted before the intentional gate below: a restart the daemon asked
		// for and a user app crashlooping are the same event from outside the
		// pod, and telling them apart is the whole point of the attribute.
		telemetry.RecordDevServerExit(context.Background(), s.Intentional)
		if s.Intentional {
			return
		}
		if s.ExitCode == nil || *s.ExitCode == 0 {
			return
		}
		reason := fmt.Sprintf("dev script exited with code %d", *s.ExitCode)
		o.chunk("\r\n[orchestrator] " + reason + "\r\n")
		o.deps.SetStatus(events.DaemonStatus{State: "error", Reason: reason})
		// A server that reached `running` started fine — it died. That is a
		// CRASH, and `crashed` is restartable, so devwatch respawns it. Calling
		// it `start-failed` disarms the watchdog for the life of the pod
		// (restartablePhase excludes it), and nothing else calls RestartDev, so
		// the sandbox stays permanently dark while still reporting ready. The
		// path that produced this in prod: something SIGTERMs dev, yarn reports
		// the signal as exit code 1, and a pool pod serving 200 a moment ago
		// latches start-failed and is then handed to a run with nothing on the
		// dev port. `start-failed` stays correct for a server that never came
		// up (still `starting`) — that is a real failure to start.
		phase := o.deps.Lifecycle.Current().Phase
		target := DevExitPhase(phase)
		if phase != target {
			o.deps.Lifecycle.Transition(events.LifecycleState{Phase: target, Error: reason})
		}
	})
	return o
}

// DevExitPhase is the lifecycle phase a non-zero, unintentional dev-script exit
// moves to, given the phase it happened in. See the call site in OnTaskExit for
// why `running` must not become `start-failed`.
func DevExitPhase(current string) string {
	// Already crashed and died again: stay crashed. devwatch owns the bound on
	// repeated failures (MaxRestarts, then its own ActionGiveUp transition to
	// start-failed) — latching here instead would disarm it after one retry.
	if current == events.PhaseRunning || current == events.PhaseCrashed {
		return events.PhaseCrashed
	}
	return events.PhaseStartFailed
}

func (o *Orchestrator) ResumeFrom(step Step) {
	o.clearCrashError()
	o.enqueue(step)
}

// ResumeInstall queues an install. `force` makes it run even when the install
// fingerprint still matches — the fingerprint is the package manager, the
// runtime and the branch HEAD, so a dependency added to the working tree
// without a commit is invisible to it and the step would skip an install the
// caller knows it needs.
func (o *Orchestrator) ResumeInstall(force bool) {
	o.armForce(&o.forceInstall, force)
	o.clearCrashError()
	o.enqueue(StepInstall)
}

// ResumeStart queues a start. `force` respawns the dev server even when the
// same command is already running or the install fingerprint does not match —
// the two short-circuits that otherwise make this a no-op. It is the user
// asking for the process back: after a failed install (which stopped the dev
// task and marked the fingerprint bad) nothing else can bring it up, and a
// restart that silently does nothing is how freshly pushed env never reaches
// the process it was pushed for.
func (o *Orchestrator) ResumeStart(force bool) {
	o.armForce(&o.forceStart, force)
	o.clearCrashError()
	o.enqueue(StepStart)
}

// armForce raises a force flag for the step about to be queued. Never lowers
// one: a plain resume arriving between a forced resume and its step must not
// cancel the force.
func (o *Orchestrator) armForce(flag *bool, force bool) {
	if !force {
		return
	}
	o.mu.Lock()
	*flag = true
	o.mu.Unlock()
}

// takeForce reads and clears a force flag. Consumed inside the step, once: a
// second step must not inherit the first one's intent.
func (o *Orchestrator) takeForce(flag *bool) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	forced := *flag
	*flag = false
	return forced
}

// RestartDev force-respawns the dev server. It clears a latched crash error
// (so the start step below isn't skipped) and unconditionally stops the current
// dev task before restarting, so it recovers a process that is alive-but-wedged
// (bound the wrong port, hung after a reclaim) as well as one that has already
// died. Used by the liveness watchdog (see internal/devwatch); a plain
// ResumeFrom(StepStart) would short-circuit on "dev already running".
func (o *Orchestrator) RestartDev() {
	o.clearCrashError()
	// Forced for the same reason it stops the task by hand: the gates below
	// are what make a plain resume a no-op. Without it the fingerprint check
	// refuses every restart after a failed install, which is exactly when the
	// watchdog is the only thing left trying.
	o.armForce(&o.forceStart, true)
	o.stopDevTask()
	o.enqueue(StepStart)
}

// clearCrashError un-latches the `error` status a non-zero dev-script exit sets
// (see OnTaskExit). Without this, stepStartInner's `status != running` guard
// silently skips every subsequent start — so a reclaim or watchdog restart onto
// a VM whose dev server had crashed would never bring it back.
func (o *Orchestrator) clearCrashError() {
	if o.deps.GetStatus().State == "error" {
		o.deps.SetStatus(events.DaemonStatus{State: "running"})
	}
}

// clearCrashErrorFor un-latches a dev-crash error for every transition that
// queues a step. Each step ends in stepStart, which skips while the status is
// `error`. A pm/runtime change after a crash used to install, skip the start,
// and leave the lifecycle in `installing` with nothing running.
func (o *Orchestrator) clearCrashErrorFor(t config.Transition) {
	if _, queuesStep := transitionToStep(t); queuesStep {
		o.clearCrashError()
	}
}

func (o *Orchestrator) Handle(t config.Transition) {
	// EVERY transition, before the kind is even looked at. `Classify` returns the
	// FIRST kind that matches and the credential checks are last, so credentials
	// arriving alongside a port/pm/runtime/repos/env change are labelled that
	// instead — and only bootstrap and branch-change reach `gitSetup`, where this
	// otherwise runs. A warm-pool pod adopted by a claim is exactly that case: the
	// claim's config differs from the pool template's on the workload, so the PAT
	// riding the same payload was stored and never written to disk, leaving the
	// pod on the clone token, which by definition cannot reach a private
	// dependency in another repository.
	//
	// Idempotent (clear-then-write), so paying it on every transition costs two
	// file writes and buys independence from Classify's ordering.
	cfg := o.deps.Store.Read()
	o.installGitCredentials(cfg)
	if cfg != nil {
		o.dropStaleCheckout(cfg.Branch())
	}
	if t.Kind == config.KindGitCredentialRefresh {
		if t.CloneUrl != "" {
			o.syncGitRemoteCredentials(t.CloneUrl)
		}
		// Nothing else to do: the install above IS the fix for a credential
		// edited in the UI on a pod that is already serving, and a dropped one
		// has to stop working here rather than at the next boot.
		return
	}
	o.clearCrashErrorFor(t)
	// Secondary checkouts, off the queue. Classify() has no opinion on
	// `git.repositories` — a patch that only adds one is a no-op transition, so
	// before this the config push alone cloned nothing and the whole feature
	// rode on TASK_ADD_REPO's explicit `setup/clone` kick, which queues behind
	// whatever pipeline is in flight. A secondary added while the primary was
	// installing therefore appeared 2-3 MINUTES late, long after the caller gave
	// up. Nothing about a sibling checkout needs the primary's install or a dev
	// restart, so it does not belong in that queue at all. Idempotent (existing
	// checkouts are skipped), so running it on every apply costs one stat each.
	go o.CloneSecondariesNow()

	step, ok := transitionToStep(t)
	if !ok {
		// Every step ends in stepStart, which syncs them; an apps-only patch has no step.
		go o.SyncExtraApps()
		return
	}
	o.enqueue(step)
}

// dropStaleCheckout cancels a checkout in flight whose branch is no longer the
// configured one. Its network retries can wait about a minute, and the step
// queue holds the checkout of the new branch behind it.
func (o *Orchestrator) dropStaleCheckout(branch string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.checkoutCancel == nil || o.checkoutBranchName == branch {
		return
	}
	o.checkoutCancel()
	o.checkoutCancel = nil
}

// baseCtx is o.ctx, or Background for an Orchestrator built without
// NewOrchestrator (tests).
func (o *Orchestrator) baseCtx() context.Context {
	if o.ctx == nil {
		return context.Background()
	}
	return o.ctx
}

// beginGitOp counts a clone or checkout for Shutdown to wait on. Call the
// returned func when it ends.
func (o *Orchestrator) beginGitOp() func() {
	o.mu.Lock()
	o.gitOps++
	o.mu.Unlock()
	return func() {
		o.mu.Lock()
		o.gitOps--
		if o.gitOps == 0 && o.gitOpsIdle != nil {
			close(o.gitOpsIdle)
			o.gitOpsIdle = nil
		}
		o.mu.Unlock()
	}
}

// shuttingDown reports whether Shutdown has run.
func (o *Orchestrator) shuttingDown() bool {
	return o.baseCtx().Err() != nil
}

// ShutdownResult says what Shutdown left running.
type ShutdownResult struct {
	// Drained is true when every clone and checkout stopped within the wait.
	Drained bool
	// TreeStep names a checkout step still writing the working tree when the
	// wait ran out, and Branch the branch it was switching to. Empty when
	// none was: then nothing writes the tree any more, since no tree write
	// starts after Shutdown.
	TreeStep string
	Branch   string
}

// Shutdown stops every clone and checkout and waits up to `wait` for them to
// end, so the shutdown sync does not publish a tree a checkout is writing.
//
// Network steps (ls-remote, fetch, clone) are killed and retry waits end at
// once: they never write the user's tree, and a slow fetch must not hold up
// the publish that saves the user's work. A checkout step already writing the
// tree (WriteTree: the checkout and the stash around it) runs to its end,
// since one cut off halfway leaves a tree worse than either branch; one not
// yet started never starts.
func (o *Orchestrator) Shutdown(wait time.Duration) ShutdownResult {
	o.mu.Lock()
	// Under mu, which writeTree holds while it checks the context: once this
	// returns, no tree write can start.
	if o.cancel != nil {
		o.cancel()
	}
	var idle chan struct{}
	if o.gitOps > 0 {
		if o.gitOpsIdle == nil {
			o.gitOpsIdle = make(chan struct{})
		}
		idle = o.gitOpsIdle
	}
	o.mu.Unlock()
	if idle == nil {
		return ShutdownResult{Drained: true}
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-idle:
		return ShutdownResult{Drained: true}
	case <-timer.C:
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	return ShutdownResult{TreeStep: o.treeStep, Branch: o.checkoutBranchName}
}

// writeTree is CheckoutBranchParams.WriteTree: it records the step for
// Shutdown, and refuses to start once ctx is done (Shutdown cancels it under
// the same lock).
func (o *Orchestrator) writeTree(ctx context.Context, step string, write func() int) (int, error) {
	o.mu.Lock()
	if err := ctx.Err(); err != nil {
		o.mu.Unlock()
		return -1, err
	}
	o.treeStep = step
	o.mu.Unlock()
	defer func() {
		o.mu.Lock()
		o.treeStep = ""
		o.mu.Unlock()
	}()
	return write(), nil
}

// CloneSecondariesNow checks out any secondary repository the current config
// names and the disk does not have yet, without waiting for a step.
//
// Safe to call concurrently and repeatedly: serialized on secondaryMu, and
// cloneSecondaryRepos skips checkouts already present.
func (o *Orchestrator) CloneSecondariesNow() {
	defer func() { recover() }()
	cfg := o.deps.Store.Read()
	if cfg == nil {
		return
	}
	if len(cfg.AdditionalRepositories()) == 0 {
		return
	}
	o.secondaryMu.Lock()
	defer o.secondaryMu.Unlock()
	o.cloneSecondaryRepos(cfg)
}

func (o *Orchestrator) IsRunning() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.running
}

func (o *Orchestrator) PendingCount() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.queue)
}

// CheckoutInFlight reports a clone step queued or running: the primary
// checkout is being written, and HEAD, the index and the files on disk can
// disagree until it ends.
func (o *Orchestrator) CheckoutInFlight() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.checkingOut || slices.Contains(o.queue, StepClone)
}

// Variable only so the test can shorten it.
var checkoutPoll = 500 * time.Millisecond

// WaitCheckout blocks while CheckoutInFlight and reports whether the checkout
// settled. It gives up once the step has gone `stall` without progress: no
// setup output and no bytes landing under `.git`. Git prints nothing about a
// transfer into a pipe, so the bytes are the only sign a long clone is alive.
func (o *Orchestrator) WaitCheckout(stall time.Duration) bool {
	var mark int64 = -1
	lastProgress := time.Now()
	for o.CheckoutInFlight() {
		if m := o.outputSeq.Load() + dirBytes(filepath.Join(o.deps.RepoDir, ".git")); m != mark {
			mark, lastProgress = m, time.Now()
		} else if time.Since(lastProgress) >= stall {
			return false
		}
		time.Sleep(checkoutPoll)
	}
	return true
}

func dirBytes(root string) int64 {
	var n int64
	filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, err := d.Info(); err == nil {
				n += info.Size()
			}
		}
		return nil
	})
	return n
}

func (o *Orchestrator) DiscoveredScripts() ([]string, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.latestScripts, o.hasScripts
}

// PublishPendingGolden publishes this boot's fresh install as the golden, called
// only once the probe confirms the dev server healthy — a broken-but-exit-0
// install must never become a sticky golden. No-op when nothing is pending.
func (o *Orchestrator) PublishPendingGolden() {
	o.mu.Lock()
	pending := o.pendingGolden
	o.pendingGolden = nil
	o.mu.Unlock()
	if pending == nil {
		return
	}
	// Untee'd, matching the TS daemon: publish runs after the dev server is up,
	// and its log belongs in the setup stream, not in the pod's stdout.
	pending.Log = func(m string) { o.rawChunk(m + "\r\n") }
	PublishGolden(*pending)
	PruneGoldens("")
	// L2 last: it is the slow one (compress + read-back over the network), and a
	// no-op both when the key already exists — the common case after an L2
	// restore — and when GOLDEN_CACHE_REMOTE is unset. The store is read-only in
	// a tenant pod, so today this only ever logs a failure to write; that changes
	// when a trusted publisher gets the writable mount.
	PublishRemoteGolden(RemoteGoldenFrom(*pending))
}

func (o *Orchestrator) enqueue(step Step) {
	o.mu.Lock()
	rank := stepRank[step]
	for _, q := range o.queue {
		if stepRank[q] >= rank {
			o.mu.Unlock()
			return
		}
	}
	// Nothing queued outranks this step (the loop above returned if it did), and
	// a higher-rank step subsumes every lower one — runStep(clone) runs
	// clone→install→start. So the queue never holds more than one step.
	o.queue = append(o.queue[:0], step)
	shouldDrain := !o.running
	if shouldDrain {
		o.running = true
	}
	o.mu.Unlock()
	if shouldDrain {
		go o.drain()
	}
}

func (o *Orchestrator) drain() {
	for {
		o.mu.Lock()
		if len(o.queue) == 0 {
			o.running = false
			o.mu.Unlock()
			return
		}
		step := o.queue[0]
		o.queue = o.queue[1:]
		// Under the same lock as the dequeue, so CheckoutInFlight never sees
		// the clone step neither queued nor running.
		if step == StepClone {
			o.checkingOut = true
		}
		o.mu.Unlock()

		o.chunk(fmt.Sprintf("[orchestrator] running step: %s\r\n", step))
		func() {
			defer func() {
				if r := recover(); r != nil {
					o.chunk(fmt.Sprintf("\r\n[orchestrator] step %s crashed: %v\r\n", step, r))
				}
			}()
			o.runStep(step)
		}()
	}
}

// A running dev server is stopped by whoever actually invalidates it — the
// install (which rewrites node_modules under it) and a start whose command
// differs — never up front, on the assumption that a step implies a restart.
// The assumption is what breaks a tenant warm pool: a claim onto a pod that is
// already serving arrives as branch-change, and the thread branch points at the
// same commit the pool warmed, so the checkout leaves the tree byte-identical.
// Killing dev there rebuilds a framework that was already answering requests
// (~2min for a faststore/Next app) — the whole value of the warm pod, spent on
// a no-op. Same commit + same fingerprint now keeps the process: install
// short-circuits on the fingerprint, and stepStart sees its own command already
// running and skips.
func (o *Orchestrator) runStep(step Step) {
	switch step {
	case StepClone:
		if !o.stepClone() {
			return
		}
		if !o.stepInstall() {
			return
		}
		o.stepStart()
	case StepInstall:
		if !o.stepInstall() {
			return
		}
		o.stepStart()
	case StepStart:
		o.stepStart()
	}
}

func (o *Orchestrator) chunk(data string) {
	o.outputSeq.Add(1)
	o.deps.Broadcaster.BroadcastChunk("setup", data)
}

func (o *Orchestrator) rawChunk(data string) {
	o.outputSeq.Add(1)
	o.deps.Broadcaster.BroadcastChunk("setup", data, events.ChunkOpts{Tee: false})
}

func (o *Orchestrator) stepClone() bool {
	defer func() {
		o.mu.Lock()
		o.checkingOut = false
		o.mu.Unlock()
	}()
	return timedPhase("clone", o.stepCloneInner)
}

func (o *Orchestrator) stepInstall() bool {
	return timedPhase("install", o.stepInstallInner)
}

// startOutcome is what a start attempt actually did. "skipped" is not a boot
// phase — nothing was spawned — so it is deliberately not reported.
type startOutcome string

const (
	startDone    startOutcome = "done"
	startFailed  startOutcome = "failed"
	startSkipped startOutcome = "skipped"
)

// start cannot use timedPhase, for two reasons.
//
// It has three outcomes rather than two: a skipped start spawned nothing, so
// there is no phase to report.
//
// And it does not finish when this function returns. TaskManager.Spawn returns
// once the process exists, not once it serves — timing that would measure fork
// latency and would record every immediately-crashing dev script as a healthy
// start. So the attempt is left open and closed by the lifecycle, which is
// where both terminal states arrive: running (the probe reached the server) or
// start-failed (no start command, or the script exited non-zero).
func (o *Orchestrator) stepStart() {
	o.deps.Lifecycle.NoteStartAttempt()
	// startFailed already transitioned to start-failed, which closed the attempt.
	if o.stepStartInner() == startSkipped {
		o.deps.Lifecycle.CancelStartAttempt()
	}
	o.SyncExtraApps()
}

// timedPhase times one setup step and reports it under the same instrument the
// TaskManager phases use. Wrapping the three step methods here rather than
// threading a timer through their many exit points is what makes `clone` and
// `install` measurable at all — neither goes through the PhaseManager, so until
// now sandbox.daemon.phase.duration covered only the dev-server spawn and user
// commands, despite claiming otherwise.
//
// A step signals failure by returning false, which aborts the pipeline.
func timedPhase(name string, run func() bool) bool {
	startedAt := time.Now()
	ok := run()
	status := "done"
	if !ok {
		status = "failed"
	}
	telemetry.RecordPhase(context.Background(), name, status, time.Since(startedAt).Milliseconds())
	return ok
}

func (o *Orchestrator) stepCloneInner() bool {
	cfg := o.deps.Store.Read()
	if cfg == nil {
		return false
	}
	cloneUrl := cfg.CloneUrl()

	if cloneUrl != "" && paths.HasGitRepo(o.deps.RepoDir) {
		o.syncGitRemoteCredentials(cloneUrl)
	}

	if cloneUrl != "" && !paths.HasGitRepo(o.deps.RepoDir) {
		o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseCloning})
		endGitOp := o.beginGitOp()
		cloneLogPath := paths.AppLogPath(o.deps.LogsDir, "clone")
		os.Remove(cloneLogPath)
		cloneTee := proc.NewLogTee(cloneLogPath, installLogMaxBytes)
		result := SpawnClone(CloneDeps{
			RepoDir:              o.deps.RepoDir,
			CloneUrl:             cloneUrl,
			Branch:               cfg.Branch(),
			SubmoduleCredentials: cfg.SubmoduleCredentials(),
			// LogsDir IS the daemon's tmp dir (appRoot/tmp); the submodule fetch
			// parks its credentials file there rather than in the shared /tmp.
			TmpDir: o.deps.LogsDir,
			OnChunk: func(data string) {
				o.rawChunk(data)
				cloneTee.Write(data)
			},
			Ctx: o.baseCtx(),
		})
		cloneTee.Close()
		endGitOp()
		if result.Code != 0 && o.shuttingDown() {
			// Killed by Shutdown, not failed: the phase stays cloning, which
			// also keeps the shutdown sync off this partial tree.
			o.chunk("\r\n[orchestrator] clone stopped: the daemon is shutting down\r\n")
			return false
		}
		if result.Code != 0 {
			errMsg := fmt.Sprintf("exit %d", result.Code)
			o.chunk(fmt.Sprintf("\r\n[orchestrator] clone failed (%s)\r\n", errMsg))
			o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseCloneFailed, Error: errMsg})
			return false
		}
		if result.FetchBase != nil {
			go func() {
				defer func() { recover() }()
				result.FetchBase(func(data string) { o.rawChunk(data) })
				o.deps.BranchStatus.Refresh()
			}()
		}
	} else if cloneUrl != "" {
		branch := cfg.Branch()
		if branch != "" && !config.IsSyntheticBranch(branch) {
			o.noteInterruptedRunning()
			o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseCheckingOut, To: branch})
			if err := o.checkoutBranch(branch); err != nil {
				if errors.Is(err, context.Canceled) {
					// Superseded by a newer branch (its step is queued) or the
					// daemon is stopping: neither is a failed checkout.
					o.chunk(fmt.Sprintf("\r\n[orchestrator] %s\r\n", err.Error()))
					return false
				}
				o.failCheckout(branch, err)
				return false
			}
		} else {
			o.chunk("[orchestrator] repo already cloned\r\n")
		}
	}

	// Same lock as the off-queue sweep — a bootstrap's pipeline and a config
	// patch's sweep can otherwise clone the same directory twice at once.
	o.secondaryMu.Lock()
	o.cloneSecondaryRepos(cfg)
	o.secondaryMu.Unlock()

	o.gitSetup(cfg)
	o.fillApplicationDefaults()
	// Before install, so install runs against the up-to-date lockfile.
	o.maybeFastForwardToBase()
	// Re-read HEAD: the fast-forward may have moved it past what gitSetup's
	// checkout captured, and installState fingerprints against this field.
	o.refreshBranchHead()
	o.deps.BranchStatus.Refresh()
	o.prepareAndroidGradle(cfg)
	return true
}

// Off the boot path: a restore extracts up to a few GB, and `qa-android start`
// waits on the marker PrepareAndroidGradle holds rather than on the checkout.
func (o *Orchestrator) prepareAndroidGradle(cfg *config.Enriched) {
	if os.Getenv("STUDIO_SANDBOX_ANDROID_EMULATOR") == "" {
		return
	}
	gradleHome := os.Getenv("GRADLE_USER_HOME")
	if gradleHome == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return
		}
		gradleHome = filepath.Join(home, ".gradle")
	}
	p := AndroidGradleParams{
		CacheRoot:  os.Getenv("DEPS_CACHE_ROOT"),
		GradleHome: gradleHome,
		OrgId:      cfg.OrgId,
		CloneUrl:   resolveCloneUrl(cfg, o.deps.RepoDir),
		Env:        os.Getenv("SANDBOX_ENV"),
		Log:        func(m string) { o.chunk(m + "\r\n") },
	}
	go func() {
		defer func() { recover() }()
		PrepareAndroidGradle(p)
	}()
}

// secondaryCloneConcurrency bounds the parallel git processes. The pod has 1-2
// CPUs and clones are network-bound, so a handful overlaps usefully while a
// 17-repo org cannot fork seventeen gits at its own boot.
const secondaryCloneConcurrency = 4

// cloneSecondaryRepos checks out the extra repositories beside the primary.
//
// Never fails the stage: the sandbox's contract is the primary checkout, and a
// secondary that will not clone (a revoked token, a repo since deleted) must
// leave the agent with a working pod rather than no pod. Each failure is
// announced on the stream so the absence is visible rather than mysterious.
//
// Already-present checkouts are skipped, so this is idempotent across the
// re-provisions and config patches that reach a live pod.
func (o *Orchestrator) cloneSecondaryRepos(cfg *config.Enriched) {
	type job struct {
		name, dir, cloneUrl, branch string
		submodules                  []config.SubmoduleCredential
	}
	jobs := make([]job, 0, len(cfg.AdditionalRepositories()))
	for _, repo := range cfg.AdditionalRepositories() {
		name := ""
		if repo.RepoName != nil {
			name = *repo.RepoName
		}
		dir, ok := paths.SecondaryRepoDir(o.deps.RepoDir, name)
		if !ok {
			o.chunk(fmt.Sprintf("\r\n[orchestrator] skipping secondary repo with unusable name %q\r\n", name))
			continue
		}
		if paths.HasGitRepo(dir) {
			continue
		}
		branch := ""
		if repo.Branch != nil {
			branch = *repo.Branch
		}
		jobs = append(jobs, job{name, dir, *repo.CloneUrl, branch, repo.SubmoduleCredentials})
	}
	if len(jobs) == 0 {
		return
	}

	o.chunk(fmt.Sprintf("\r\n[orchestrator] cloning %d secondary repo(s)\r\n", len(jobs)))
	slots := make(chan struct{}, secondaryCloneConcurrency)
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Add(1)
		go func(j job) {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			defer o.beginGitOp()()
			// Its own tmp dir, so two clones cannot write each other's
			// submodule PATs into one fixed-name credentials file.
			result := SpawnClone(CloneDeps{
				RepoDir:              j.dir,
				CloneUrl:             j.cloneUrl,
				Branch:               j.branch,
				SubmoduleCredentials: j.submodules,
				TmpDir:               SecondaryCloneTmpDir(o.deps.LogsDir, j.name),
				// Output is dropped rather than streamed: N clones interleaving
				// line-by-line is unreadable, and the primary owns the stream.
				OnChunk: func(string) {},
				Ctx:     o.baseCtx(),
			})
			if result.Code != 0 && o.shuttingDown() {
				o.chunk(fmt.Sprintf("\r\n[orchestrator] secondary repo %s: clone stopped, the daemon is shutting down\r\n", j.name))
				return
			}
			if result.Code != 0 {
				o.chunk(fmt.Sprintf("\r\n[orchestrator] secondary repo %s failed to clone (exit %d) — continuing without it\r\n", j.name, result.Code))
				return
			}
			o.chunk(fmt.Sprintf("\r\n[orchestrator] secondary repo %s ready\r\n", j.name))
		}(j)
	}
	wg.Wait()
}

// maybeFastForwardToBase advances an idle, unchanged sandbox to its base
// branch. No-op unless the branch is clean-of-commits and behind base.
func (o *Orchestrator) maybeFastForwardToBase() {
	result := gitx.FastForwardToBase(o.deps.RepoDir)
	if !result.FastForwarded {
		return
	}
	pushed := ""
	if result.Pushed {
		pushed = ", pushed"
	}
	o.chunk(fmt.Sprintf(
		"[orchestrator] fast-forwarded %s to origin/%s (+%d commits%s)\r\n",
		result.Branch, result.Base, result.BehindBase, pushed,
	))
}

func (o *Orchestrator) stepInstallInner() bool {
	cfg := o.deps.Store.Read()
	if cfg == nil {
		return false
	}
	// Consumed here, ahead of every short-circuit below: a force this step
	// returns early on is a force this step answered, and leaving it armed
	// hands it to whatever install comes next — one that was never asked to
	// bypass its fingerprint and would reinstall a tree that did not move.
	forced := o.takeForce(&o.forceInstall)
	// Clone-only: the consumer wants the checkout, nothing else. Skipped here
	// rather than by omitting `application`, because fillApplicationDefaults
	// autodetects a package manager from the lockfile and would put the install
	// back — silently, and in parallel with whatever is using the checkout.
	if cfg.IsCloneOnly() {
		o.chunk("[orchestrator] clone-only: skipping dependency install\r\n")
		return true
	}
	// Forced: the shared install state is not consulted at all, so an install
	// finishing concurrently cannot mark the fingerprint good underneath this
	// one and turn it back into the skip it was asked to bypass.
	if !forced && o.deps.InstallState.IsInstalledFor(cfg, o.branchHead()) {
		o.broadcastDiscoveredScripts(cfg)
		return true
	}
	pm := cfg.PmName()
	if pm == "" {
		return true
	}

	// An install rewrites node_modules under whatever is reading it, so the dev
	// server goes down here — after every early return above, so a claim that
	// installs nothing keeps its warm process (see runStep).
	o.stopDevTask()
	o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseInstalling})

	// Timed from here so the reported cost is the whole dependency step: a failed
	// golden probe is real boot latency too.
	depsStartedAt := time.Now()
	cloneUrl := resolveCloneUrl(cfg, o.deps.RepoDir)
	bootId := os.Getenv("DAEMON_BOOT_ID")
	// Sampled BEFORE any restore or install touches the cache — afterwards every
	// cache reads as warm and the attribute would be useless.
	pkgCache := PkgCacheWarmth(cfg, o.deps.RepoDir)
	elapsedMs := func() int64 { return time.Since(depsStartedAt).Milliseconds() }

	// Golden fast path: reflink a cached node_modules for this exact lockfile and
	// skip install entirely. Best-effort — a miss or any failure falls through.
	golden := GoldenParams{
		CloneUrl:    cloneUrl,
		InstallRoot: paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath()),
		Pm:          pm,
		OrgId:       cfg.OrgId,
		Env:         os.Getenv("SANDBOX_ENV"),
		Log:         func(m string) { o.chunk(m + "\r\n") },
	}
	// The golden key is the lockfile, not the command that installed it. An
	// install override (one workspace of a monorepo, say) builds a different
	// tree from the same lockfile, so it neither restores a golden nor
	// publishes one: either direction would hand some sandbox the other's tree.
	useGolden := cfg.InstallCommand() == ""
	if useGolden && TryRestoreGolden(golden) {
		o.mu.Lock()
		o.pendingGolden = nil // restored an existing golden — nothing to publish
		o.mu.Unlock()
		relinked := o.relinkAfterGolden(cfg, RestoreL1)
		EmitDepsRestore(RestoreL1, cloneUrl, elapsedMs(), bootId, pkgCache)
		return o.finishGoldenInstall(cfg, forced, relinked)
	}

	// L2: the same lockfile may already be archived on the shared store even
	// though this node has never built it. Extracting it beats installing, and it
	// is the only tier that helps a pod that landed in a cold zone.
	//
	// A hit leaves pendingGolden set, so the healthy-boot transition seeds THIS
	// node's L1 from the extracted tree — the next pod here gets the reflink
	// instead of another extract. PublishRemoteGolden no-ops on an existing key,
	// so it is safe that the same transition also runs the L2 publish.
	if useGolden && TryRestoreRemoteGolden(RemoteGoldenFrom(golden)) {
		o.mu.Lock()
		o.pendingGolden = &golden
		o.mu.Unlock()
		relinked := o.relinkAfterGolden(cfg, RestoreL2)
		EmitDepsRestore(RestoreL2, cloneUrl, elapsedMs(), bootId, pkgCache)
		return o.finishGoldenInstall(cfg, forced, relinked)
	}

	o.chunk("[orchestrator] installing dependencies\r\n")

	installLogPath := paths.AppLogPath(o.deps.LogsDir, "install")
	os.Remove(installLogPath)
	installTee := proc.NewLogTee(installLogPath, installLogMaxBytes)

	code, ran := SpawnInstall(cfg, o.deps.RepoDir, cfg.Env, func(data string) {
		o.rawChunk(data)
		installTee.Write(data)
	})
	installTee.Close()
	if !ran {
		// Reported, not silent: this is the path every Deno project takes, and
		// without a line here "no data" and "the cache is irrelevant for this
		// runtime" look identical in the log store.
		EmitDepsRestore(RestoreNoInstall, cloneUrl, elapsedMs(), bootId, pkgCache)
		o.markInstallSucceeded(cfg)
		return true
	}
	if code != 0 {
		errMsg := fmt.Sprintf("exit %d", code)
		o.chunk(fmt.Sprintf("\r\n[orchestrator] install failed (%s)\r\n", errMsg))
		o.deps.InstallState.Mark(Fingerprint(cfg, o.branchHead()), false)
		o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseInstallFailed, Error: errMsg})
		return false
	}
	EmitDepsRestore(RestoreMiss, cloneUrl, elapsedMs(), bootId, pkgCache)
	o.markInstallSucceeded(cfg)

	// Not published yet: PublishPendingGolden runs off the probe's `running`
	// transition, so only a boot that actually came up publishes.
	if useGolden {
		o.mu.Lock()
		o.pendingGolden = &golden
		o.mu.Unlock()
	}

	// Install scripts (postinstall/prepare — lefthook, husky) can overwrite
	// .git/hooks; reinstall so branch protection and build-artifact unstaging
	// survive.
	if o.deps.RepoDir != "" {
		if err := gitx.InstallSandboxHooks(o.deps.RepoDir); err != nil {
			o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: could not reinstall sandbox git hooks: %s\r\n", err.Error()))
		}
	}

	go EmitInstalledDeps(DepMetricsInput{
		InstallRoot:    paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath()),
		PackageManager: pm,
		BootId:         bootId,
		RepoName:       cfg.RepoName(),
		Branch:         cfg.Branch(),
	})
	return true
}

// relinkAfterGolden runs the package manager's install on top of a tree the
// golden cache just restored. The golden is keyed and scoped to exactly one
// directory — <InstallRoot>/node_modules — so under Bun's isolated linker
// (the default for workspaces) only the shared .bun store travels with it.
// Every workspace's own node_modules, a directory of symlinks pointing back
// into that store, is missing, and an import from apps/* fails with
// "Cannot find package" even though the bytes are on disk. Installing here
// recreates them; the store is already warm, so it is a relink pass measured
// in tens of milliseconds, not a second install. Doing it unconditionally
// also keeps the fast path correct for hoisted and any future linker layout.
//
// Best-effort on an ordinary boot: a restored golden is still a usable tree,
// so a failure here is no worse than the skip-install behaviour it replaces —
// it is logged and the boot continues rather than being marked failed. The
// caller decides, because that stops being true for a FORCED install (see
// finishGoldenInstall); the bool says which happened.
func (o *Orchestrator) relinkAfterGolden(cfg *config.Enriched, tier RestoreSource) bool {
	o.chunk(fmt.Sprintf("[orchestrator] relinking workspaces after %s golden restore\r\n", tier))
	code, ran := SpawnInstall(cfg, o.deps.RepoDir, cfg.Env, func(data string) { o.rawChunk(data) })
	if !ran {
		return true
	}
	if code != 0 {
		o.chunk(fmt.Sprintf(
			"\r\n[orchestrator] warning: relink after %s golden restore failed (exit %d) — continuing with the restored tree\r\n",
			tier, code))
		return false
	}
	// The relink can run install scripts (postinstall/prepare — lefthook,
	// husky), which overwrite .git/hooks; reinstall them, same as the
	// full-install path.
	if o.deps.RepoDir != "" {
		if err := gitx.InstallSandboxHooks(o.deps.RepoDir); err != nil {
			o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: could not reinstall sandbox git hooks: %s\r\n", err.Error()))
		}
	}
	return true
}

// finishGoldenInstall records the outcome of an install the golden cache
// served, and reports whether the pipeline may continue.
//
// The relink is what makes the restored tree match the manifest, and on an
// ordinary boot the two already agree — so a failure is cosmetic and the boot
// goes on. A FORCED install is the opposite case by definition: the caller
// rewrote the manifest in the working tree, and the relink is the only thing
// that fetches what it added. Marking that a success hands the dev server a
// tree missing the very package the app being installed imports, and records
// a fingerprint saying it is installed, so nothing retries.
func (o *Orchestrator) finishGoldenInstall(cfg *config.Enriched, forced, relinked bool) bool {
	if forced && !relinked {
		errMsg := "relink after golden restore failed"
		o.chunk("\r\n[orchestrator] install failed (" + errMsg + ")\r\n")
		o.deps.InstallState.Mark(Fingerprint(cfg, o.branchHead()), false)
		o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseInstallFailed, Error: errMsg})
		return false
	}
	o.markInstallSucceeded(cfg)
	return true
}

func (o *Orchestrator) stepStartInner() startOutcome {
	forced := o.takeForce(&o.forceStart)
	cfg := o.deps.Store.Read()
	if cfg == nil {
		return startSkipped
	}
	// No install happened, so there is nothing to start — and the fingerprint
	// check below would report it as a mismatch, which reads like a failure.
	if cfg.IsCloneOnly() {
		return startSkipped
	}
	if status := o.deps.GetStatus(); status.State != "running" {
		o.chunk(fmt.Sprintf("\r\n[orchestrator] skipping start: status=%s (resume to retry)\r\n", status.State))
		return startSkipped
	}
	// A failed install stops the dev task and marks the fingerprint bad, so
	// this gate would then refuse every restart — the watchdog's included —
	// and leave the pod with no way back. A forced start is the way out.
	if !forced && !o.deps.InstallState.IsInstalledFor(cfg, o.branchHead()) {
		o.chunk("\r\n[orchestrator] skipping start: install fingerprint mismatch\r\n")
		return startSkipped
	}
	command, ok := o.buildStartCommand(cfg)
	if !ok {
		reason := o.diagnoseNoStartCommand(cfg)
		o.chunk(reason)
		flat := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(reason, "\r", " "), "\n", " "))
		o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseStartFailed, Error: flat})
		return startFailed
	}

	if runningCmd, runningCwd, found := o.deps.TaskManager.RunningCommandByLogName(command.Source); !forced && found &&
		runningCmd == command.Cmd && runningCwd == command.Cwd {
		o.chunk(fmt.Sprintf("[orchestrator] dev already running (%s) — skipping restart\r\n", command.Source))
		cur := o.deps.Lifecycle.Current().Phase
		if cur != events.PhaseRunning && cur != events.PhaseStarting {
			o.deps.Lifecycle.Transition(o.resumeAfterCheckout(cfg))
		}
		return startSkipped
	}
	o.stopDevTask()
	o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseStarting})
	overrides := map[string]string{}
	for k, v := range DenoCacheEnv(cfg, o.deps.RepoDir) {
		overrides[k] = v
	}
	for k, v := range cfg.Env {
		overrides[k] = v
	}
	o.deps.TaskManager.Spawn(proc.TaskSpec{
		Command:          command.Cmd,
		Cwd:              command.Cwd,
		Env:              BuildDevEnv(cfg, overrides),
		Label:            command.Label,
		Mode:             "pty",
		LogName:          command.Source,
		ReplaceByLogName: true,
	})
	return startDone
}

type startCommand struct {
	Cmd    string
	Cwd    string
	Label  string
	Source string
}

func (o *Orchestrator) buildStartCommand(cfg *config.Enriched) (startCommand, bool) {
	return buildMainStartCommand(cfg, paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath()))
}

// buildMainStartCommand is the main app's dev command: the project's dev
// override when set, else the package manager running the first well-known
// starter script. The override is logged as the "dev" task so everything that
// finds the dev server by log name (stop, restart, port sniffing) still does.
// Extra apps never take it: it names the main app's server.
func buildMainStartCommand(cfg *config.Enriched, cwd string) (startCommand, bool) {
	if dev := cfg.DevCommand(); dev != "" && cfg.PmName() != "" {
		cmd := fmt.Sprintf("%scd %s && %s", cfg.RuntimePathPrefix, cwd, dev)
		return startCommand{Cmd: cmd, Cwd: cwd, Label: "$ " + cmd, Source: proc.WellKnownStarters[0]}, true
	}
	return buildStartCommandAt(cfg, cwd)
}

func buildStartCommandAt(cfg *config.Enriched, cwd string) (startCommand, bool) {
	pm := cfg.PmName()
	if pm == "" {
		return startCommand{}, false
	}
	pmConf, ok := PackageManagers[pm]
	if !ok {
		return startCommand{}, false
	}
	scripts := proc.DiscoverScripts(cwd, pm)
	starter := ""
	for _, s := range proc.WellKnownStarters {
		for _, have := range scripts {
			if s == have {
				starter = s
				break
			}
		}
		if starter != "" {
			break
		}
	}
	if starter == "" {
		return startCommand{}, false
	}
	rc := PmRunCommand(cfg.RuntimePathPrefix, cwd, pmConf.RunPrefix, starter)
	return startCommand{Cmd: rc.Cmd, Cwd: cwd, Label: rc.Label, Source: starter}, true
}

func (o *Orchestrator) diagnoseNoStartCommand(cfg *config.Enriched) string {
	pm := cfg.PmName()
	if pm == "" {
		return "\r\n[orchestrator] skipping start: no package manager configured — update the VM config to enable a dev server\r\n"
	}
	pmConf := PackageManagers[pm]
	cwd := paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath())
	scripts := proc.DiscoverScripts(cwd, pm)
	if len(scripts) == 0 {
		hasManifest := false
		for _, m := range pmConf.Manifests {
			if _, err := os.Stat(filepath.Join(cwd, m)); err == nil {
				hasManifest = true
				break
			}
		}
		if !hasManifest {
			return fmt.Sprintf("\r\n[orchestrator] skipping start: no package manifest (%s) found at %s — update the VM config if a dev server should run\r\n", joinOr(pmConf.Manifests), cwd)
		}
		return fmt.Sprintf("\r\n[orchestrator] skipping start: no scripts defined in %s/package.json — update the VM config if a dev server should run\r\n", cwd)
	}
	return fmt.Sprintf("\r\n[orchestrator] skipping start: no 'dev' or 'start' script found (available: %s) — update the VM config to set the correct start script\r\n", strings.Join(scripts, ", "))
}

// noteInterruptedRunning remembers a serving state about to be interrupted by a
// checkout, so resumeAfterCheckout can put it back.
func (o *Orchestrator) noteInterruptedRunning() {
	prev := o.deps.Lifecycle.Current()
	if prev.Phase != events.PhaseRunning {
		return
	}
	o.mu.Lock()
	o.interruptedRunning = prev
	o.mu.Unlock()
}

// resumeAfterCheckout is the state to report once a checkout finishes without
// restarting the dev server. `starting` would be a lie: the process behind that
// port never stopped, and it costs a user the whole probe re-confirmation —
// 13–26s measured on a warm tenant-pool pod, during which Studio holds the
// booting overlay over a preview that is already answering requests. Falls back
// to `starting` when there is nothing to resume or the port moved under it (the
// saved port would then name something that is no longer there).
func (o *Orchestrator) resumeAfterCheckout(cfg *config.Enriched) events.LifecycleState {
	o.mu.Lock()
	prev := o.interruptedRunning
	o.interruptedRunning = events.LifecycleState{}
	o.mu.Unlock()

	starting := events.LifecycleState{Phase: events.PhaseStarting}
	if prev.Phase != events.PhaseRunning || prev.Port == 0 {
		return starting
	}
	if port, ok := cfg.Port(); ok && port != prev.Port {
		return starting
	}
	return prev
}

// failCheckout ends a checkout that could not reach the requested branch. The
// dev server still running from the previous branch is stopped: left up, it
// keeps answering on the preview URL with the wrong branch's code, and nothing
// on the page says so. clone-failed is not a restartable phase, so the watchdog
// leaves it down, and the daemon serves a failure page on the preview until a
// later checkout succeeds.
func (o *Orchestrator) failCheckout(branch string, err error) {
	o.chunk(fmt.Sprintf("\r\n[orchestrator] checkout failed: %s\r\n", err.Error()))
	// The serving state noted before the checkout no longer exists; a later
	// "dev already running" path must not report it back.
	o.mu.Lock()
	o.interruptedRunning = events.LifecycleState{}
	o.mu.Unlock()
	if o.deps.TaskManager != nil {
		o.chunk(fmt.Sprintf("[orchestrator] stopping the dev server: it was serving a branch other than '%s'\r\n", branch))
		o.stopDevTask()
	}
	o.deps.Lifecycle.Transition(events.LifecycleState{Phase: events.PhaseCloneFailed, Error: err.Error()})
}

func (o *Orchestrator) stopDevTask() {
	for _, starter := range proc.WellKnownStarters {
		o.deps.TaskManager.KillByLogName(starter, true, 15) // SIGTERM
	}
	o.deps.TaskManager.WaitForLogNamesIdle(proc.WellKnownStarters)
	o.stopExtraApps()
}

func (o *Orchestrator) gitSetup(cfg *config.Enriched) {
	if cfg.Git != nil && cfg.Git.Identity != nil &&
		cfg.Git.Identity.UserName != nil && cfg.Git.Identity.UserEmail != nil {
		if err := gitx.ConfigureGitIdentity(o.deps.RepoDir, o.deps.LogsDir, *cfg.Git.Identity.UserName, *cfg.Git.Identity.UserEmail, o.deps.CommitSigning); err != nil {
			o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: git identity setup failed: %s\r\n", err.Error()))
		}
	}
	if err := gitx.InstallSandboxHooks(o.deps.RepoDir); err != nil {
		o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: could not install sandbox git hooks: %s\r\n", err.Error()))
	}
	o.installGitCredentials(cfg)
	branch := cfg.Branch()
	if branch != "" && !config.IsSyntheticBranch(branch) {
		o.chunk(fmt.Sprintf("[orchestrator] checking out branch: %s\r\n", branch))
		if err := o.checkoutBranch(branch); err != nil {
			o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: branch checkout failed: %s\r\n", err.Error()))
		}
	}
	o.refreshBranchHead()
}

// installGitCredentials puts the configured per-host tokens where every git in
// the pod reads them, BEFORE install runs — which is the whole point: a private
// `git:` dependency is fetched by `flutter pub get` / `go mod download` / npm,
// each spawning its own git with nothing but the ambient config.
//
// Called from two places on purpose: here, so the files are in place before
// install runs, and from Handle, so a credential edited on a pod that is already
// serving applies without a boot. Idempotent (clear-then-write), so the overlap
// costs two file writes.
//
// Best-effort: a failure costs private dependencies, not the sandbox.
func (o *Orchestrator) installGitCredentials(cfg *config.Enriched) {
	// LogsDir IS the daemon's scratch dir (appRoot/tmp) — the same one the
	// submodule fetch parks its file in, and nowhere near the working tree or
	// the partly-synced $HOME. Home is passed only so the generated config can
	// INCLUDE the user's own `~/.gitconfig` rather than replace it.
	home, _ := os.UserHomeDir()
	installed, err := InstallGitCredentials(o.deps.LogsDir, home, cfg.CloneUrl(), cfg.SubmoduleCredentials())
	for _, host := range installed.InvalidHosts {
		o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: skipping git credential with invalid host %q\r\n", host))
	}
	if err != nil {
		o.chunk(fmt.Sprintf("\r\n[orchestrator] warning: git credentials setup failed: %s\r\n", err.Error()))
		return
	}
	if len(installed.Hosts) > 0 {
		o.chunk(fmt.Sprintf("[orchestrator] git credentials configured for: %s\r\n", strings.Join(installed.Hosts, ", ")))
		return
	}
	// Say it plainly. "Some credential is installed" and "the configured PAT is
	// installed" look identical from inside the pod, and telling them apart cost
	// five round trips once already.
	if installed.Fallback != "" {
		o.chunk(fmt.Sprintf(
			"[orchestrator] no git credentials configured — falling back to the clone token for %s; a private dependency in another repository will 404\r\n",
			installed.Fallback,
		))
	}
}

// checkoutBranch checks out branch, abandoning it (an error wrapping
// context.Canceled) when Shutdown runs or the configured branch changes.
func (o *Orchestrator) checkoutBranch(branch string) error {
	defer o.beginGitOp()()
	ctx, cancel := context.WithCancel(o.baseCtx())
	o.mu.Lock()
	o.checkoutBranchName, o.checkoutCancel = branch, cancel
	o.mu.Unlock()
	defer func() {
		o.mu.Lock()
		if o.checkoutBranchName == branch {
			o.checkoutBranchName, o.checkoutCancel = "", nil
		}
		o.mu.Unlock()
		cancel()
	}()
	// The branch may have moved on between the store read and here.
	if o.deps.Store != nil {
		if cfg := o.deps.Store.Read(); cfg != nil && cfg.Branch() != branch {
			cancel()
		}
	}
	return gitx.CheckoutBranch(gitx.CheckoutBranchParams{
		RepoDir: o.deps.RepoDir,
		Branch:  branch,
		// With RunNetwork set, RunStep runs only the local steps that write
		// the tree (checkout, stash), always inside writeTree. Not cancellable:
		// see Shutdown.
		RunStep: func(argv []string) int {
			return runRedactedStep(context.Background(), argv, o.rawChunk, nil)
		},
		Log: func(message string) { o.chunk(message) },
		RunNetwork: func(argv []string) (int, string) {
			return o.runCheckoutNetworkStep(ctx, argv)
		},
		WriteTree: o.writeTree,
		Ctx:       ctx,
	})
}

// runCheckoutNetworkStep streams one checkout step to the setup log like
// RunStep, and also returns the output so CheckoutBranch can tell a network
// failure (retried) from an auth or not-found error (terminal). ctx kills the
// step: it only talks to the remote.
func (o *Orchestrator) runCheckoutNetworkStep(ctx context.Context, argv []string) (int, string) {
	var mu sync.Mutex
	var out strings.Builder
	code := runStep(argv, CloneDeps{Ctx: ctx, OnChunk: func(data string) {
		mu.Lock()
		out.WriteString(data)
		mu.Unlock()
		o.rawChunk(data)
	}})
	mu.Lock()
	defer mu.Unlock()
	return code, out.String()
}

func (o *Orchestrator) fillApplicationDefaults() {
	diskCfg, _, err := config.ReadDiskConfig(o.deps.RepoDir)
	if err != nil {
		slog.Error("ignoring malformed .decocms/daemon.json", "error", err)
	}

	result := o.deps.Store.ApplyInternal(func(current *config.TenantConfig) *config.Patch {
		var cur *config.Application
		if current != nil {
			cur = current.Application
		}
		var diskApp *config.Application
		if diskCfg != nil {
			diskApp = diskCfg.Application
		}

		detected := Autodetect(o.deps.RepoDir)

		patchApp := &config.Application{}
		changed := false

		curPmName := ""
		if cur != nil && cur.PackageManager != nil && cur.PackageManager.Name != nil {
			curPmName = *cur.PackageManager.Name
		}
		if curPmName == "" {
			if diskApp != nil && diskApp.PackageManager != nil && diskApp.PackageManager.Name != nil {
				patchApp.PackageManager = diskApp.PackageManager
			} else {
				patchApp.PackageManager = &config.PackageManagerConfig{Name: config.Str(detected.PackageManager)}
			}
			changed = true
		}
		curRuntime := ""
		if cur != nil && cur.Runtime != nil {
			curRuntime = *cur.Runtime
		}
		if curRuntime == "" {
			if diskApp != nil && diskApp.Runtime != nil {
				patchApp.Runtime = diskApp.Runtime
			} else {
				patchApp.Runtime = config.Str(detected.Runtime)
			}
			changed = true
		}
		if (cur == nil || cur.Port == nil) && diskApp != nil && diskApp.Port != nil {
			patchApp.Port = diskApp.Port
			changed = true
		}
		if !changed {
			return nil
		}
		return &config.Patch{Application: patchApp}
	})
	// diskCfg comes from .decocms/daemon.json, committed inside the cloned
	// repo — any contributor to that repo controls it. Store.apply() does
	// reject an out-of-range port or an escaping packageManager.path, but
	// silently: without this, a rejected fill leaves the sandbox running on
	// Autodetect's guess with no trace of why the repo's own config was
	// ignored.
	if result.Reason == config.RejectInvalid {
		slog.Error("ignoring invalid .decocms/daemon.json application defaults", "reason", result.Detail)
	}
}

func (o *Orchestrator) markInstallSucceeded(cfg *config.Enriched) {
	o.deps.InstallState.Mark(Fingerprint(cfg, o.branchHead()), true)
	o.broadcastDiscoveredScripts(cfg)
	if o.deps.RepoDir != "" {
		installRoot := paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath())
		for _, excluded := range ExcludeForeignLockfiles(o.deps.RepoDir, installRoot) {
			o.chunk(fmt.Sprintf("[orchestrator] %s is not the repo's lockfile; added it to .git/info/exclude\r\n", excluded))
		}
	}
}

func (o *Orchestrator) broadcastDiscoveredScripts(cfg *config.Enriched) {
	cwd := paths.ResolvePmRoot(o.deps.RepoDir, cfg.PmPath())
	scripts := proc.DiscoverScripts(cwd, cfg.PmName())
	o.mu.Lock()
	o.latestScripts = scripts
	o.hasScripts = true
	o.mu.Unlock()
	o.deps.Broadcaster.Emit("scripts", map[string]any{"scripts": scripts})
}

func (o *Orchestrator) refreshBranchHead() {
	head := ""
	if paths.HasGitRepo(o.deps.RepoDir) {
		if out, ok := gitx.Try([]string{"rev-parse", "HEAD"}, gitx.RunOpts{Cwd: o.deps.RepoDir}); ok {
			head = out
		}
	}
	o.mu.Lock()
	o.currentBranchHead = head
	o.mu.Unlock()
}

func (o *Orchestrator) branchHead() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.currentBranchHead
}

func (o *Orchestrator) syncGitRemoteCredentials(cloneUrl string) {
	if !paths.HasGitRepo(o.deps.RepoDir) {
		return
	}
	if err := gitx.SyncOriginRemote(o.deps.RepoDir, cloneUrl); err != nil {
		o.chunk(fmt.Sprintf("\r\n[orchestrator] failed to sync origin credentials: %s\r\n", err.Error()))
		return
	}
	o.chunk("[orchestrator] synced origin credentials\r\n")
}

func transitionToStep(t config.Transition) (Step, bool) {
	switch t.Kind {
	case config.KindBootstrap, config.KindBranchChange:
		return StepClone, true
	case config.KindRuntimeChange, config.KindPmChange:
		return StepInstall, true
	case config.KindPortChange, config.KindEnvChange:
		// env-change restarts dev: BuildDevEnv reads the merged store at start,
		// so without this the new env never reaches the dev server.
		return StepStart, true
	}
	return "", false
}
