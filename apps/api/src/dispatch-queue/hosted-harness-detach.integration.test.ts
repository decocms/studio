/**
 * A shutdown leaves a sandbox run going and the next attempt continues it, on a
 * real DBOS executor and real Postgres. The daemon is an in-process server
 * speaking the dispatch and detach wire; the Go daemon's half of that contract
 * is asserted in `packages/sandbox/daemon-e2e/daemon.dispatch.e2e.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sleep } from "@decocms/shared/std";
import type { UIMessageChunk } from "ai";
import { buildAgentSandboxUiStream } from "@/api/routes/decopilot/dispatch-run";
import type { StudioContext } from "@/core/studio-context";
import { buildDbosConfig } from "@/dbos/config";
import {
  __resetLeavingForTesting,
  dispatchToDaemon,
} from "@/harnesses/sandbox-dispatch-client";
import {
  type HostedHarnessInput,
  type HostedHarnessRuntime,
  hostedChildWorkflowId,
  leaveSandboxRuns,
  requeueLeftRuns,
  setHostedHarnessRuntime,
  startHostedHarness,
} from "./hosted-harness-workflow";
import { HOSTED_HARNESS_SANDBOXED_QUEUE } from "./queue-names";

/** One turn. A handoff after the 3rd chunk lands inside its text block. */
const TURN: UIMessageChunk[] = [
  { type: "start", messageId: "msg_1" },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "before " },
  { type: "text-delta", id: "t1", delta: "after" },
  { type: "text-end", id: "t1" },
  { type: "finish", finishReason: "stop" },
];

/**
 * A daemon with one run, whose harness stops at `gate` until `open()`. With
 * `boot`, the harness says nothing until that resolves.
 */
function fakeDaemon(opts: { detachRoute: boolean; boot?: Promise<void> }) {
  const encoder = new TextEncoder();
  const gate = Promise.withResolvers<void>();
  let harnessStarts = 0;
  let sink: ReadableStreamDefaultController<Uint8Array> | null = null;
  const pending: string[] = [];
  let finished = false;
  const emit = (frame: object) => {
    const line = `${JSON.stringify(frame)}\n`;
    if (sink) sink.enqueue(encoder.encode(line));
    else pending.push(line);
    if ("done" in frame) {
      sink?.close();
      sink = null;
    }
  };
  const runHarness = async () => {
    harnessStarts++;
    await opts.boot;
    for (const [i, chunk] of TURN.entries()) {
      if (i === 3) await gate.promise;
      emit({ chunks: [chunk] });
    }
    emit({ chunks: [], done: true });
    finished = true;
  };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/_sandbox/dispatch") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const line of pending.splice(0)) {
              controller.enqueue(encoder.encode(line));
            }
            if (finished) return controller.close();
            sink = controller;
            if (harnessStarts === 0) void runHarness();
          },
        });
        return new Response(body);
      }
      if (opts.detachRoute && pathname.endsWith("/detach")) {
        emit({
          chunks: [],
          done: true,
          error: { code: "detached", message: "" },
        });
        return new Response(null, { status: 204 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  return {
    server,
    open: () => gate.resolve(),
    harnessStarts: () => harnessStarts,
    provider: {
      renewTtl: async () => {},
      proxyDaemonRequest: (_handle: string, path: string, init: RequestInit) =>
        fetch(new URL(path, server.url), init),
    } as unknown as Parameters<typeof dispatchToDaemon>[0]["provider"],
  };
}

async function until(done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(25);
  }
}

describe("leaving a sandbox run at shutdown (real Postgres, real DBOS)", () => {
  const run = crypto.randomUUID().slice(0, 8);
  let daemon: ReturnType<typeof fakeDaemon>;

  beforeAll(async () => {
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl:
          process.env.DATABASE_URL ??
          "postgresql://postgres:postgres@localhost:5432/postgres",
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    await DBOS.registerQueue(HOSTED_HARNESS_SANDBOXED_QUEUE, {
      workerConcurrency: 4,
      priorityEnabled: true,
    });
  });

  afterAll(() => DBOS.shutdown());
  afterEach(() => {
    __resetLeavingForTesting();
    return daemon.server.stop(true);
  });

  /** Start the child; `log` is what the run's subject would hold. */
  async function startRun(name: string, streaming = true) {
    const log: { seq: number; chunk: UIMessageChunk }[] = [];
    const done: number[] = [];
    const attempts: { error?: unknown }[] = [];
    let ackedSeq = 0;
    const streamBuffer = {
      publishRawChunk: async (
        _id: string,
        chunk: UIMessageChunk,
        dedup: { seq: number },
      ) => {
        log.push({ seq: dedup.seq, chunk });
        return true;
      },
      publishDone: async (_id: string, _fence: string, seq: number) => {
        done.push(seq);
        return true;
      },
    } as unknown as NonNullable<HostedHarnessRuntime["deps"]["streamBuffer"]>;
    const input = {
      runId: `thrd_detach_${run}_${name}`,
      fenceToken: "fence",
      threadId: `thrd_detach_${run}_${name}`,
      request: {
        organizationId: "org",
        userId: "user",
        harnessId: "claude-code",
        // A task's own run never reopens its card, so no board is needed here.
        runMetadata: { taskBoardItemId: "card" },
      },
    } as unknown as HostedHarnessInput;
    setHostedHarnessRuntime({
      studioContextFactory: async () =>
        ({ metadata: {} }) as unknown as StudioContext,
      deps: { streamBuffer } as unknown as HostedHarnessRuntime["deps"],
      dispatchRunFn: async () => {
        const attempt: { error?: unknown } = {};
        attempts.push(attempt);
        const stream = buildAgentSandboxUiStream({
          runId: input.runId,
          fenceToken: input.fenceToken,
          streamBuffer,
          chunks: dispatchToDaemon({
            provider: daemon.provider,
            handle: "handle",
            harnessId: "claude-code",
            runId: `${input.runId}:${input.fenceToken}`,
            input: { workspace: { cwd: null } } as Parameters<
              typeof dispatchToDaemon
            >[0]["input"],
          }),
          startSeq: ackedSeq,
          initialAckSeq: ackedSeq,
          onPublished: (seq) => {
            ackedSeq = seq;
          },
          title: {
            currentThreadTitle: null,
            threadId: input.threadId,
            persistTitle: async () => {},
          },
          hooks: {},
        });
        try {
          await stream.getReader().read();
        } catch (error) {
          attempt.error = error;
          throw error;
        }
        return { taskId: input.runId };
      },
    });
    await startHostedHarness(input);
    if (streaming) await until(() => log.length === 3);
    const workflowID = hostedChildWorkflowId(input.runId, input.fenceToken);
    return {
      log,
      done,
      attempts,
      workflowID,
      status: async () => (await DBOS.getWorkflowStatus(workflowID))?.status,
    };
  }

  const expectWholeTurnOnce = (
    log: { seq: number; chunk: UIMessageChunk }[],
  ) => {
    expect(log.map((entry) => entry.chunk)).toEqual(TURN);
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(daemon.harnessStarts()).toBe(1);
  };

  it("the next attempt continues the same run, mid-text, with no gap or repeat", async () => {
    daemon = fakeDaemon({ detachRoute: true });
    const child = await startRun("new-daemon");

    expect(await leaveSandboxRuns()).toEqual([child.workflowID]);
    // Nothing is recorded: not a terminal on the stream, not a failed step.
    expect(child.done).toEqual([]);
    expect(await child.status()).toBe("PENDING");
    expect(await DBOS.listWorkflowSteps(child.workflowID)).toEqual([]);

    daemon.open(); // the harness works on with nobody attached
    __resetLeavingForTesting();
    await requeueLeftRuns([child.workflowID]);
    await until(async () => (await child.status()) === "SUCCESS");

    expectWholeTurnOnce(child.log);
    expect(child.done).toEqual([6]);
    expect(child.attempts).toHaveLength(2);
    expect(child.attempts[1]?.error).toBeUndefined();
  }, 30_000);

  it("a run stopped after it was left is not revived", async () => {
    daemon = fakeDaemon({ detachRoute: true });
    const child = await startRun("stopped");
    expect(await leaveSandboxRuns()).toContain(child.workflowID);

    await DBOS.cancelWorkflow(child.workflowID);
    await requeueLeftRuns([child.workflowID]);
    expect(await child.status()).toBe("CANCELLED");
  }, 30_000);

  it("a run not dispatched yet stays off the sandbox, and stays recoverable", async () => {
    daemon = fakeDaemon({ detachRoute: true });
    await leaveSandboxRuns();
    const child = await startRun("undispatched", false);

    await until(() => child.attempts[0]?.error !== undefined);
    expect(daemon.harnessStarts()).toBe(0);
    expect(child.done).toEqual([]);
    expect(await child.status()).toBe("PENDING");

    daemon.open();
    __resetLeavingForTesting();
    await requeueLeftRuns([child.workflowID]);
    await until(async () => (await child.status()) === "SUCCESS");
    expectWholeTurnOnce(child.log);
  }, 30_000);

  it("a run that starts streaming after the sweep leaves too, and stays recoverable", async () => {
    const boot = Promise.withResolvers<void>();
    daemon = fakeDaemon({ detachRoute: true, boot: boot.promise });
    const child = await startRun("late", false);
    await until(() => daemon.harnessStarts() === 1);
    expect(await leaveSandboxRuns()).not.toContain(child.workflowID);
    boot.resolve();

    await until(() => child.attempts[0]?.error !== undefined);
    expect(child.log[0]?.chunk.type).toBe("start");
    expect(await child.status()).toBe("PENDING");

    daemon.open();
    __resetLeavingForTesting();
    await requeueLeftRuns([child.workflowID]);
    await until(async () => (await child.status()) === "SUCCESS");
    expectWholeTurnOnce(child.log);
  }, 30_000);

  it("a daemon without the detach route keeps streaming here", async () => {
    daemon = fakeDaemon({ detachRoute: false });
    const child = await startRun("old-daemon");

    expect(await leaveSandboxRuns()).not.toContain(child.workflowID);
    daemon.open();
    await until(async () => (await child.status()) === "SUCCESS");

    expectWholeTurnOnce(child.log);
    expect(child.done).toEqual([6]);
    expect(child.attempts).toHaveLength(1);
  }, 30_000);
});
