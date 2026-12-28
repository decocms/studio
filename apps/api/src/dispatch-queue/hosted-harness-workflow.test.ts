import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "@decocms/shared/std";
import { synthesizedErrorMessageId } from "@/api/routes/decopilot/message-ids";
import type { WithLastAckSeq } from "@/api/routes/decopilot/ingest-run";
import { buildRunStatusChunk } from "@/api/routes/decopilot/run-status-stage";
import type { StudioContext } from "@/core/studio-context";
import {
  isRunSuperseded,
  RunSupersededError,
  SandboxUnreachableError,
} from "@/harnesses/sandbox-dispatch-client";
import {
  buildTerminalErrorChunks,
  heartbeatWhileQueued,
  hostedChildWorkflowId,
  type HostedHarnessInput,
  lostSandbox,
  type HostedHarnessRuntime,
  type ClaimedSerializableDispatchRunInput,
  publishHostedHarnessFailure,
  runHostedHarness,
  setHostedHarnessRuntime,
  terminalErrorStartSeq,
} from "./hosted-harness-workflow";

describe("buildTerminalErrorChunks", () => {
  test("carries the REAL err.message verbatim — never a masked/generic string", () => {
    const result = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      new Error("tool call exploded: ECONNRESET talking to upstream MCP"),
    );

    expect(result.errorChunk).toEqual({
      type: "error",
      errorText: "tool call exploded: ECONNRESET talking to upstream MCP",
    });
  });

  test("stringifies a non-Error thrown value", () => {
    const result = buildTerminalErrorChunks("thread-1", "fence-a", "boom");

    expect(result.errorChunk).toEqual({ type: "error", errorText: "boom" });
  });

  test("uses the SAME deterministic id the projector computes for its own synthesized error", () => {
    const result = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      new Error("x"),
    );

    // The durable projector independently calls synthesizedErrorMessageId with
    // the same (runId, fenceToken) when IT synthesizes an error message from
    // this same chunk (see projector-workflow.ts) — so a projector retry's
    // emitError collapses onto this SAME row (ON CONFLICT DO NOTHING) instead
    // of duplicating it.
    expect(result.messageId).toBe(
      synthesizedErrorMessageId("thread-1", "fence-a"),
    );
  });

  test("defaults the error chunk and paired {done} sentinel to seq 1", () => {
    const result = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      new Error("x"),
    );

    expect(result.seq).toBe(1);
    expect(result.finalSeq).toBe(1);
  });

  test("continues the run's seq counter from an explicit startSeq", () => {
    const result = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      new Error("x"),
      7,
    );

    expect(result.seq).toBe(7);
    expect(result.finalSeq).toBe(7);
  });

  test("distinct turns of the same thread never collide", () => {
    const turnOne = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      new Error("x"),
    );
    const turnTwo = buildTerminalErrorChunks(
      "thread-1",
      "fence-b",
      new Error("x"),
    );

    expect(turnOne.messageId).not.toBe(turnTwo.messageId);
  });
});

describe("terminalErrorStartSeq", () => {
  test("returns undefined for a non-Error thrown value", () => {
    expect(terminalErrorStartSeq("boom")).toBeUndefined();
  });

  test("returns undefined when the error carries no lastAckSeq (setup failure, no chunk ever published)", () => {
    expect(terminalErrorStartSeq(new Error("user membership lost"))).toBe(
      undefined,
    );
  });

  test("returns lastAckSeq + 1 when ingestRun stamped a mid-stream failure", () => {
    const err = new Error("source failed mid-stream") as Error & WithLastAckSeq;
    err.lastAckSeq = 2;
    expect(terminalErrorStartSeq(err)).toBe(3);
  });

  test("returns 1 (via lastAckSeq=0) when the very first publish failed — nothing was ever confirmed", () => {
    const err = new Error("publishRawChunk failed") as Error & WithLastAckSeq;
    err.lastAckSeq = 0;
    expect(terminalErrorStartSeq(err)).toBe(1);
  });

  test("end-to-end: feeds buildTerminalErrorChunks to continue the run's seq counter", () => {
    const err = new Error("source failed mid-stream") as Error & WithLastAckSeq;
    err.lastAckSeq = 5;
    const result = buildTerminalErrorChunks(
      "thread-1",
      "fence-a",
      err,
      terminalErrorStartSeq(err),
    );
    expect(result.seq).toBe(6);
    expect(result.finalSeq).toBe(6);
  });
});

// Finding 1 regression: a mid-stream `dispatchRunFn` failure used to run with
// `retriesAllowed: true` on the `runHostedHarness` DBOS step, so a real
// application-level throw (which, post-T2's pump-swallow fix, now propagates
// instead of being swallowed) re-executed the ENTIRE agent loop up to 3 more
// times — real LLM cost, a delayed terminal, and a risk of the projector
// splicing two divergent generations into one message (the fence is stable
// across attempts while the pump's seq counter restarts at 0 each attempt).
// Fixed by setting `retriesAllowed: false`: an application-level throw is a
// DELIBERATE terminal that should flow straight to `hostedHarnessWorkflowFn`'s
// catch, exactly once.
describe("hostedHarnessWorkflowFn's try/catch contract (Finding 1)", () => {
  // `hostedHarnessWorkflowFn` itself isn't exported and calls `DBOS.runStep`,
  // which throws immediately outside a launched DBOS instance
  // (`ensureDBOSIsLaunched`) — this unit-test tier doesn't stand one up (repo
  // policy: no DBOS mocks). So this test calls `runHostedHarness` /
  // `publishHostedHarnessFailure` directly to reconstruct the try/catch body
  // verbatim, minus the `DBOS.runStep` wrapping. That documents INTENT — "the
  // dispatch fn runs exactly once, and a caught failure publishes exactly one
  // fenced terminal" — rather than exercising DBOS's actual retry/recovery
  // machinery. The "no retry" half of the fix (the actual `retriesAllowed`
  // config DBOS enforces) is separately verified below by reading the real
  // registration call site.

  const request = {
    organizationId: "org-1",
    userId: "user-1",
    runFenceToken: "fence-1",
  } as ClaimedSerializableDispatchRunInput;

  const input: HostedHarnessInput = {
    runId: "run-1",
    fenceToken: "fence-1",
    threadId: "thread-1",
    request,
  };

  function runtimeWithDispatchFn(
    dispatchRunFn: HostedHarnessRuntime["dispatchRunFn"],
  ) {
    const streamBuffer = {
      publishRawChunk: mock(() => Promise.resolve(true)),
      publishDone: mock(() => Promise.resolve(true)),
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    const rt: HostedHarnessRuntime = {
      dispatchRunFn,
      studioContextFactory: async () => null,
      deps: {
        runRegistry: {} as HostedHarnessRuntime["deps"]["runRegistry"],
        cancelBroadcast: {} as HostedHarnessRuntime["deps"]["cancelBroadcast"],
        streamBuffer,
      },
    };
    setHostedHarnessRuntime(rt);
    return { streamBuffer };
  }

  test("a dispatchRunFn that throws mid-run: the catch publishes the fenced terminal, and the dispatch fn ran EXACTLY ONCE", async () => {
    const boom = new Error("harness exploded mid-stream");
    const dispatchRunFn = mock(() => Promise.reject(boom));
    const { streamBuffer } = runtimeWithDispatchFn(dispatchRunFn);
    const fakeCtx = {} as StudioContext;

    let caught: unknown;
    try {
      await runHostedHarness(input, fakeCtx);
    } catch (err) {
      caught = err;
      await publishHostedHarnessFailure(input, err);
    }

    expect(caught).toBe(boom);
    expect(dispatchRunFn).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishDone).toHaveBeenCalledTimes(1);
  });

  // The prod failure of 2026-08-07: KEDA scaled in the worker holding a run,
  // DBOS recovered the workflow onto another pod, and its re-dispatch took the
  // sandbox over. The displaced attempt then published a fenced error terminal
  // under the SAME fence the live successor was streaming on, settling the
  // thread as `Error: cancelled: run cancelled` mid-run.
  test("a superseded attempt publishes NO terminal — the successor owns it", async () => {
    const takeover = new RunSupersededError("a newer dispatch took over");
    const dispatchRunFn = mock(() => Promise.reject(takeover));
    const { streamBuffer } = runtimeWithDispatchFn(dispatchRunFn);

    // Mirrors hostedHarnessWorkflowFn's catch: the superseded branch returns
    // before the publish step.
    try {
      await runHostedHarness(input, {} as StudioContext);
    } catch (err) {
      if (!isRunSuperseded(err)) await publishHostedHarnessFailure(input, err);
    }

    expect(dispatchRunFn).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishRawChunk).not.toHaveBeenCalled();
    expect(streamBuffer.publishDone).not.toHaveBeenCalled();
  });

  test("the workflow's catch checks for a takeover before publishing", () => {
    // Source-text assertion, same technique as the retriesAllowed check below:
    // the real catch can't run without a launched DBOS instance, so this proves
    // the guard sits BEFORE the publish step rather than after it (where it
    // would be useless).
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const guard = src.indexOf("isRunSuperseded(err)");
    const publish = src.indexOf('name: "publishHostedHarnessFailure"');
    expect(guard).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThan(guard);
  });

  test("a lost sandbox ends the workflow in ERROR, after its terminal is published", () => {
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const publish = src.indexOf('name: "publishHostedHarnessFailure"');
    const rethrow = src.indexOf("if (lostSandbox(err)) throw err;");
    expect(publish).toBeGreaterThan(-1);
    expect(rethrow).toBeGreaterThan(publish);
  });

  test("registers the runHostedHarness step with retriesAllowed: false", () => {
    // Source-text assertion (same technique as
    // dbos/workflow-source-guard.test.ts) — DBOS's actual retry-on-throw
    // behavior can't be exercised without a launched DBOS instance, so this
    // reads the real registration call site instead of a stand-in.
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const marker = 'name: "runHostedHarness"';
    const idx = src.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const stepConfig = src.slice(idx, idx + 100);
    expect(stepConfig).toContain("retriesAllowed: false");
  });
});

// unified-control-plane T9 proof obligation 1 (carried from T1's review): the
// "half-terminal" invariant — `{done}` must NEVER be published when the
// error-chunk publish itself failed (returned false OR threw), and the
// child's outer catch must swallow that failure rather than rethrow (per
// `hostedHarnessWorkflowFn`'s guarantee: it always returns normally). This is
// best proved as a unit test on `publishHostedHarnessFailure`'s ordering
// rather than forced into e2e (there is no black-box way to make JetStream's
// publish call fail on demand from Playwright).
describe("half-terminal invariant (T9 proof obligation 1): done is never published when the error-terminal publish itself failed", () => {
  const request = {
    organizationId: "org-1",
    userId: "user-1",
    runFenceToken: "fence-half-terminal",
  } as ClaimedSerializableDispatchRunInput;

  const input: HostedHarnessInput = {
    runId: "run-half-terminal",
    fenceToken: "fence-half-terminal",
    threadId: "thread-half-terminal",
    request,
  };

  test("publishRawChunk returns false → publishDone is NOT called, and publishHostedHarnessFailure itself resolves without throwing", async () => {
    const streamBuffer = {
      publishRawChunk: mock(() => Promise.resolve(false)),
      publishDone: mock(() => Promise.resolve(true)),
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    setHostedHarnessRuntime({
      dispatchRunFn: mock(() => Promise.resolve({ taskId: "t" })),
      studioContextFactory: async () => null,
      deps: {
        runRegistry: {} as HostedHarnessRuntime["deps"]["runRegistry"],
        cancelBroadcast: {} as HostedHarnessRuntime["deps"]["cancelBroadcast"],
        streamBuffer,
      },
    });

    await expect(
      publishHostedHarnessFailure(input, new Error("harness exploded")),
    ).resolves.toBeUndefined();

    expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishDone).not.toHaveBeenCalled();
  });

  test("publishRawChunk throws → publishDone is NOT called (the rejection propagates out of publishHostedHarnessFailure itself, unswallowed at this layer)", async () => {
    const publishErr = new Error("JetStream unavailable");
    const streamBuffer = {
      publishRawChunk: mock(() => Promise.reject(publishErr)),
      publishDone: mock(() => Promise.resolve(true)),
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    setHostedHarnessRuntime({
      dispatchRunFn: mock(() => Promise.resolve({ taskId: "t" })),
      studioContextFactory: async () => null,
      deps: {
        runRegistry: {} as HostedHarnessRuntime["deps"]["runRegistry"],
        cancelBroadcast: {} as HostedHarnessRuntime["deps"]["cancelBroadcast"],
        streamBuffer,
      },
    });

    await expect(
      publishHostedHarnessFailure(input, new Error("harness exploded")),
    ).rejects.toBe(publishErr);

    expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishDone).not.toHaveBeenCalled();
  });

  test("end-to-end: dispatchRunFn throws AND the error-terminal publish itself throws → the reconstructed workflow body (mirroring hostedHarnessWorkflowFn's outer .catch) still returns normally, never rethrows", async () => {
    const dispatchErr = new Error("harness exploded mid-stream");
    const publishErr = new Error("JetStream unavailable");
    const streamBuffer = {
      publishRawChunk: mock(() => Promise.reject(publishErr)),
      publishDone: mock(() => Promise.resolve(true)),
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    setHostedHarnessRuntime({
      dispatchRunFn: mock(() => Promise.reject(dispatchErr)),
      studioContextFactory: async () => null,
      deps: {
        runRegistry: {} as HostedHarnessRuntime["deps"]["runRegistry"],
        cancelBroadcast: {} as HostedHarnessRuntime["deps"]["cancelBroadcast"],
        streamBuffer,
      },
    });

    // Reconstruct hostedHarnessWorkflowFn's full try/catch — including the
    // OUTER `.catch` wrapped around the `publishHostedHarnessFailure` step —
    // the same technique the "Finding 1" describe block above uses, since
    // this test tier can't launch a real DBOS.runStep. See that block's
    // comment for why.
    let escaped: unknown;
    try {
      try {
        await runHostedHarness(input, {} as StudioContext);
      } catch (err) {
        await publishHostedHarnessFailure(input, err).catch(() => {
          // mirrors hostedHarnessWorkflowFn's console.error-and-swallow —
          // "there's nothing more this workflow can durably do" per its
          // comment.
        });
      }
    } catch (err) {
      escaped = err;
    }

    // The child catch swallows, never rethrows: nothing escapes the
    // reconstructed workflow body.
    expect(escaped).toBeUndefined();
    // done was never published — the half-terminal invariant.
    expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
    expect(streamBuffer.publishDone).not.toHaveBeenCalled();
  });
});

// Regression (inverted): a run that waits out RUN_IDLE_TIMEOUT_MS in silence is
// failed for liveness before it starts. The child used to wait, and beat, for
// itself; now it waits in the queue and only the gate is awake to speak for it.
describe("heartbeatWhileQueued", () => {
  const input: HostedHarnessInput = {
    runId: "run-queued",
    fenceToken: "fence-queued",
    threadId: "thread-queued",
    request: {
      organizationId: "org-1",
      userId: "user-1",
      runFenceToken: "fence-queued",
      // Run status is published only for the hosted harnesses
      // (`shouldPublishRunStatus`).
      harnessId: "claude-code",
    } as ClaimedSerializableDispatchRunInput,
  };

  const withStreamBuffer = () => {
    const streamBuffer = {
      publishRawChunk: mock(() => Promise.resolve(true)),
      publishDone: mock(() => Promise.resolve(true)),
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    setHostedHarnessRuntime({
      dispatchRunFn: mock(() => Promise.resolve({ taskId: "t" })),
      studioContextFactory: async () => null,
      deps: {
        runRegistry: {} as HostedHarnessRuntime["deps"]["runRegistry"],
        cancelBroadcast: {} as HostedHarnessRuntime["deps"]["cancelBroadcast"],
        streamBuffer,
      },
    });
    return streamBuffer;
  };

  function manualClock() {
    const pending: Array<() => void> = [];
    return {
      sleepFn: (_ms: number, { signal }: { signal: AbortSignal }) =>
        new Promise<void>((resolve, reject) => {
          pending.push(resolve);
          signal.addEventListener(
            "abort",
            () => {
              const index = pending.indexOf(resolve);
              if (index !== -1) pending.splice(index, 1);
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      async elapse() {
        pending.shift()?.();
        // Drain emission and re-arming before advancing another silence window.
        await sleep(0);
      },
      pendingWindows: () => pending.length,
    };
  }

  test("publishes waiting-capacity on every beat while the child is ENQUEUED", async () => {
    const streamBuffer = withStreamBuffer();
    const clock = manualClock();
    const stop = heartbeatWhileQueued(input, {
      isQueued: async () => true,
      sleepFn: clock.sleepFn,
    });
    try {
      await clock.elapse();
      expect(streamBuffer.publishRawChunk).toHaveBeenCalledWith(
        input.runId,
        buildRunStatusChunk("waiting-capacity"),
      );
      expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
      await clock.elapse();
      expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(2);
      expect(clock.pendingWindows()).toBe(1);
    } finally {
      stop();
    }
  });

  test("stops itself once the child is dequeued — the run's own chunks take over", async () => {
    const streamBuffer = withStreamBuffer();
    const clock = manualClock();
    let queued = true;
    const stop = heartbeatWhileQueued(input, {
      isQueued: async () => queued,
      sleepFn: clock.sleepFn,
    });
    try {
      await clock.elapse();
      expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
      queued = false;
      await clock.elapse();
      expect(clock.pendingWindows()).toBe(0);
      await clock.elapse();
      expect(streamBuffer.publishRawChunk).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});

describe("hostedChildWorkflowId", () => {
  test("derives the deterministic child workflow id from (runId, fenceToken)", () => {
    expect(hostedChildWorkflowId("run-1", "fence-a")).toBe(
      "decopilot-hosted:run-1:fence-a",
    );
  });

  test("distinct fence tokens on the same run produce distinct ids (no cross-turn collision)", () => {
    expect(hostedChildWorkflowId("run-1", "fence-a")).not.toBe(
      hostedChildWorkflowId("run-1", "fence-b"),
    );
  });

  test("is the SAME id both cancelHostedHarness and startHostedHarness derive — single source of truth", () => {
    // Source-text assertion: both call sites must read through this helper
    // rather than reconstructing the `decopilot-hosted:` string independently
    // (the exact drift this export exists to prevent — see the module doc
    // comment). unified-control-plane T7 (stop cancels the live hosted
    // child) reuses `cancelHostedHarness` from `cancelActiveThreadRun`
    // (routes.ts's stop path) instead of adding a third direct call site —
    // see routes.test.ts's "cancelActiveThreadRun (T7...)" describe block
    // for that regression coverage.
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const startMatches = src.match(
      /startWorkflow\(hostedHarnessWorkflow, \{\s*workflowID: hostedChildWorkflowId\(/,
    );
    const cancelMatches = src.match(/cancelWorkflow\(hostedChildWorkflowId\(/);
    expect(startMatches).not.toBeNull();
    expect(cancelMatches).not.toBeNull();
  });
});

// Stop frees the thread: a cancelled child cannot publish the terminal its
// gate waits for, so the gate is cancelled too, found through the child's
// parent (a board run's gate id has no `thread-run:` prefix to find it by).
// Same source-text technique as above: the real call needs a launched DBOS.
describe("cancelHostedHarness", () => {
  test("cancels the gate that started the child", () => {
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const marker = "export async function cancelHostedHarness(";
    const idx = src.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const body = src.slice(idx);
    expect(body).toContain(
      "DBOS.getWorkflowStatus(\n    hostedChildWorkflowId(runId, fenceToken),",
    );
    expect(body).toContain("DBOS.cancelWorkflow(child.parentWorkflowID)");
  });
});

// T3 regression: `startHostedHarness` must NOT await the child's result — the
// gate no longer blocks on the hosted agent loop before proceeding to its
// consume step (that coupling is what this task removes). Exercising the
// real `DBOS.startWorkflow` call requires a launched DBOS instance (repo
// policy: no DBOS mocks), so — same technique as the `retriesAllowed: false`
// regression above — this reads the real function body directly.
describe("startHostedHarness (T3: start-only, no getResult await)", () => {
  test("does not call handle.getResult()", () => {
    const src = readFileSync(
      join(import.meta.dir, "hosted-harness-workflow.ts"),
      "utf8",
    );
    const marker = "export async function startHostedHarness(";
    const idx = src.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const nextFnStart = src.indexOf("\nexport async function", idx + 1);
    const body = src.slice(idx, nextFnStart === -1 ? undefined : nextFnStart);
    expect(body).toContain("DBOS.startWorkflow(hostedHarnessWorkflow");
    expect(body).not.toContain("getResult()");
  });
});

describe("lostSandbox", () => {
  test("a run the dispatch client gave up on is a lost sandbox", () => {
    expect(lostSandbox(new SandboxUnreachableError("pod gone"))).toBe(true);
  });

  test("so is the plain Error a DBOS step replays it as", () => {
    const replayed = new Error(new SandboxUnreachableError("pod gone").message);
    expect(lostSandbox(replayed)).toBe(true);
  });

  test("a harness's own failure is not", () => {
    expect(lostSandbox(new Error("harness_crashed: boom"))).toBe(false);
    expect(lostSandbox(new RunSupersededError("taken over"))).toBe(false);
    expect(lostSandbox("[SANDBOX_UNREACHABLE] not an Error")).toBe(false);
  });
});
