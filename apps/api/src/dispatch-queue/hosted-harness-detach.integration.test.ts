/**
 * A shutdown leaves a sandbox run going and the next attempt continues it, on a
 * real DBOS executor and real Postgres. The daemon is an in-process server
 * speaking the dispatch and detach wire; the Go daemon's half of that contract
 * is asserted in `packages/sandbox/daemon-e2e/daemon.dispatch.e2e.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sleep } from "@decocms/shared/std";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { buildAgentSandboxUiStream } from "@/api/routes/decopilot/dispatch-run";
import { projectChunks } from "@/api/routes/decopilot/project-chunks";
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

/** One turn with every kind of block a handoff can land inside. */
const TURN: UIMessageChunk[] = [
  { type: "start", messageId: "msg_1" },
  { type: "start-step" },
  { type: "reasoning-start", id: "r1" },
  { type: "reasoning-delta", id: "r1", delta: "think " },
  { type: "reasoning-delta", id: "r1", delta: "more" },
  { type: "reasoning-end", id: "r1" },
  { type: "tool-input-start", toolCallId: "c1", toolName: "bash" },
  { type: "tool-input-delta", toolCallId: "c1", inputTextDelta: '{"command"' },
  { type: "tool-input-delta", toolCallId: "c1", inputTextDelta: ':"ls"}' },
  {
    type: "tool-input-available",
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "ls" },
  },
  { type: "tool-output-available", toolCallId: "c1", output: "a.txt" },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "before " },
  { type: "text-delta", id: "t1", delta: "after" },
  { type: "text-end", id: "t1" },
  { type: "finish-step" },
  { type: "finish", finishReason: "stop" },
];

/** How many chunks are out when the handoff lands. */
const CUTS = {
  "mid-reasoning": 4,
  "mid-tool-input": 8,
  "between a tool call and its output": 10,
  "mid-text": 13,
};

/**
 * A daemon with one run, whose harness stops after `cut` chunks until `open()`.
 * With `boot`, the harness says nothing until that resolves. A dispatch that
 * finds another client attached waits for it to leave, then takes the run over.
 */
function fakeDaemon(opts: {
  detachRoute: boolean;
  boot?: Promise<void>;
  cut?: number;
}) {
  const encoder = new TextEncoder();
  const gate = Promise.withResolvers<void>();
  let harnessStarts = 0;
  let dispatches = 0;
  let detached = false;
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
    const self = ++harnessStarts;
    await opts.boot;
    for (const [i, chunk] of TURN.entries()) {
      if (i === (opts.cut ?? CUTS["mid-text"])) await gate.promise;
      if (self !== harnessStarts) return;
      emit({ chunks: [chunk] });
    }
    emit({ chunks: [], done: true });
    finished = true;
  };
  const end = (code: string) =>
    emit({ chunks: [], done: true, error: { code, message: "" } });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/_sandbox/dispatch") {
        dispatches++;
        const grace = Date.now() + 1_000;
        while (sink && Date.now() < grace) await sleep(10);
        const takeover = sink !== null;
        if (takeover) end("superseded");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const line of pending.splice(0)) {
              controller.enqueue(encoder.encode(line));
            }
            if (finished) return controller.close();
            sink = controller;
            if (harnessStarts === 0 || takeover) void runHarness();
          },
        });
        return new Response(body);
      }
      if (opts.detachRoute && pathname.endsWith("/detach")) {
        end("detached");
        detached = true;
        return new Response(null, { status: 204 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  return {
    server,
    open: () => gate.resolve(),
    harnessStarts: () => harnessStarts,
    dispatches: () => dispatches,
    detached: () => detached,
    provider: {
      renewTtl: async () => {},
      proxyDaemonRequest: (_handle: string, path: string, init: RequestInit) =>
        fetch(new URL(path, server.url), init),
    } as unknown as Parameters<typeof dispatchToDaemon>[0]["provider"],
  };
}

type Log = { seq: number; chunk: UIMessageChunk }[];

const streamOf = (log: Log) =>
  new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const { chunk } of log) controller.enqueue(chunk);
      controller.close();
    },
  });

/** The message a browser tailing the run's subject ends up showing. */
async function browserParts(log: Log) {
  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({
    stream: streamOf(log),
    terminateOnError: true,
  })) {
    message = next;
  }
  return message?.parts;
}

/** The message the projector stores from the same subject. */
async function storedParts(log: Log) {
  let parts: UIMessage["parts"] | undefined;
  const { failed } = await projectChunks({
    chunkStream: streamOf(log),
    persistence: {
      emitStepParts: async () => {},
      emitFinal: async (message) => {
        parts = message.parts as UIMessage["parts"];
      },
      emitError: async (_id, text) => {
        throw new Error(text);
      },
    },
  });
  expect(failed).toBe(false);
  return parts;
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

  afterAll(() => DBOS.shutdown(), 60_000);
  afterEach(() => {
    __resetLeavingForTesting();
    return daemon.server.stop(true);
  });

  /**
   * Start the child; `log` is what the run's subject would hold. Publishing the
   * chunk numbered `slowSeq` takes a while.
   */
  async function startRun(name: string, streaming = true, slowSeq?: number) {
    const log: Log = [];
    const done: number[] = [];
    const attempts: { error?: unknown }[] = [];
    let ackedSeq = 0;
    const streamBuffer = {
      publishRawChunk: async (
        _id: string,
        chunk: UIMessageChunk,
        dedup: { seq: number },
      ) => {
        if (dedup.seq === slowSeq) await sleep(300);
        // JetStream acks a seq it already has, and drops the chunk.
        if (!log.some((entry) => entry.seq === dedup.seq)) {
          log.push({ seq: dedup.seq, chunk });
        }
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
    const dispatchRun = async () => {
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
        readAckedSeq: async () => ackedSeq,
        onPublished: (seq) => {
          ackedSeq = Math.max(ackedSeq, seq);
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
    };
    setHostedHarnessRuntime({
      studioContextFactory: async () =>
        ({ metadata: {} }) as unknown as StudioContext,
      deps: { streamBuffer } as unknown as HostedHarnessRuntime["deps"],
      dispatchRunFn: dispatchRun,
    });
    await startHostedHarness(input);
    if (streaming) await until(() => log.length === CUTS["mid-text"]);
    const workflowID = hostedChildWorkflowId(input.runId, input.fenceToken);
    return {
      log,
      done,
      attempts,
      workflowID,
      /** What another worker runs when it recovers the workflow. */
      dispatchRun,
      status: async () => (await DBOS.getWorkflowStatus(workflowID))?.status,
    };
  }

  const expectWholeTurnOnce = async (log: Log) => {
    expect(log.map((entry) => entry.chunk)).toEqual(TURN);
    expect(log.map((entry) => entry.seq)).toEqual(TURN.map((_, i) => i + 1));
    expect(daemon.harnessStarts()).toBe(1);
    const whole = TURN.map((chunk, i) => ({ seq: i + 1, chunk }));
    expect(await browserParts(log)).toEqual(await browserParts(whole));
    expect(await storedParts(log)).toEqual(await storedParts(whole));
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

    await expectWholeTurnOnce(child.log);
    expect(child.done).toEqual([TURN.length]);
    expect(child.attempts).toHaveLength(2);
    expect(child.attempts[1]?.error).toBeUndefined();
  }, 30_000);

  it.each(Object.entries(CUTS))(
    "an attempt that was already waiting when the run left continues it, %s",
    async (_name, cut) => {
      const boot = Promise.withResolvers<void>();
      daemon = fakeDaemon({ detachRoute: true, boot: boot.promise, cut });
      const child = await startRun(`waiting-${cut}`, false, cut);
      await until(() => daemon.harnessStarts() === 1);
      // Another worker recovers the run while this one still streams it.
      const recovered = child.dispatchRun();
      await until(() => daemon.dispatches() === 2);
      await leaveSandboxRuns();
      boot.resolve();
      await until(daemon.detached);

      // The new attempt gets its first chunk while the one that left is still
      // publishing its last.
      __resetLeavingForTesting();
      daemon.open();
      await recovered;
      await expectWholeTurnOnce(child.log);
      expect(child.done).toEqual([TURN.length]);
      await DBOS.cancelWorkflow(child.workflowID);
    },
    30_000,
  );

  it("a daemon without the detach route restarts the turn after what was already streamed", async () => {
    const boot = Promise.withResolvers<void>();
    daemon = fakeDaemon({ detachRoute: false, boot: boot.promise });
    const child = await startRun("taken-over", false);
    await until(() => daemon.harnessStarts() === 1);
    const recovered = child.dispatchRun();
    await until(() => daemon.dispatches() === 2);
    boot.resolve();
    await until(() => daemon.harnessStarts() === 2);
    daemon.open();
    await recovered;

    // The message keeps the id it was opened with: one `start`.
    expect(child.log.map((entry) => entry.chunk)).toEqual([
      ...TURN.slice(0, CUTS["mid-text"]),
      ...TURN.slice(1),
    ]);
    expect(child.done).toEqual([child.log.length]);
    expect(await browserParts(child.log)).toEqual(await storedParts(child.log));
  }, 30_000);

  it("a run stopped after it was left is not revived", async () => {
    daemon = fakeDaemon({ detachRoute: true });
    const child = await startRun("stopped");
    // It waits for as many runs as it detached, and here the ones earlier
    // tests left count too, so it can return before this one is in the list.
    const left = await leaveSandboxRuns();
    await until(() => left.includes(child.workflowID));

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
    await expectWholeTurnOnce(child.log);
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
    await expectWholeTurnOnce(child.log);
  }, 30_000);

  it("a daemon without the detach route keeps streaming here", async () => {
    daemon = fakeDaemon({ detachRoute: false });
    const child = await startRun("old-daemon");

    expect(await leaveSandboxRuns()).not.toContain(child.workflowID);
    daemon.open();
    await until(async () => (await child.status()) === "SUCCESS");

    await expectWholeTurnOnce(child.log);
    expect(child.done).toEqual([TURN.length]);
    expect(child.attempts).toHaveLength(1);
  }, 30_000);
});
