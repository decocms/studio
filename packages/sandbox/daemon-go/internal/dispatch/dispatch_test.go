package dispatch

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/activity"
)

// A run that produces nothing must still put bytes on the wire — that silence is
// what kills Studio's fetch mid-run. Whitespace, so the result stays parseable
// JSON without the client needing any framing to skip it.
func TestKeepaliveWritesWhitespaceWhileQuiet(t *testing.T) {
	rec := httptest.NewRecorder()
	body := newBodyWriter(rec)

	restore := dispatchHeartbeat
	dispatchHeartbeat = 5 * time.Millisecond
	defer func() { dispatchHeartbeat = restore }()

	ka := &activeRun{done: make(chan struct{})}
	ka.attach(body)
	stop := startKeepalive(context.Background(), ka, "run-1")
	time.Sleep(60 * time.Millisecond)
	stop()
	body.write(terminalFrame("harness_crashed", "boom"))

	// Whatever the keepalive wrote, the whole body still has to parse as one
	// result — that is the entire contract with the client.
	var result struct {
		Chunks []json.RawMessage `json:"chunks"`
		Error  *struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatalf("keepalive broke the JSON body: %v (%q)", err, rec.Body.String())
	}
	if result.Error == nil || result.Error.Code != "harness_crashed" {
		t.Fatalf("error lost: %q", rec.Body.String())
	}
	if !strings.HasPrefix(rec.Body.String(), "\n") {
		t.Fatalf("expected keepalive bytes before the result, got %q", rec.Body.String())
	}
}

// Studio derives its silence timeout from this header; without it, it waits
// as long as it does for a daemon that keepalives every 15s.
func TestResultHeadersAdvertiseTheKeepalive(t *testing.T) {
	rec := httptest.NewRecorder()
	writeResultHeaders(rec)
	if got := rec.Header().Get("X-Sandbox-Keepalive-Ms"); got != "2000" {
		t.Fatalf("keepalive header = %q, want 2000", got)
	}
}

// Once the consumer is gone, further writes must be swallowed — never a panic.
func TestBodyWriterSwallowsWritesAfterAFailure(t *testing.T) {
	body := newBodyWriter(&failingWriter{})
	if body.write([]byte("x")) {
		t.Fatal("a failed write must report failure")
	}
	for i := 0; i < 100; i++ {
		if body.write([]byte("x")) {
			t.Fatal("write after failure must report failure, not succeed")
		}
	}
}

// A ResponseWriter whose body write always fails (a hung-up client).
type failingWriter struct{ header http.Header }

func (f *failingWriter) Header() http.Header {
	if f.header == nil {
		f.header = http.Header{}
	}
	return f.header
}
func (f *failingWriter) Write([]byte) (int, error) { return 0, errors.New("client gone") }
func (f *failingWriter) WriteHeader(int)           {}

func TestValidateHarnessInputRejectsEmpty(t *testing.T) {
	if reason := ValidateHarnessInput(json.RawMessage(`{}`)); reason == "" {
		t.Fatal("empty input must be rejected")
	}
	if reason := ValidateHarnessInput(json.RawMessage(`null`)); reason == "" {
		t.Fatal("null input must be rejected")
	}
}

const minimalHarnessInput = `{
	"threadId": "t1",
	"userMessage": {"role": "user"},
	"harness": {},
	"workspace": {"cwd": null},
	"models": {"thinking": {"id": "m", "title": "M", "credentialId": "c"}},
	"mcp": {"url": "https://example.com/mcp", "headers": {}, "expiresAt": 123},
	"mode": "default",
	"temperature": 0.5,
	"toolApprovalLevel": "auto",
	"user": {"id": "u", "email": "u@example.com"},
	"organizationId": "org",
	"agent": {"id": "a"}
}`

func TestValidateHarnessInputAcceptsMinimalFrame(t *testing.T) {
	if reason := ValidateHarnessInput(json.RawMessage(minimalHarnessInput)); reason != "" {
		t.Fatalf("minimal frame rejected: %s", reason)
	}
}

// Studio rolls out ahead of the sandbox image: a field this daemon does not know passes validation and reaches the runner as sent.
func TestUnknownInputFieldIsAcceptedAndForwarded(t *testing.T) {
	input := strings.Replace(minimalHarnessInput,
		`"workspace": {"cwd": null}`,
		`"workspace": {"cwd": "/repo", "branch": null}, "notYetKnown": {"enabled": true}`, 1)
	if reason := ValidateHarnessInput(json.RawMessage(input)); reason != "" {
		t.Fatalf("an unknown field was rejected: %s", reason)
	}
	var forwarded map[string]json.RawMessage
	if err := json.Unmarshal(rebaseInput(json.RawMessage(input), "/app"), &forwarded); err != nil {
		t.Fatal(err)
	}
	if got := string(forwarded["workspace"]); !strings.Contains(got, `"/app/repo"`) {
		t.Fatalf("the workspace was not rebased, so the re-encode path did not run: %s", got)
	}
	var unknown struct{ Enabled bool }
	if json.Unmarshal(forwarded["notYetKnown"], &unknown) != nil || !unknown.Enabled {
		t.Fatalf("the unknown field did not survive the re-encode: %s", forwarded["notYetKnown"])
	}
}

// An envelope without `harnessId` (older Studio) still runs claude-code.
func TestDispatchCarriesTheEnvelopeHarness(t *testing.T) {
	const token = "tkn"
	dispatch := func(envelope string) (int, string) {
		t.Helper()
		var seen string
		req := httptest.NewRequest("POST", "/dispatch", strings.NewReader(envelope))
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		NewRegistry().HandleDispatch(rec, req, Deps{
			DaemonToken: func() string { return token },
			BeforeRun:   func(info RunInfo) map[string]int64 { seen = info.Harness; return nil },
		})
		return rec.Code, seen
	}
	cases := []struct{ name, harness, want string }{
		{"absent defaults to claude-code", ``, "claude-code"},
		{"null defaults to claude-code", `"harnessId": null,`, "claude-code"},
		{"passed through", `"harnessId": "codex",`, "codex"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, seen := dispatch(`{` + tc.harness + `"runId": "r", "input": ` + minimalHarnessInput + `}`)
			if code != 200 || seen != tc.want {
				t.Fatalf("got status %d harness %q, want 200 %q", code, seen, tc.want)
			}
		})
	}
	if code, _ := dispatch(`{"harnessId": 1, "runId": "r", "input": ` + minimalHarnessInput + `}`); code != 400 {
		t.Fatalf("a non-string harnessId returned %d, want 400", code)
	}
}

// Every chat mode pill the composer offers reaches the daemon.
func TestValidateHarnessInputAcceptsEveryChatMode(t *testing.T) {
	for _, mode := range []string{"default", "plan", "web-search", "deep-research", "gen-image"} {
		input := `{
			"threadId": "t1",
			"userMessage": {"role": "user"},
			"harness": {},
			"workspace": {"cwd": null},
			"models": {"thinking": {"id": "m", "title": "M", "credentialId": "c"}},
			"mcp": {"url": "https://example.com/mcp", "headers": {}, "expiresAt": 123},
			"mode": "` + mode + `",
			"temperature": 0.5,
			"toolApprovalLevel": "auto",
			"user": {"id": "u", "email": "u@example.com"},
			"organizationId": "org",
			"agent": {"id": "a"}
		}`
		if reason := ValidateHarnessInput(json.RawMessage(input)); reason != "" {
			t.Fatalf("mode %q rejected: %s", mode, reason)
		}
	}
}

// A task run on the bare `thread:<id>` key mounts /repo with no repo behind it
// yet — it clones one mid-run with TASK_ADD_REPO.
func TestValidateHarnessInputAcceptsRepolessRepoCwd(t *testing.T) {
	frame := func(ws string) json.RawMessage {
		return json.RawMessage(`{
			"threadId": "t1",
			"userMessage": {"role": "user"},
			"harness": {},
			"workspace": ` + ws + `,
			"models": {"thinking": {"id": "m", "title": "M", "credentialId": "c"}},
			"mcp": {"url": "https://example.com/mcp", "headers": {}, "expiresAt": 123},
			"mode": "default",
			"temperature": 0.5,
			"toolApprovalLevel": "auto",
			"user": {"id": "u", "email": "u@example.com"},
			"organizationId": "org",
			"agent": {"id": "a"}
		}`)
	}
	if reason := ValidateHarnessInput(frame(`{"cwd": "/repo", "branch": "b"}`)); reason != "" {
		t.Fatalf("repo-less /repo workspace rejected: %s", reason)
	}
	if reason := ValidateHarnessInput(frame(`{"cwd": "/repo", "branch": "b", "repo": {"owner": "o"}}`)); reason != "" {
		t.Fatalf("unused workspace metadata must not affect dispatch: %s", reason)
	}
	if reason := ValidateHarnessInput(frame(`{"cwd": "/repo"}`)); reason == "" {
		t.Fatal("missing branch must be rejected")
	}
}

func TestRebaseWorkspaceCwd(t *testing.T) {
	if got := RebaseWorkspaceCwd("/repo", "/work"); got == nil || *got != "/work/repo" {
		t.Fatalf("got %v", got)
	}
	if got := RebaseWorkspaceCwd("/etc", "/work"); got != nil {
		t.Fatalf("non-/repo cwd must map to nil, got %v", *got)
	}
}

// A dispatch for a run that is ALREADY in flight is what Studio sends when the
// pod that owned the run died and another one picked the work up. It must stop
// the run it displaces and wait for it to exit — two harnesses editing one
// checkout is the failure this prevents.
func TestClaimTakesOverAnInFlightRun(t *testing.T) {
	shortSupersedeGrace(t)
	reg := NewRegistry()
	cancelled := make(chan struct{})
	first, waitFirst := claimForTest(reg, "run-1", func() { close(cancelled) })
	waitFirst() // nothing displaced, so this returns immediately

	second, waitSecond := claimForTest(reg, "run-1", func() {})
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("claiming a live run must cancel the run it displaces")
	}

	// The harness must not start while the displaced one may still be writing.
	returned := make(chan struct{})
	go func() { waitSecond(); close(returned) }()
	select {
	case <-returned:
		t.Fatal("takeover returned before the displaced run exited")
	case <-time.After(50 * time.Millisecond):
	}

	reg.release("run-1", first)
	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("takeover never proceeded after the displaced run exited")
	}

	// The displaced run must not retire its successor's claim on the way out:
	// a stale delete would leave the live run uncancellable.
	reg.mu.Lock()
	held := reg.activeRuns["run-1"]
	reg.mu.Unlock()
	if held != second {
		t.Fatal("the displaced run cleared the new claim")
	}
}

// Who owns the run decides whose cancel counts. A displaced attempt's
// cancellation is not the RUN's outcome — the successor's is — so the displaced
// handler must be able to tell the two apart and stay silent. Writing a
// "cancelled" terminal from the loser is what settled a live thread as
// `Error: cancelled: run cancelled` in prod on 2026-08-07.
func TestDisplacedReportsOnlyTheLoserOfATakeover(t *testing.T) {
	shortSupersedeGrace(t)
	reg := NewRegistry()
	first, _ := claimForTest(reg, "run-1", func() {})
	if reg.displaced("run-1", first) {
		t.Fatal("the only claimant must not report as displaced")
	}

	second, _ := claimForTest(reg, "run-1", func() {})
	if !reg.displaced("run-1", first) {
		t.Fatal("the run that lost the claim must report as displaced")
	}
	if reg.displaced("run-1", second) {
		t.Fatal("the run that HOLDS the claim must not report as displaced")
	}

	// A cancel with nothing replacing the run (client hangup, DELETE) is the
	// run's real outcome, so it must still write its terminal.
	reg.release("run-1", second)
	solo, _ := claimForTest(reg, "run-2", func() {})
	if reg.displaced("run-2", solo) {
		t.Fatal("an uncontested run must not report as displaced")
	}
}

// The takeover wait is bounded: a displaced run whose process refuses to die
// must not wedge the thread forever.
func TestClaimTakeoverGivesUpAfterTheTimeout(t *testing.T) {
	shortSupersedeGrace(t)
	restore := takeoverTimeout
	takeoverTimeout = 10 * time.Millisecond
	defer func() { takeoverTimeout = restore }()

	reg := NewRegistry()
	claimForTest(reg, "run-1", func() {}) // never released
	_, wait := claimForTest(reg, "run-1", func() {})

	returned := make(chan struct{})
	go func() { wait(); close(returned) }()
	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("takeover must give up after takeoverTimeout")
	}
}

// Every run ends with a `done` frame, whatever ended it. That flag is how the
// consumer tells a finished run from a dropped connection — and only the second
// case may be continued somewhere else.
func TestTerminalFrameAlwaysMarksDone(t *testing.T) {
	for _, tc := range []struct {
		name string
		code string
	}{
		{"clean", ""},
		{"crash", "harness_crashed"},
		{"cancelled", "cancelled"},
		{"sandbox gone", sandboxGoneCode},
	} {
		var frame struct {
			Chunks []json.RawMessage `json:"chunks"`
			Done   bool              `json:"done"`
			Error  *struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(terminalFrame(tc.code, "why"), &frame); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if !frame.Done {
			t.Fatalf("%s: terminal frame must be flagged done", tc.name)
		}
		if tc.code == "" && frame.Error != nil {
			t.Fatalf("%s: a clean finish must carry no error", tc.name)
		}
		if tc.code != "" && (frame.Error == nil || frame.Error.Code != tc.code) {
			t.Fatalf("%s: terminal frame lost its reason", tc.name)
		}
	}
}

// A run that is streaming — or quietly keeping the connection alive — is a run
// in use. Without this the operator's idle reaper sees a pod whose last request
// arrived when the dispatch did, and evicts it out from under a live turn.
func TestKeepaliveCountsAsActivity(t *testing.T) {
	restore := dispatchHeartbeat
	dispatchHeartbeat = 5 * time.Millisecond
	defer func() { dispatchHeartbeat = restore }()

	activity.Bump()
	ka := &activeRun{done: make(chan struct{})}
	ka.attach(newBodyWriter(httptest.NewRecorder()))
	stop := startKeepalive(context.Background(), ka, "run-1")
	time.Sleep(200 * time.Millisecond)
	stop()

	if idle := activity.Idle().IdleMs; idle > 100 {
		t.Fatalf("a keepalive tick must count as activity; idle reported %dms", idle)
	}
}

// The discriminator between "a human said stop" and "this pod could not
// finish". Both cancel the run's ctx, and for a long time both reported
// `cancelled` — which Studio reads as a deliberate act and never retries. A pod
// evicted mid-turn therefore killed the turn permanently, with the work sitting
// committed on the branch.
func TestTombstoneMarksOnlyAskedForCancels(t *testing.T) {
	const token = "tkn"
	reg := NewRegistry()
	entry, _ := claimForTest(reg, "run-1", func() {})
	// Simulates the harness having already exited by the time CancelAll waits
	// on it, so the test doesn't pay cancelAllWait's real timeout.
	close(entry.done)

	// Shutdown (`CancelAll`) and a dropped connection leave no tombstone: the
	// run is continuable, so it must NOT be reported as cancelled.
	reg.CancelAll()
	if reg.tombstoned("run-1") {
		t.Fatal("a shutdown cancel must not look like an asked-for cancel")
	}
	if reg.displaced("run-1", entry) {
		t.Fatal("nothing took the run over, so it is not superseded either")
	}

	// A DELETE is the asked-for one, and it says so on the registry.
	req := httptest.NewRequest("DELETE", "/runs/run-1", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	reg.HandleCancel(rec, req, func() string { return token })
	if rec.Code != 204 {
		t.Fatalf("cancel returned %d", rec.Code)
	}
	if !reg.tombstoned("run-1") {
		t.Fatal("a DELETE must mark the run as deliberately cancelled")
	}

	// Scoped to the run it named — a sibling run on the same pod is untouched.
	if reg.tombstoned("run-2") {
		t.Fatal("a cancel must not tombstone another run")
	}
}

// CancelAll's caller (the shutdown publish) needs the harness's writes to have
// actually stopped, not merely asked to stop — cancelling a context only
// requests that, the process group takes real time to die. Without waiting on
// `done`, CancelAll returned the instant it fired the kill signal and the
// publish could start committing the tree while the CLI was still writing to
// it.
func TestCancelAllWaitsForRunsToActuallyExit(t *testing.T) {
	restore := cancelAllWait
	cancelAllWait = 200 * time.Millisecond
	defer func() { cancelAllWait = restore }()

	reg := NewRegistry()
	claimForTest(reg, "run-1", func() {})
	// Nobody ever closes the entry's `done` here — simulates a harness process
	// that does not reap within the shutdown budget.
	started := time.Now()
	reg.CancelAll()
	if elapsed := time.Since(started); elapsed < cancelAllWait {
		t.Fatalf("CancelAll returned after %s, before its own wait budget of %s — "+
			"it isn't actually waiting for the run to exit", elapsed, cancelAllWait)
	}

	// A run that DOES exit in time is not held past its own completion.
	reg2 := NewRegistry()
	entry2, _ := claimForTest(reg2, "run-2", func() {})
	go func() {
		time.Sleep(10 * time.Millisecond)
		close(entry2.done)
	}()
	started = time.Now()
	reg2.CancelAll()
	if elapsed := time.Since(started); elapsed >= cancelAllWait {
		t.Fatalf("CancelAll waited the full budget (%s) for a run that exited "+
			"promptly", elapsed)
	}
}

// An unauthorized DELETE must not be able to turn a continuable failure into a
// permanent one.
func TestUnauthorizedCancelLeavesNoTombstone(t *testing.T) {
	reg := NewRegistry()
	claimForTest(reg, "run-1", func() {})
	rec := httptest.NewRecorder()
	reg.HandleCancel(rec, httptest.NewRequest("DELETE", "/runs/run-1", nil),
		func() string { return "tkn" })
	if rec.Code != 401 {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
	if reg.tombstoned("run-1") {
		t.Fatal("a rejected cancel must not tombstone the run")
	}
}

// An oversized dispatch body must be rejected before it is buffered in full.
func TestDispatchRejectsOversizedBody(t *testing.T) {
	const token = "tkn"
	body := strings.NewReader(strings.Repeat("a", maxDispatchBodyBytes+1))
	req := httptest.NewRequest("POST", "/dispatch", body)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	NewRegistry().HandleDispatch(rec, req, Deps{DaemonToken: func() string { return token }})
	if rec.Code != 413 {
		t.Fatalf("dispatch with oversized body returned %d, want 413", rec.Code)
	}
}

// shortSupersedeGrace keeps the suite fast: every takeover path now waits out
// `supersedeGrace` for the incumbent to hang up first.
func shortSupersedeGrace(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = 20 * time.Millisecond
	t.Cleanup(func() { supersedeGrace = restore })
}

// claimForTest keeps the pre-reattach ergonomics the takeover tests are written
// against: one call, one fresh run, its cancel.
func claimForTest(reg *Registry, runId string, cancel func()) (*activeRun, func()) {
	entry, _, wait := reg.claimOrAttach(runId, func() (*activeRun, context.CancelFunc) {
		return &activeRun{done: make(chan struct{})}, context.CancelFunc(cancel)
	})
	return entry, wait
}

// attachedRun is a run with a live client, which is what makes a second
// dispatch a takeover rather than a reattach.
func attachedRun(reg *Registry, runId string, cancel func()) (*activeRun, *bodyWriter) {
	entry, _ := claimForTest(reg, runId, cancel)
	sink := newBodyWriter(httptest.NewRecorder())
	entry.attach(sink)
	return entry, sink
}

// The fix this file exists for. A Studio replica is disposable — a rollout or a
// scale-in aborts the request a run streams into — but the run is executing on a
// sandbox pod that is perfectly healthy. Killing it there re-ran whole turns
// from the top (prod, 2026-09-04: a run at seq 52 restarted at seq 23 when
// deco-studio rolled). A lost client must detach, not end the run.
func TestLostClientDetachesInsteadOfEndingTheRun(t *testing.T) {
	reg := NewRegistry()
	cancelled := make(chan struct{})
	entry, sink := attachedRun(reg, "run-1", func() { close(cancelled) })

	entry.detach(sink)
	select {
	case <-cancelled:
		t.Fatal("a client going away must not cancel the run")
	case <-time.After(50 * time.Millisecond):
	}

	// Work produced while nobody is reading has to survive for the successor.
	if !entry.emit([]byte("{\"chunks\":[1]}\n")) {
		t.Fatal("a detached run must keep accepting frames")
	}

	next, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a detached run must be reattached, not replaced")
		return nil, func() {}
	})
	if fresh || next != entry {
		t.Fatal("the re-dispatch must adopt the running harness")
	}

	rec := httptest.NewRecorder()
	if !next.attach(newBodyWriter(rec)) {
		t.Fatal("attaching to a live run must keep the connection open")
	}
	if got := rec.Body.String(); got != "{\"chunks\":[1]}\n" {
		t.Fatalf("frames buffered while detached must replay; got %q", got)
	}
}

// Reattach must not weaken the guarantee it sits next to: two dispatches BOTH
// holding live connections for one runId is a real double-dispatch, and letting
// both harnesses write one checkout is two agents in one worktree.
func TestALiveClientIsStillTakenOverNotAdopted(t *testing.T) {
	shortSupersedeGrace(t)
	reg := NewRegistry()
	cancelled := make(chan struct{})
	first, _ := attachedRun(reg, "run-1", func() { close(cancelled) })

	second, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		return &activeRun{done: make(chan struct{})}, func() {}
	})
	if !fresh || second == first {
		t.Fatal("a run with a live client must be displaced, not adopted")
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("the displaced run must be cancelled")
	}
}

// A run can finish in the gap between one client leaving and the next arriving.
// Dropping it there tells the successor the run never existed, and the turn is
// re-executed even though its result was already computed and paid for.
func TestRunFinishedWhileDetachedIsRetainedForTheSuccessor(t *testing.T) {
	reg := NewRegistry()
	entry, sink := attachedRun(reg, "run-1", func() {})
	entry.detach(sink)
	entry.emit(terminalFrame("", ""))
	reg.release("run-1", entry)

	got, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a finished-but-undelivered run must be replayed, not re-run")
		return nil, func() {}
	})
	if fresh || got != entry {
		t.Fatal("the successor must find the finished run")
	}

	rec := httptest.NewRecorder()
	if got.attach(newBodyWriter(rec)) {
		t.Fatal("attaching to a finished run must report that it is over")
	}
	var frame struct {
		Done bool `json:"done"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(rec.Body.String())), &frame); err != nil {
		t.Fatalf("replayed terminal must parse: %v", err)
	}
	if !frame.Done {
		t.Fatal("the successor must receive the run's terminal frame")
	}
}

// The grace ran out before a client came back, so the dispatch that finally
// arrives collects `sandbox_gone`, and Studio answers that by dispatching the
// same run id again to continue the turn. Handing it the run it has just emptied
// streamed nothing, on every retry, and failed the turn.
func TestAFinishedRunIsCollectedOnlyOnce(t *testing.T) {
	reg := NewRegistry()
	entry, sink := attachedRun(reg, "run-1", func() {})
	entry.detach(sink)
	entry.emit(terminalFrame(sandboxGoneCode, "stopped"))
	reg.release("run-1", entry)

	dispatch := func(w http.ResponseWriter) {
		req := httptest.NewRequest("POST", "/_sandbox/dispatch",
			strings.NewReader(`{"runId": "run-1", "input": `+minimalHarnessInput+`}`))
		req.Header.Set("Authorization", "Bearer tkn")
		reg.HandleDispatch(w, req, Deps{DaemonToken: func() string { return "tkn" }})
	}

	dispatch(&failingWriter{}) // a replay cut short has collected nothing
	collected := httptest.NewRecorder()
	dispatch(collected)
	if got := collected.Body.String(); !strings.Contains(got, sandboxGoneCode) {
		t.Fatalf("the run must still be there to collect, got %q", got)
	}

	// No runner is configured, so a run that starts says so.
	continued := httptest.NewRecorder()
	dispatch(continued)
	if got := continued.Body.String(); !strings.Contains(got, "unknown_harness") {
		t.Fatalf("the continuation must start a harness, got %q", got)
	}
}

// Stop reaches the daemon through the replica streaming the run, so a run left
// without one never hears it, and the person's next message would put a second
// harness in the checkout the first is still writing.
func TestNextTurnEndsTheRunLeftWithoutAClient(t *testing.T) {
	reg := NewRegistry()
	claim := func(runId, threadId string, cancel func()) (*activeRun, func()) {
		run, _, wait := reg.claimOrAttach(runId, func() (*activeRun, context.CancelFunc) {
			return &activeRun{threadId: threadId, done: make(chan struct{})}, cancel
		})
		return run, wait
	}
	leave := func(runId, threadId string, cancel func()) *activeRun {
		run, _ := claim(runId, threadId, cancel)
		sink := newBodyWriter(httptest.NewRecorder())
		run.attach(sink)
		run.detach(sink)
		return run
	}
	leave("other:1", "other", func() { t.Error("another chat's run must be left alone") })
	var left *activeRun
	left = leave("chat:1", "chat", func() {
		go func() {
			time.Sleep(20 * time.Millisecond)
			reg.release("chat:1", left)
		}()
	})

	_, wait := claim("chat:2", "chat", func() {})
	wait()
	select {
	case <-left.done:
	default:
		t.Fatal("the next turn must not start before the earlier harness is gone")
	}
}

// Detaching cannot mean "runs forever with nobody listening": if no replacement
// client arrives, the run is abandoned and must be stopped, which is what keeps
// a detached harness from outliving its consumer.
func TestAbandonedDetachedRunIsCancelledAfterTheGrace(t *testing.T) {
	restore := detachGrace
	detachGrace = 10 * time.Millisecond
	defer func() { detachGrace = restore }()

	reg := NewRegistry()
	cancelled := make(chan struct{})
	entry, sink := attachedRun(reg, "run-1", func() { close(cancelled) })
	entry.detach(sink)

	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("a detached run nobody reattached to must be cancelled")
	}
}

// The case that kept losing work in prod. KEDA scales in the worker holding a
// run; DBOS recovers the workflow and re-dispatches within a second or two —
// faster than the dying pod's TCP close is observed here. The daemon has no
// attach verb, so that reconnect arrives as the same `POST /dispatch` a
// competing turn would, and the only thing separating them was whether the
// previous connection looked open. It did, so a healthy harness was SIGKILLed
// and the turn re-run. There was never a second writer, only a slow-closing
// one.
func TestIncumbentHangingUpDuringTheGraceIsReattachedNotSuperseded(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = time.Second
	defer func() { supersedeGrace = restore }()

	reg := NewRegistry()
	cancelled := make(chan struct{})
	first, sink := attachedRun(reg, "run-1", func() { close(cancelled) })

	// The incumbent's connection dies just after the re-dispatch arrives.
	go func() {
		time.Sleep(30 * time.Millisecond)
		first.detach(sink)
	}()

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a re-dispatch must not displace a run whose client is hanging up")
		return nil, func() {}
	})
	if fresh || entry != first {
		t.Fatal("the reconnect must adopt the running harness")
	}
	select {
	case <-cancelled:
		t.Fatal("the running harness must not be killed for a reconnect")
	case <-time.After(50 * time.Millisecond):
	}
}

// The grace must not become a way for two live writers to share a checkout: an
// incumbent that is genuinely still streaming is still displaced, just later.
func TestIncumbentThatStaysAttachedIsStillSuperseded(t *testing.T) {
	shortSupersedeGrace(t)

	reg := NewRegistry()
	cancelled := make(chan struct{})
	first, _ := attachedRun(reg, "run-1", func() { close(cancelled) })

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		return &activeRun{done: make(chan struct{})}, func() {}
	})
	if !fresh || entry == first {
		t.Fatal("a live incumbent must still be displaced after the grace")
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("the displaced run must be cancelled")
	}
}

// A run that hangs up and then FINISHES inside the grace has nothing left to
// displace: the re-dispatch collects its buffered frames and terminal instead of
// re-running a turn that already completed. Asserting the terminal actually
// arrives is the point — "did not start a fresh run" alone is also true of an
// adopted corpse with nothing left to replay.
func TestRunFinishingDuringTheGraceIsCollectedNotRestarted(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = time.Second
	defer func() { supersedeGrace = restore }()

	reg := NewRegistry()
	first, sink := attachedRun(reg, "run-1", func() {})
	released := make(chan struct{})
	go func() {
		defer close(released)
		time.Sleep(30 * time.Millisecond)
		first.detach(sink)
		first.emit(terminalFrame("", ""))
		reg.release("run-1", first)
	}()

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a finished run must be collected, not re-run")
		return nil, func() {}
	})
	if fresh || entry != first {
		t.Fatal("the re-dispatch must find the finished run")
	}

	<-released
	rec := httptest.NewRecorder()
	if entry.attach(newBodyWriter(rec)) {
		t.Fatal("attaching to a finished run must report that it is over")
	}
	if !strings.Contains(rec.Body.String(), `"done":true`) {
		t.Fatalf("the successor must receive the run's terminal, got %q", rec.Body.String())
	}
}

// A run that finishes with its client STILL READING has already delivered its
// terminal, and `release` keeps nothing (there is no buffer to hand on). A
// dispatch arriving after that must start a new turn — adopting the drained
// entry would stream zero frames and no terminal, and the thread would never
// settle.
func TestRunFinishingAttachedDuringTheGraceStartsAFreshRun(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = time.Second
	defer func() { supersedeGrace = restore }()

	reg := NewRegistry()
	first, _ := attachedRun(reg, "run-1", func() {})
	go func() {
		time.Sleep(30 * time.Millisecond)
		first.emit(terminalFrame("", ""))
		reg.release("run-1", first)
	}()

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		return &activeRun{done: make(chan struct{})}, func() {}
	})
	if !fresh || entry == first {
		t.Fatal("a run whose terminal was already delivered must not be re-adopted")
	}
}

// The wait is lock-free, so the incumbent can be replaced while it runs. The
// replacement is judged on its own state: an already-detached one is another
// reconnect and must be adopted, not SIGKILLed — the very thing the grace
// exists to prevent, one race narrower.
func TestReplacementIncumbentThatIsDetachedIsAdoptedNotKilled(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = time.Second
	defer func() { supersedeGrace = restore }()

	reg := NewRegistry()
	first, firstSink := attachedRun(reg, "run-1", func() {})
	cancelled := make(chan struct{})
	second, sink := newDetachedRun(func() { close(cancelled) })

	// `second` is detached BEFORE it becomes the claim: the waiter must never be
	// able to observe it mid-swap and call it a live second writer.
	second.detach(sink)
	go func() {
		time.Sleep(30 * time.Millisecond)
		reg.mu.Lock()
		reg.activeRuns["run-1"] = second
		reg.mu.Unlock()
		first.detach(firstSink) // unblocks the wait; `first` is no longer the claim
	}()

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		return &activeRun{done: make(chan struct{})}, func() {}
	})
	if fresh || entry != second {
		t.Fatal("a detached replacement must be reattached to, not displaced")
	}
	select {
	case <-cancelled:
		t.Fatal("the replacement's harness must not be killed")
	case <-time.After(50 * time.Millisecond):
	}
}

func newDetachedRun(cancel func()) (*activeRun, *bodyWriter) {
	entry := &activeRun{done: make(chan struct{}), cancel: cancel}
	sink := newBodyWriter(httptest.NewRecorder())
	entry.attach(sink)
	return entry, sink
}

// The grace's own side effect. DELETE is exactly what ends the wait early — it
// cancels the run, which closes `done` — so a stop pressed during those seconds
// used to be answered by STARTING the run it had just cancelled, and that
// harness then held the checkout for a full turn. The handler's pre-wait
// tombstone check covers only the instant before the wait.
func TestRunCancelledDuringTheGraceIsNotRestarted(t *testing.T) {
	restore := supersedeGrace
	supersedeGrace = time.Second
	defer func() { supersedeGrace = restore }()

	reg := NewRegistry()
	first, _ := attachedRun(reg, "run-1", func() {})
	go func() {
		time.Sleep(30 * time.Millisecond)
		reg.mu.Lock()
		reg.tombstones["run-1"] = time.Now().Add(tombstoneTTL)
		reg.mu.Unlock()
		reg.release("run-1", first)
	}()

	entry, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a cancelled run must never be restarted by the dispatch behind it")
		return nil, func() {}
	})
	if entry != nil || fresh {
		t.Fatal("a tombstoned run must resolve to nothing, so the handler answers 410")
	}
}

// The seam a deploy goes through: frames before the handoff belong to the old
// client, frames after it to the next one. None lost, none twice, and the
// harness is never touched.
func TestHandOffSplitsTheStreamBetweenClients(t *testing.T) {
	reg := NewRegistry()
	run := &activeRun{done: make(chan struct{})}
	run.cancel = func() { t.Error("a handoff must not cancel the run") }
	reg.activeRuns["run-1"] = run
	oldRec := httptest.NewRecorder()
	oldSink := newBodyWriter(oldRec)
	run.attach(oldSink)

	run.emit([]byte("1\n"))
	if !run.handOff() {
		t.Fatal("an attached run must hand off")
	}
	select {
	case <-oldSink.released:
	default:
		t.Fatal("the old body must be released, or its request never ends")
	}
	run.emit([]byte("2\n"))
	if run.handOff() {
		t.Fatal("a run with no client has nothing to hand off")
	}

	next, fresh, _ := reg.claimOrAttach("run-1", func() (*activeRun, context.CancelFunc) {
		t.Fatal("a handed-off run must be reattached, not restarted")
		return nil, nil
	})
	if fresh || next != run {
		t.Fatal("the next dispatch must adopt the running harness")
	}
	newRec := httptest.NewRecorder()
	next.attach(newBodyWriter(newRec))
	run.emit([]byte("3\n"))

	if got, want := oldRec.Body.String(), "1\n"+string(terminalFrame(detachedCode, "the client handed this run off")); got != want {
		t.Fatalf("old client got %q, want %q", got, want)
	}
	if got := newRec.Body.String(); got != "2\n3\n" {
		t.Fatalf("new client got %q", got)
	}
}
