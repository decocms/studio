package dispatch

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/activity"
	"github.com/decocms/studio/sandbox-daemon/internal/auth"
)

const tombstoneTTL = 60 * time.Second

// Runs envelopes from older Studios, which send no `harnessId`.
const defaultHarnessID = "claude-code"

// maxDispatchBodyBytes stops an unbounded request body from parking the pod's
// memory. Current dispatch always sends the complete input inline.
const maxDispatchBodyBytes = 32 * 1024 * 1024

// Terminal code for a run this pod could not finish (shutdown / dropped
// connection) as opposed to one that was cancelled on purpose. Studio maps it
// to `SandboxUnreachableError` and continues the turn elsewhere — the literal
// is the contract, and its TypeScript half is
// `SANDBOX_GONE_TERMINAL_CODE` in packages/sandbox/dispatch/error-codes.ts.
const sandboxGoneCode = "sandbox_gone"

// Terminal code for a BODY that ended because its client asked to hand the run
// to another one (HandleDetach). The run itself keeps going. TypeScript half:
// `DETACHED_TERMINAL_CODE` in packages/sandbox/dispatch/error-codes.ts.
const detachedCode = "detached"

// How long a takeover waits for the run it displaced to actually exit before
// starting the new one. The displaced harness holds `claude` processes writing
// into the checkout the new run is about to read, so overlapping them is how
// two agents end up editing one worktree. Variable only so the test can
// shorten it.
var takeoverTimeout = 10 * time.Second

// How long a dispatch for a run that is already live waits for the incumbent
// connection to close before treating itself as a takeover.
//
// The daemon has no attach verb: reconnecting and starting a competing turn are
// the SAME wire call (`POST /dispatch`), so the only signal separating them is
// whether the previous connection is still open. That signal describes a
// socket, not a worker. When KEDA scales in the worker holding a run, DBOS
// recovers the workflow and re-dispatches within a second or two — routinely
// faster than the dying pod's TCP close is observed here. The daemon then saw a
// live client, called it a second writer, SIGKILLed a healthy harness and
// re-ran the turn.
//
// There is no second writer in that case, only a slow-closing one. Waiting
// briefly costs a re-dispatch nothing (it is about to stream anyway) and turns
// the common case back into a reattach. A genuine double-dispatch still
// supersedes — it just does so this much later.
var supersedeGrace = 5 * time.Second

// How long CancelAll waits for a killed run to actually finish exiting before
// giving up on it. Bounded: shutdown must not hang forever on a harness whose
// process refuses to die, but a run that reaps promptly (the common case — a
// SIGKILL to a process group is fast) is worth waiting for, since what comes
// right after CancelAll is the shutdown publish committing the same tree.
var cancelAllWait = 10 * time.Second

// How long a run whose client vanished keeps running, waiting to be reattached.
//
// A Studio replica is disposable — a rollout, a KEDA scale-in or a node
// consolidation replaces it routinely — and each of those aborts the HTTP
// request this run streams into. Killing the harness there threw away whole
// turns that were minutes deep, on a sandbox pod that was never unhealthy: the
// client moved, the work did not. So a lost client detaches instead, and the
// re-dispatch that DBOS recovery sends reattaches to the SAME harness.
//
// The window has to cover the slowest replacement. That is seconds when another
// replica can take the run, but after a release that changes
// DBOS_WORKFLOW_VERSION none may until the run is moved to the new version,
// which takes five to six minutes. Past it the run is genuinely abandoned and is
// cancelled, so nothing outlives its consumer indefinitely. Not longer than ten:
// Studio fails a turn silent for that long, and a sandbox nobody streams from is
// only sure to have that much of its idle TTL left. Variable only so the test
// can shorten it.
var detachGrace = 10 * time.Minute

// How long a run that FINISHED while detached is kept so the reattaching
// dispatch can still collect its frames and terminal. Without it a run that
// completed in the gap looks to the successor like a run that never existed,
// and the turn is re-executed from the top. The same window as `detachGrace`: a
// run may finish right after its client left. Variable only so the test can
// shorten it.
var finishedRetention = 10 * time.Minute

// Ceiling on frames buffered for a detached run. Tool results can be large and
// this memory sits in the pod, so overflow gives up and cancels rather than
// growing without bound — the run is then lost exactly as it would have been
// before reattach existed, which is the honest fallback.
const maxPendingBytes = 32 * 1024 * 1024

// How often a quiet dispatch writes a keepalive byte. A run's whole output only
// exists at its end, so a long tool call or a slow model puts zero bytes on the
// wire for minutes; Studio's fetch then dies on the transport's idle timeout and
// the run surfaces as a bare "operation timed out" with nothing in the log to
// attribute it.
//
// It is also how Studio tells a quiet run from a sandbox it cannot reach: the
// interval goes out in `keepaliveHeader`, and Studio calls the stream lost after
// a few missed keepalives, so a sandbox that lost its network fails its run in
// seconds. Variable only so the test can shorten it.
var dispatchHeartbeat = 2 * time.Second

// Response header naming `dispatchHeartbeat` in milliseconds. A daemon without
// it keepalives every 15s, and Studio keeps its long silence timeout for that.
// TypeScript half: `KEEPALIVE_HEADER` in apps/api's sandbox-dispatch-client.ts.
const keepaliveHeader = "X-Sandbox-Keepalive-Ms"

// How often a quiet run logs that it is still waiting.
const waitingLogEvery = 15 * time.Second

type Deps struct {
	DaemonToken func() string
	AppRoot     string
	// HarnessRunnerCmd is the argv the harness runs as, one process per run
	// (HARNESS_RUNNER_CMD env). Empty → every dispatch fails with
	// unknown_harness.
	HarnessRunnerCmd []string
	// RunEnv is the tenant environment handed to the harness for one run — the
	// model credential lives here. Read per dispatch, so a rotated credential
	// takes effect on the next run instead of the next pod. Optional; nil means
	// the harness sees only the daemon's own environment.
	//
	// ⚠️ SECURITY: the result holds a credential. Never log it.
	RunEnv func() map[string]string
	// BeforeRun prepares the workspace before the harness streams: org-fs links
	// repointed at this run's thread, the thread's saved agent session restored,
	// `.deco/tools/` refreshed.
	//
	// MAY BLOCK, and the caller does — a run that starts before the org's content
	// is in place produces a confident wrong answer rather than an error, so
	// waiting is the safer failure. It must bound its own wait (Studio's dispatch
	// has no separate readiness deadline to fall back on) and it must never fail
	// the run: at its ceiling it proceeds without. Optional. Returns ms per step.
	BeforeRun func(RunInfo) map[string]int64
	// AfterRun settles the workspace once the harness has exited, however it
	// exited (success, crash, cancel): whatever must outlive the pod — stray
	// skills, the agent's session transcript — gets moved to where it does. Same
	// contract as BeforeRun, and likewise bounded: it must not fail the run.
	// Optional.
	AfterRun func(RunInfo)
	// MemoryDir resolves a run's memory folder, sent relative to the org home
	// volume, to its absolute path on the mount, or "" when the run must go
	// without memory. Bounded like BeforeRun, and called after it. Optional; nil
	// turns memory off for every run that asks for a folder.
	MemoryDir func(directory string) string
	// OfflineCheck: a quiet run checks the sandbox's outbound network and
	// ends when it is gone (offline.go).
	OfflineCheck bool
}

// RunInfo is what the daemon needs from a dispatched run's input to prepare the
// workspace. Extracted once so every harness receives the same preparation.
type RunInfo struct {
	ThreadId string
	// Harness is the envelope's `harnessId`, defaulted to `claude-code`.
	Harness string
	// Mcp is the run's Virtual MCP endpoint; zero URL when the run carries none.
	McpURL       string
	McpHeaders   map[string]string
	McpExpiresAt int64
	// LiveMessages: the run takes messages while it works (live_messages.go).
	LiveMessages bool
}

// activeRun is one in-flight run. It owns the harness, not the HTTP handler
// that started it: `done` closes when the harness goroutine exits, which is
// what makes a takeover safe (a replacement must not exec until the displaced
// process group is gone) and what a reattaching dispatch waits on.
//
// `sink` is the response body currently carrying the run's frames, or nil when
// no client is attached. While detached the frames queue in `pending` and are
// replayed to whoever attaches next.
type activeRun struct {
	ctx     context.Context
	cancel  context.CancelFunc
	done    chan struct{}
	harness string
	// threadId is the chat this run is a turn of (leftBehindLocked).
	threadId string
	// sessionKey, when set, runs the turn on the thread's kept runner (session.go).
	sessionKey string
	// live carries messages into the running turn (live_messages.go); nil when
	// the run was dispatched without them.
	live *liveMessages

	mu       sync.Mutex
	sink     *bodyWriter
	detached bool
	pending  [][]byte
	pendingN int
	finished bool
	reaper   *time.Timer
}

// emit delivers one frame to the attached client, or queues it when none is.
// Returns false only when the run must stop: the buffer is full and there is
// nobody to drain it.
func (a *activeRun) emit(frame []byte) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sink != nil {
		if a.sink.write(frame) {
			return true
		}
		// The write failed, so this client is gone. Detaching rather than
		// ending the run is the whole point: its replacement is on the way.
		a.detachLocked()
	}
	if a.pendingN+len(frame) > maxPendingBytes {
		slog.Error("dispatch buffer full for detached run; cancelling",
			"harness", a.harness, "pending_bytes", a.pendingN)
		return false
	}
	a.pending = append(a.pending, frame)
	a.pendingN += len(frame)
	return true
}

// keepaliveTo writes the idle byte only when a client is attached. A keepalive
// exists to hold a connection open, so buffering one for a client that is not
// there would spend the pending budget on padding.
func (a *activeRun) keepaliveTo() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sink == nil {
		return true
	}
	if !a.sink.write([]byte("\n")) {
		a.detachLocked()
	}
	return true
}

// attach makes `body` this run's client: everything buffered is replayed first,
// in order, then live frames follow. Returns false when the run is already over
// and the replay was all there is — the caller then just returns.
func (a *activeRun) attach(body *bodyWriter) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, frame := range a.pending {
		if !body.write(frame) {
			return false
		}
	}
	a.pending, a.pendingN = nil, 0
	if a.finished {
		return false
	}
	a.sink = body
	a.detached = false
	if a.reaper != nil {
		a.reaper.Stop()
		a.reaper = nil
	}
	return true
}

// detach releases `body` if it is still the attached sink. Called by the
// handler before it returns, because net/http forbids writing to a
// ResponseWriter once that happens — after this the harness buffers instead.
func (a *activeRun) detach(body *bodyWriter) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sink == body {
		a.detachLocked()
	}
}

// handOff ends the attached client's body with a `detached` terminal and keeps
// the run going. Unlike a dropped connection it loses nothing: under `a.mu`,
// every frame is either before the terminal, where the leaving client reads it,
// or in `pending`, where the next one does. False when no client is attached.
func (a *activeRun) handOff() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sink == nil {
		return false
	}
	sink := a.sink
	sink.write(terminalFrame(detachedCode, "the client handed this run off"))
	a.detachLocked()
	close(sink.released)
	return true
}

func (a *activeRun) detachLocked() {
	a.sink = nil
	a.detached = true
	if a.reaper == nil {
		// Nobody came back for it: this is where an abandoned run is finally
		// stopped, so a detached harness cannot outlive its consumer forever.
		a.reaper = time.AfterFunc(detachGrace, func() {
			slog.Info("dispatch detach grace expired; cancelling run",
				"harness", a.harness, "grace_s", int(detachGrace.Seconds()))
			a.cancel()
		})
	}
}

// isDetached reports whether this run HAD a client and lost it — the only
// state a new dispatch may reattach to. A run that has not been attached yet is
// not detached: a second dispatch arriving then is a genuine double-dispatch and
// must take it over, not adopt it.
func (a *activeRun) isDetached() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.detached
}

// markFinished freezes the run: no more frames, and any client attaching later
// gets the replay and nothing else.
func (a *activeRun) markFinished() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.finished = true
	a.sink = nil
	a.detached = false
	if a.reaper != nil {
		a.reaper.Stop()
		a.reaper = nil
	}
}

func (a *activeRun) hasPending() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.pending) > 0
}

type Registry struct {
	mu         sync.Mutex
	activeRuns map[string]*activeRun
	// finishedRuns holds runs that completed with nobody attached, so the
	// dispatch that arrives just after can still collect the result instead of
	// re-running the turn. Cleared once collected or by a timer, never by size.
	finishedRuns map[string]*activeRun
	tombstones   map[string]time.Time
	sessions     sessionPool
}

func NewRegistry() *Registry {
	return &Registry{
		activeRuns:   map[string]*activeRun{},
		finishedRuns: map[string]*activeRun{},
		tombstones:   map[string]time.Time{},
	}
}

func (reg *Registry) tombstoned(runId string) bool {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return reg.tombstonedLocked(runId)
}

// tombstonedLocked is `tombstoned` for a caller that already holds `reg.mu`.
func (reg *Registry) tombstonedLocked(runId string) bool {
	expiry, ok := reg.tombstones[runId]
	if !ok {
		return false
	}
	if time.Now().Before(expiry) {
		return true
	}
	delete(reg.tombstones, runId)
	return false
}

// claimOrAttach resolves what a dispatch for `runId` should do.
//
//   - no run under way          → a fresh run (`fresh` true); caller starts the harness
//   - a run whose client is gone → REATTACH to it; the harness keeps running and
//     the buffered frames replay to the new connection
//   - a run finished while detached → reattach to the corpse, which replays its
//     frames and terminal and ends; once (forgetCollected)
//   - a run with a live client   → takeover, as before
//   - an earlier turn of the same thread, left without a client → takeover too
//     (leftBehindLocked)
//
// The takeover case is the one that must stay: two live dispatches for one
// runId means a real double-dispatch, and letting both harnesses write the same
// checkout is how two agents end up editing one worktree. Studio re-dispatching
// after its own replica died is NOT that case — there is no second writer, only
// a second reader — which is exactly what reattach distinguishes.
//
// A nil entry means the run was cancelled (tombstoned) while we waited: the
// caller answers 410, exactly as the handler's pre-wait check would have.
//
// The returned wait function MUST be called before starting a harness: it blocks
// until a displaced run's handler has returned (bounded by `takeoverTimeout`).
func (reg *Registry) claimOrAttach(
	runId string,
	newCancel func() (*activeRun, context.CancelFunc),
) (entry *activeRun, fresh bool, awaitTakeover func()) {
	reg.mu.Lock()
	if done, ok := reg.finishedRuns[runId]; ok {
		reg.mu.Unlock()
		return done, false, func() {}
	}
	prev := reg.activeRuns[runId]
	if prev != nil {
		// Live-looking incumbent: give its connection a moment to finish dying
		// before concluding this is a competing writer. See `supersedeGrace`.
		// (Already-detached runs fall through this immediately.)
		reg.mu.Unlock()
		waitStart := time.Now()
		waitForDetach(prev, supersedeGrace)
		reg.mu.Lock()
		// The wait is lock-free, so the decision is made from the registry as
		// it is NOW, never from the pointer we waited on — `prev` may even have
		// been replaced by an entirely different dispatch:
		//   - tombstoned       → cancelled while we waited; not ours to start
		//   - in finishedRuns  → it ended detached; collect its frames
		//   - gone from the map → it ended with its client still reading, so
		//     the terminal was already delivered; this dispatch is a new turn
		//   - still there      → detached ? reattach : genuine second writer
		//
		// The tombstone re-read is what the grace makes necessary: DELETE is
		// exactly the thing that ends the wait early (cancelling closes
		// `prev.done`), so a stop pressed during the grace would otherwise be
		// answered by STARTING the run it just cancelled. The pre-wait check in
		// the handler covers only the instant before this.
		if reg.tombstonedLocked(runId) {
			reg.mu.Unlock()
			return nil, false, func() {}
		}
		if done, ok := reg.finishedRuns[runId]; ok {
			reg.mu.Unlock()
			return done, false, func() {}
		}
		prev = reg.activeRuns[runId]
		if prev != nil && prev.isDetached() {
			reg.mu.Unlock()
			slog.Info("dispatch reattach", "harness", prev.harness, "run_id", runId)
			return prev, false, func() {}
		}
		if prev != nil {
			slog.Info("dispatch incumbent still attached; taking over",
				"harness", prev.harness, "run_id", runId,
				"waited_ms", time.Since(waitStart).Milliseconds())
		}
	}
	created, cancel := newCancel()
	created.cancel = cancel
	if prev == nil {
		prev = reg.leftBehindLocked(created.threadId)
	}
	reg.activeRuns[runId] = created
	reg.mu.Unlock()

	if prev == nil {
		return created, true, func() {}
	}
	prev.cancel()
	return created, true, func() {
		select {
		case <-prev.done:
			slog.Info("dispatch takeover", "run_id", runId)
		case <-time.After(takeoverTimeout):
			// Starting anyway is the lesser evil: the alternative is refusing a
			// run whose thread is otherwise stuck forever. Loud, because it
			// means two harnesses may briefly share the checkout.
			slog.Error("dispatch takeover timed out; previous run may still be writing",
				"run_id", runId, "waited_s", int(takeoverTimeout.Seconds()))
		}
	}
}

// leftBehindLocked returns a run of `threadId` that has no client, or nil. A
// thread runs one turn at a time, so a dispatch for another one means that run
// was stopped while no replica was streaming it: the DELETE comes from the
// replica that streams, and was never sent. Left alone it would share the
// checkout with the new turn until `detachGrace`. The caller holds `reg.mu`.
func (reg *Registry) leftBehindLocked(threadId string) *activeRun {
	for _, run := range reg.activeRuns {
		if threadId != "" && run.threadId == threadId && run.isDetached() {
			return run
		}
	}
	return nil
}

// forgetCollected drops a finished run once a client has all of its frames. The
// next dispatch of the same run id is then a new attempt, which is how Studio
// continues a turn whose run ended in `sandbox_gone`; adopting the emptied run
// would stream zero frames and no terminal. A replay cut short keeps its frames.
//
// Not decided in claimOrAttach: a replay holds the run's lock while it writes to
// its client, and waiting for it under `reg.mu` would stall every other run.
func (reg *Registry) forgetCollected(runId string, entry *activeRun) {
	if entry.hasPending() {
		return
	}
	reg.mu.Lock()
	defer reg.mu.Unlock()
	if reg.finishedRuns[runId] == entry {
		delete(reg.finishedRuns, runId)
	}
}

// waitForDetach blocks until `entry` loses its client or finishes, up to
// `limit`. It reports nothing: the caller re-reads the registry under the lock
// afterwards, because by then `entry` may have been released, replaced, or
// moved to finishedRuns — and only the map says which.
//
// Polled rather than signalled on purpose: detaching happens under the run's
// own mutex from two places (a failed frame write, the handler returning), and
// a condition variable there would put the notify inside the write path of
// every frame. The wait is seconds long and happens once per re-dispatch.
func waitForDetach(entry *activeRun, limit time.Duration) {
	deadline := time.Now().Add(limit)
	for {
		if entry.isDetached() {
			return
		}
		select {
		case <-entry.done:
			return
		case <-time.After(50 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			return
		}
	}
}

// HasActiveRuns reports whether any harness run is in flight. Read by the
// daemon's autosave loop: checkpoints exist to bound a run's loss window, and an
// idle sandbox already syncs its tree on shutdown.
func (reg *Registry) HasActiveRuns() bool {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return len(reg.activeRuns) > 0
}

// CancelAll kills every in-flight run and waits (bounded by cancelAllWait) for
// each to actually exit. Used on daemon shutdown: a running harness holds CLIs
// writing into the tree the shutdown publish is about to commit — cancelling
// the context only asks the process group to die, it does not confirm it has,
// so returning before `done` closes would let the publish race a CLI that is
// still mid-write to the same files.
func (reg *Registry) CancelAll() {
	reg.mu.Lock()
	entries := make([]*activeRun, 0, len(reg.activeRuns))
	for _, entry := range reg.activeRuns {
		entries = append(entries, entry)
	}
	reg.mu.Unlock()
	for _, entry := range entries {
		entry.cancel()
	}
	deadline := time.Now().Add(cancelAllWait)
	for _, entry := range entries {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return
		}
		select {
		case <-entry.done:
		case <-time.After(remaining):
			return
		}
	}
}

// displaced reports whether `entry` has lost the claim on `runId` to a newer
// dispatch. The same ownership test `release` makes, exposed because a cancelled
// run has to know WHICH cancel it got: its own client leaving, or a successor
// taking the run over. Only the former is the run's outcome.
func (reg *Registry) displaced(runId string, entry *activeRun) bool {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return reg.activeRuns[runId] != entry
}

// release retires this run's claim. Only clears the map when the entry is still
// the current one — a run that was taken over must not delete its successor's
// claim on the way out.
//
// A run that finished with nobody attached keeps its frames for
// `finishedRetention`: the dispatch racing in behind a replica restart then
// collects the real result, instead of finding nothing and re-running a turn
// that had already completed.
func (reg *Registry) release(runId string, entry *activeRun) {
	// All of it under `reg.mu`, including `close(done)`. A dispatch deciding
	// what to do about this run holds that same lock, so it cannot observe the
	// half-retired state in between — a run marked finished but still listed in
	// `activeRuns` reads as "attached", and taking it over there would discard a
	// terminal that had already been produced.
	reg.mu.Lock()
	defer reg.mu.Unlock()
	entry.markFinished()
	retain := entry.hasPending()
	if reg.activeRuns[runId] == entry {
		delete(reg.activeRuns, runId)
		if retain {
			reg.finishedRuns[runId] = entry
			time.AfterFunc(finishedRetention, func() {
				reg.mu.Lock()
				if reg.finishedRuns[runId] == entry {
					delete(reg.finishedRuns, runId)
				}
				reg.mu.Unlock()
			})
		}
	}
	close(entry.done)
}

func jsonError(w http.ResponseWriter, status int, body map[string]string) {
	data, _ := json.Marshal(body)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(status)
	w.Write(data)
}

// bodyWriter serializes writes to one response body and swallows them once it
// has failed. Concurrent because the keepalive ticks while the harness runs.
type bodyWriter struct {
	mu      sync.Mutex
	w       http.ResponseWriter
	flusher http.Flusher
	failed  bool
	// released closes when the run no longer needs this body (handOff).
	released chan struct{}
}

func newBodyWriter(w http.ResponseWriter) *bodyWriter {
	flusher, _ := w.(http.Flusher)
	return &bodyWriter{w: w, flusher: flusher, released: make(chan struct{})}
}

func (b *bodyWriter) write(data []byte) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.failed {
		return false
	}
	if _, err := b.w.Write(data); err != nil {
		b.failed = true
		return false
	}
	if b.flusher != nil {
		b.flusher.Flush()
	}
	return true
}

func RebaseWorkspaceCwd(cwd, appRoot string) *string {
	if cwd != "/repo" {
		return nil
	}
	root, err := filepath.Abs(appRoot)
	if err != nil {
		return nil
	}
	rebased := filepath.Join(root, "repo")
	if rebased != root && !strings.HasPrefix(rebased, root+string(filepath.Separator)) {
		return nil
	}
	return &rebased
}

func rebaseInput(input json.RawMessage, appRoot string) json.RawMessage {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(input, &obj); err != nil {
		return input
	}
	wsRaw, ok := obj["workspace"]
	if !ok {
		return input
	}
	var ws map[string]json.RawMessage
	if err := json.Unmarshal(wsRaw, &ws); err != nil {
		return input
	}
	var cwd *string
	if raw, ok := ws["cwd"]; ok {
		json.Unmarshal(raw, &cwd)
	}
	if cwd == nil {
		return input
	}
	rebased := RebaseWorkspaceCwd(*cwd, appRoot)
	if rebased == nil {
		ws["cwd"] = json.RawMessage("null")
	} else {
		enc, _ := json.Marshal(*rebased)
		ws["cwd"] = enc
	}
	newWs, _ := json.Marshal(ws)
	obj["workspace"] = newWs
	out, _ := json.Marshal(obj)
	return out
}

// resolveMemory rewrites the input's `memory` to what this pod can honor: the
// folder's absolute path on the org mount, or off. An input without the field
// is left alone, so the harness keeps its default. Anything it cannot read as
// a folder to resolve becomes off, never the pod's own disk.
func resolveMemory(input json.RawMessage, resolve func(directory string) string) json.RawMessage {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(input, &obj); err != nil {
		return input
	}
	raw, ok := obj["memory"]
	if !ok {
		return input
	}
	var memory struct {
		Enabled   bool   `json:"enabled"`
		Directory string `json:"directory"`
	}
	resolved := json.RawMessage(`{"enabled":false}`)
	if json.Unmarshal(raw, &memory) == nil && memory.Enabled && resolve != nil {
		if dir := resolve(memory.Directory); dir != "" {
			if enc, err := json.Marshal(map[string]any{"enabled": true, "directory": dir}); err == nil {
				resolved = enc
			}
		}
	}
	obj["memory"] = resolved
	out, err := json.Marshal(obj)
	if err != nil {
		return input
	}
	return out
}

func (reg *Registry) HandleDispatch(w http.ResponseWriter, r *http.Request, deps Deps) {
	if !auth.TokenOK(r, deps.DaemonToken()) {
		jsonError(w, 401, map[string]string{"error": "unauthorized"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxDispatchBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			jsonError(w, 413, map[string]string{"error": "body_too_large"})
			return
		}
		jsonError(w, 400, map[string]string{"error": "bad_json"})
		return
	}
	var frame map[string]json.RawMessage
	if err := json.Unmarshal(body, &frame); err != nil || frame == nil {
		jsonError(w, 400, map[string]string{"error": "bad_json"})
		return
	}
	var runId string
	if raw, ok := frame["runId"]; !ok || json.Unmarshal(raw, &runId) != nil {
		jsonError(w, 400, map[string]string{"error": "missing_run_id"})
		return
	}

	harnessId := defaultHarnessID
	if raw, ok := frame["harnessId"]; ok && json.Unmarshal(raw, &harnessId) != nil {
		jsonError(w, 400, map[string]string{"error": "bad_harness_id"})
		return
	}

	var sessionKey string
	if raw, ok := frame["sessionKey"]; ok && json.Unmarshal(raw, &sessionKey) != nil {
		jsonError(w, 400, map[string]string{"error": "bad_session_key"})
		return
	}

	input := frame["input"]
	if input == nil {
		input = json.RawMessage("null")
	}

	if reason := ValidateHarnessInput(input); reason != "" {
		jsonError(w, 400, map[string]string{"error": "bad_input", "detail": reason})
		return
	}

	if reg.tombstoned(runId) {
		jsonError(w, 410, map[string]string{"error": "tombstoned"})
		return
	}

	entry, fresh, awaitTakeover := reg.claimOrAttach(runId, func() (*activeRun, context.CancelFunc) {
		// context.Background(), NOT r.Context(): binding the harness to the
		// request meant a Studio replica going away — a rollout, a scale-in —
		// SIGKILLed the `claude` process group on a healthy sandbox pod, and
		// the turn was re-run from the top. The run is cancelled by a real
		// decision now: a takeover, a DELETE, daemon shutdown, or nobody
		// reattaching within `detachGrace`.
		ctx, cancel := context.WithCancel(context.Background())
		info := runInfoOf(input)
		run := &activeRun{ctx: ctx, done: make(chan struct{}), harness: harnessId,
			threadId: info.ThreadId, sessionKey: sessionKey}
		if info.LiveMessages {
			run.live = newLiveMessages()
		}
		return run, cancel
	})
	if entry == nil {
		// Cancelled during the supersede grace — same answer as the pre-wait
		// tombstone check above, just decided later.
		jsonError(w, 410, map[string]string{"error": "tombstoned"})
		return
	}
	slog.Info("dispatch received", "harness", harnessId, "run_id", runId,
		"fresh", fresh)

	writeResultHeaders(w)
	sink := newBodyWriter(w)
	// Replay first: a reattaching client needs the frames produced while it was
	// away before it can follow the live ones. False means the replay was the
	// whole run — it had already finished — so there is nothing to wait for.
	if !entry.attach(sink) {
		reg.forgetCollected(runId, entry)
		return
	}
	if fresh {
		// A takeover can wait for the displaced harness to exit, past
		// several keepalives, and the headers are already out.
		stopKeepalive := startKeepalive(entry.ctx, entry, runId)
		awaitTakeover()
		stopKeepalive()
		go reg.runHarness(entry.ctx, deps, runId, entry, rebaseInput(input, deps.AppRoot))
	}

	select {
	case <-entry.done:
	case <-sink.released:
		slog.Info("dispatch handed off; run continues detached",
			"harness", harnessId, "run_id", runId)
	case <-r.Context().Done():
		// This client left; the run has NOT. Detach before returning — net/http
		// forbids touching the ResponseWriter afterwards — and the harness
		// buffers from here until someone reattaches.
		entry.detach(sink)
		slog.Info("dispatch client gone; run continues detached",
			"harness", harnessId, "run_id", runId)
	}
}

// runHarness runs the harness for one run and streams its frames as this
// request's response body — newline-delimited HarnessRunResult JSON, flushed per
// frame so Studio persists the turn as it happens. Always answers 200: a crash
// is a final frame with `error`, because the partial work still has to reach the
// projector. Clears the run registry in defer.
//
// Every run ends with a `done:true` frame, whatever ended it. Studio needs that
// to tell "the run finished" from "the connection broke": the second case means
// the pod is gone mid-turn and the turn has to be continued somewhere else,
// while the first is a terminal it must report as-is.
func (reg *Registry) runHarness(
	ctx context.Context,
	deps Deps,
	runId string,
	entry *activeRun,
	input json.RawMessage,
) {
	info := runInfoOf(input)
	info.Harness = entry.harness
	// A clean run settles AFTER release closes the body: Studio ends the turn and
	// can dequeue the next one while the transcript copies (seconds over org-fs).
	clean := false
	if deps.AfterRun != nil {
		defer func() {
			if clean {
				deps.AfterRun(info)
			}
		}()
	}
	defer reg.release(runId, entry)

	// The keepalive starts FIRST — before `BeforeRun`, not after it.
	//
	// Studio calls the pod gone after a few keepalives without a byte, and
	// `BeforeRun` legitimately waits on org-fs for up to its own
	// ~90s budget plus a session copy. Preparing the workspace before writing
	// anything spent that budget as silence on the wire, so a sandbox whose home
	// volume was late lost its first turn to a "the pod died" verdict and had
	// the turn continued elsewhere — on a pod that was fine. The keepalive is
	// what makes waiting for the org's content safe to do at all.
	//
	// The response headers are already written by the handler that started (or
	// reattached to) this run: the body outlives any one of them.
	startedAt := time.Now()
	stopKeepalive := startKeepalive(ctx, entry, runId)
	defer stopKeepalive()

	// Per-run workspace state, before the harness can touch the workspace.
	var prepMs map[string]int64
	if deps.BeforeRun != nil {
		prepMs = deps.BeforeRun(info)
	}
	// After BeforeRun: the folder lives on the home mount it waits for.
	memoryStarted := time.Now()
	input = resolveMemory(input, deps.MemoryDir)
	if prepMs != nil {
		prepMs["memory"] = time.Since(memoryStarted).Milliseconds()
	}
	// Deferred, not placed after RunHarness: every terminal path below returns
	// early (crash, cancel, unavailable runner), and the run that crashed
	// halfway is exactly the one whose stray output must still be rescued.
	//
	// Registered AFTER the keepalive's defer, so it runs BEFORE it: `AfterRun`
	// copies a skill tree and a session transcript over org-fs, and Studio is
	// still reading this body until EOF with the same silence timeout that
	// governs the run itself. Settling the workspace in a keepalive-less window
	// is how a turn that already sent its terminal frame gets declared dead and
	// continued on a replacement pod.
	//
	// Only for runs that did not end clean: those may be continued on another
	// pod, which restores the transcript this save writes.
	if deps.AfterRun != nil {
		defer func() {
			if !clean {
				deps.AfterRun(info)
			}
		}()
	}

	if len(deps.HarnessRunnerCmd) == 0 {
		entry.emit(terminalFrame("unknown_harness",
			"no harness runner configured (HARNESS_RUNNER_CMD unset)"))
		return
	}

	runEnv := map[string]string{}
	if deps.RunEnv != nil {
		maps.Copy(runEnv, deps.RunEnv())
	}
	// The runner reports these with its own timings, so Studio's log shows them.
	// Not in a kept runner's env: they change every turn, and its env is its key.
	var prepJSON string
	if b, err := json.Marshal(prepMs); err == nil && prepMs != nil {
		prepJSON = string(b)
	}

	// One line per frame: without it a streaming run and a buffering one look
	// identical in the pod log (both are silence until "dispatch done"), which is
	// exactly the question you ask this log to answer.
	seq := 0
	var lastFrame atomic.Int64
	lastFrame.Store(time.Now().UnixNano())
	offline := &offlineState{}
	if deps.OfflineCheck {
		stopWatch := watchOffline(ctx, entry, runId, modelHost(runEnv),
			func() time.Time { return time.Unix(0, lastFrame.Load()) }, offline)
		defer stopWatch()
	}
	emitFrame := func(frame []byte) bool {
		seq++
		lastFrame.Store(time.Now().UnixNano())
		// A streaming run is working, so it counts as activity: the idle
		// reaper polls `/idle`, and without this a run that streams for
		// longer than the idle TTL reports as untouched since the dispatch
		// request arrived and gets its pod evicted mid-turn.
		activity.Bump()
		slog.Info("dispatch frame", "harness", entry.harness, "run_id", runId,
			"seq", seq, "bytes", len(frame),
			"elapsed_s", int(time.Since(startedAt).Seconds()))
		return entry.emit(append(frame, '\n'))
	}
	var frames int
	var err error
	if entry.sessionKey != "" {
		frames, err = reg.sessions.runSession(ctx, deps.HarnessRunnerCmd, entry.harness, input,
			runEnv, prepJSON, info, entry.sessionKey, emitFrame, entry.live)
	} else {
		if prepJSON != "" {
			runEnv["HARNESS_BEFORE_RUN_MS"] = prepJSON
		}
		frames, err = RunHarness(ctx, deps.HarnessRunnerCmd, entry.harness, input, runEnv, emitFrame, entry.live)
	}
	elapsed := int(time.Since(startedAt).Seconds())

	if ctx.Err() != nil {
		// A displaced run reports `superseded`, not `cancelled`: it no longer
		// owns this runId, so its cancellation is not the RUN's outcome — the
		// successor's will be. Studio reads `cancelled` as the verdict for the
		// whole turn, which is how the prod failure of 2026-08-07 happened:
		// KEDA scaled in the worker holding a run, DBOS recovered the workflow
		// onto another pod, its re-dispatch took over here, and the displaced
		// handler's `cancelled` frame settled the thread as
		// `Error: cancelled: run cancelled` while the new attempt was still
		// streaming.
		//
		// It must still be a TERMINAL (not a truncated body): an unterminated
		// body is Studio's signal to continue the turn on a replacement, and a
		// displaced attempt continuing would re-dispatch this same runId and
		// take over the successor — the two attempts would trade the run back
		// and forth. `superseded` says "stop, someone else has this."
		if reg.displaced(runId, entry) {
			slog.Info("dispatch superseded by takeover",
				"harness", entry.harness, "run_id", runId, "elapsed_s", elapsed)
			entry.emit(terminalFrame("superseded",
				"a newer dispatch took over this run"))
			return
		}
		// A DELETE stopped this run and nothing replaced it — the tombstone is
		// that request's own marker, so it is the only proof the cancel was
		// ASKED FOR. Studio spends no retry on it, which is right: a human said
		// stop.
		if reg.tombstoned(runId) {
			slog.Info("dispatch cancelled", "harness", entry.harness, "run_id", runId, "elapsed_s", elapsed)
			entry.emit(terminalFrame("cancelled", "run cancelled"))
			return
		}
		// The daemon's own check ended it (offline.go): say why, so Studio
		// continues the turn on a new sandbox instead of restarting this one.
		if reason := offline.get(); reason != "" {
			entry.emit(terminalFrame(offlineCode, reason))
			return
		}
		// Nobody asked. The ctx died because this daemon is going away
		// (SIGTERM → `CancelAll`, i.e. the pod was evicted or scaled in) or
		// because no client reattached within `detachGrace`, or before the
		// thread's next turn. A dropped connection no longer reaches here at
		// all — that is the reattach path.
		// Reporting `cancelled` here is how a pod eviction settled a live thread
		// as `Error: cancelled: run cancelled` — a verdict Studio never retries,
		// on a turn that was mid-edit. `sandbox_gone` says the pod could not
		// finish, not that the run should not: the checkout is intact, the
		// shutdown publish pushes it to the branch, and a replacement pod can
		// pick the turn up.
		slog.Info("dispatch sandbox gone", "harness", entry.harness, "run_id", runId, "elapsed_s", elapsed)
		entry.emit(terminalFrame(sandboxGoneCode,
			"the sandbox stopped mid-run (pod shutting down or connection dropped)"))
		return
	}
	if err != nil {
		slog.Error("harness crashed", "harness", entry.harness, "run_id", runId,
			"elapsed_s", elapsed, "err", err)
		entry.emit(terminalFrame("harness_crashed", err.Error()))
		return
	}
	slog.Info("dispatch done", "harness", entry.harness, "run_id", runId,
		"elapsed_s", elapsed, "frames", frames)
	clean = true
	entry.emit(terminalFrame("", ""))
}

// startKeepalive writes an insignificant byte into the JSON body while the
// harness is quiet, plus a log line naming how long it has produced nothing.
// A newline before the object is whitespace to every JSON parser, so the client
// needs no framing to skip it.
//
// The returned stop JOINS the goroutine. It has to: net/http forbids writing to
// a ResponseWriter after the handler returns, and an async stop leaves a tick
// racing the handler's last write.
func startKeepalive(
	ctx context.Context,
	entry *activeRun,
	runId string,
) func() {
	ctx, cancel := context.WithCancel(ctx)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(dispatchHeartbeat)
		defer ticker.Stop()
		startedAt := time.Now()
		loggedAt := startedAt
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if !entry.keepaliveTo() {
					return
				}
				// A quiet run is still a live run — see the frame callback's
				// note on the idle reaper.
				activity.Bump()
				if time.Since(loggedAt) >= waitingLogEvery {
					loggedAt = time.Now()
					slog.Info("dispatch waiting", "harness", entry.harness, "run_id", runId,
						"elapsed_s", int(time.Since(startedAt).Seconds()))
				}
			}
		}
	}()
	return func() {
		cancel()
		<-stopped
	}
}

func writeResultHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set(keepaliveHeader, strconv.FormatInt(dispatchHeartbeat.Milliseconds(), 10))
	w.WriteHeader(200)
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
}

// terminalFrame closes a run: a HarnessRunResult carrying no chunks of its own,
// flagged `done` so the reader knows the run is over rather than the connection.
// An empty `code` is a clean finish; otherwise the frame also carries the reason
// the run ended (it may have forwarded frames before dying — those already
// reached the consumer, and the error accompanies them rather than replacing
// them).
func terminalFrame(code, message string) []byte {
	frame := map[string]any{"chunks": []any{}, "done": true}
	if code != "" {
		frame["error"] = map[string]string{"code": code, "message": message}
	}
	body, _ := json.Marshal(frame)
	return append(body, '\n')
}

var runsPathRe = regexp.MustCompile(`/runs/([^/]+)$`)

func (reg *Registry) HandleCancel(w http.ResponseWriter, r *http.Request, tokenFn func() string) {
	m := runsPathRe.FindStringSubmatch(r.URL.Path)
	if m == nil {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.WriteHeader(404)
		return
	}
	runId := m[1]
	if !auth.TokenOK(r, tokenFn()) {
		jsonError(w, 401, map[string]string{"error": "unauthorized"})
		return
	}
	reg.mu.Lock()
	if entry, ok := reg.activeRuns[runId]; ok {
		entry.cancel()
	}
	reg.tombstones[runId] = time.Now().Add(tombstoneTTL)
	reg.mu.Unlock()
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(204)
}

// HandleDetach lets a client that is going away leave a run without losing or
// stopping it (POST /_sandbox/runs/{runId}/detach): its dispatch body ends with
// a `detached` terminal, and the next dispatch of the same runId reattaches.
func (reg *Registry) HandleDetach(w http.ResponseWriter, r *http.Request, tokenFn func() string) {
	if !auth.TokenOK(r, tokenFn()) {
		jsonError(w, 401, map[string]string{"error": "unauthorized"})
		return
	}
	reg.mu.Lock()
	entry := reg.activeRuns[r.PathValue("runId")]
	reg.mu.Unlock()
	if entry == nil || !entry.handOff() {
		jsonError(w, 409, map[string]string{"error": "not_attached"})
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(204)
}

// ParseRunnerCmd resolves HARNESS_RUNNER_CMD: a JSON array or a
// whitespace-split string.
func ParseRunnerCmd(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var parsed []string
	if err := json.Unmarshal([]byte(raw), &parsed); err == nil && len(parsed) > 0 {
		return parsed
	}
	return strings.Fields(raw)
}
