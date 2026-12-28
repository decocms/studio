/**
 * `deliverToThread` against real Postgres and a real DBOS executor: what is
 * stored for a turn, and which thread-gate workflow it lands on, when the same
 * turn is delivered more than once.
 *
 * The thread-gate queue is not registered here, so enqueued gate workflows
 * stay ENQUEUED and nothing dispatches. Delivery into a working run is covered
 * end to end in `harnesses/live-messages.integration.test.ts` and the daemon
 * e2e; here only its fallback to the queue is.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { liveRunIdOf } from "@/harnesses/live-messages";
import type { StudioContext } from "@/core/studio-context";
import { buildDbosConfig } from "@/dbos/config";
import type { Thread } from "@/storage/types";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import {
  buildThreadTestContext,
  type ThreadTestEnv,
} from "@/tools/thread/test-helpers";
import { deliverToThread } from "./deliver-to-thread";
import { THREAD_GATE_QUEUE } from "./queue-names";
import type {
  SerializableDispatchRunInput,
  ThreadGateContext,
} from "./thread-gate-workflow";

type Message = {
  id: string;
  role: "user" | "assistant";
  parts: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
};

describe("deliverToThread (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let env: ThreadTestEnv;
  let ctx: StudioContext;
  let n = 0;
  // Ids of this run, so gate workflows left by earlier runs don't count.
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(async () => {
    env = await buildThreadTestContext();
    ctx = env.ctx;
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
  });

  afterAll(async () => {
    await DBOS.shutdown();
    await env.close();
  }, 60_000);

  async function newThread(
    overrides: Partial<Parameters<typeof ctx.storage.threads.create>[0]> = {},
  ): Promise<Thread> {
    const created = await ctx.storage.threads.create({
      id: `thrd_deliver_${run}_${++n}`,
      organization_id: env.orgId,
      created_by: env.userId,
      harness_id: "decopilot",
      branch: null,
      ...overrides,
    });
    return (await ctx.storage.threads.get(created.id)) as Thread;
  }

  const userMessage = (text: string, id = `msg_${run}_${++n}`): Message => ({
    id,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { created_at: new Date().toISOString() },
  });

  function requestFor(thread: Thread, message: Message) {
    return {
      messages: [message],
      models: { credentialId: "cred_test", thinking: { id: "model_test" } },
      agent: { id: "agent_test" },
      temperature: 0.5,
      toolApprovalLevel: "auto",
      mode: "default",
      organizationId: env.orgId,
      userId: env.userId,
      harnessId: "decopilot",
      taskId: thread.id,
    } as unknown as SerializableDispatchRunInput;
  }

  /** Deliver and record each message `buildRequest` was handed. */
  async function deliver(
    thread: Thread,
    message: Message,
    overrides: Partial<Parameters<typeof deliverToThread<Message>>[1]> = {},
  ) {
    const built: Message[] = [];
    const outcome = await deliverToThread<Message>(ctx, {
      organizationId: env.orgId,
      thread,
      message,
      mode: "queue",
      persist: "once",
      source: "background-tool",
      buildRequest: async (m) => {
        built.push(m);
        return requestFor(thread, m);
      },
      ...overrides,
    });
    return { outcome, built };
  }

  async function storedRows(threadId: string, messageId: string) {
    return env.database.db
      .selectFrom("thread_message_parts")
      .select(["kind", "payload", "metadata"])
      .where("thread_id", "=", threadId)
      .where("message_id", "=", messageId)
      .orderBy("seq")
      .execute();
  }

  function storedText(rows: Awaited<ReturnType<typeof storedRows>>) {
    return rows
      .filter((row) => row.kind === "text")
      .map((row) => {
        const payload =
          typeof row.payload === "string"
            ? JSON.parse(row.payload)
            : row.payload;
        return (payload as { text?: string }).text;
      });
  }

  async function gateWorkflows(threadId: string) {
    const workflows = await DBOS.listWorkflows({
      workflowName: "threadGateWorkflow",
    });
    return workflows.filter((w) => w.queuePartitionKey === threadId);
  }

  test("a user turn is stored and queued on its thread's gate, keyed by its id", async () => {
    const thread = await newThread();
    const message = userMessage("summarize the open issues");

    const { outcome, built } = await deliver(thread, message);

    expect(outcome).toMatchObject({
      delivery: "queued",
      workflowID: `thread-run:${thread.id}:${message.id}`,
    });
    expect(built.map((m) => m.id)).toEqual([message.id]);
    expect(storedText(await storedRows(thread.id, message.id))).toEqual([
      "summarize the open issues",
    ]);
    const gates = await gateWorkflows(thread.id);
    expect(gates.map((w) => w.workflowID)).toEqual([
      `thread-run:${thread.id}:${message.id}`,
    ]);
    expect(gates[0]?.queueName).toBe(THREAD_GATE_QUEUE);
  });

  test("a notify target rides the queued turn's gate workflow input", async () => {
    const thread = await newThread();
    const notify = {
      url: "https://hooks.example.com/run-done",
      encryptedSecret: "encrypted-example",
    };

    await deliver(thread, userMessage("ping me when done"), { notify });
    await deliver(thread, userMessage("no ping"));

    const inputs = (await gateWorkflows(thread.id)).map(
      (w) => (w.input as [ThreadGateContext] | undefined)?.[0]?.notify,
    );
    expect(inputs).toEqual([notify, undefined]);
  });

  test("a resent user turn keeps what was stored first and collapses onto the same gate workflow", async () => {
    const thread = await newThread();
    const first = userMessage("first wording");
    await deliver(thread, first);

    const { outcome } = await deliver(thread, {
      ...first,
      parts: [{ type: "text", text: "second wording" }],
    });

    expect(outcome).toMatchObject({
      delivery: "queued",
      workflowID: `thread-run:${thread.id}:${first.id}`,
    });
    expect(storedText(await storedRows(thread.id, first.id))).toEqual([
      "first wording",
    ]);
    expect(await gateWorkflows(thread.id)).toHaveLength(1);
  });

  test("what a queued turn adds is asked once; a resend is queued as it was stored", async () => {
    const thread = await newThread();
    const message = userMessage("words");
    let asked = 0;
    const whenQueued = async (m: Message): Promise<Message> => ({
      ...m,
      parts: [{ type: "text", text: `added ${++asked}` }, ...m.parts],
      metadata: { ...m.metadata, added: asked },
    });

    const first = await deliver(thread, message, { whenQueued });
    const again = await deliver(thread, message, { whenQueued });

    expect(asked).toBe(1);
    const stored = await storedRows(thread.id, message.id);
    expect(storedText(stored)).toEqual(["added 1", "words"]);
    expect(again.built).toEqual(first.built);
    expect(again.built[0]?.metadata?.added).toBe(1);
    expect(await gateWorkflows(thread.id)).toHaveLength(1);
  });

  test("an assistant continuation round replaces its snapshot and gets its own gate workflow", async () => {
    const thread = await newThread();
    const round = (text: string): Message => ({
      id: `msg_${run}_assistant`,
      role: "assistant",
      parts: [{ type: "text", text }],
    });

    const one = await deliver(thread, round("round one"));
    const two = await deliver(thread, round("round two"));

    expect(one.outcome.delivery).toBe("queued");
    expect(two.outcome.delivery).toBe("queued");
    if (one.outcome.delivery !== "queued" || two.outcome.delivery !== "queued")
      return;
    expect(one.outcome.workflowID).toMatch(
      new RegExp(`^thread-run:${thread.id}:[0-9a-f]{40}$`),
    );
    expect(two.outcome.workflowID).not.toBe(one.outcome.workflowID);
    expect(
      storedText(await storedRows(thread.id, `msg_${run}_assistant`)),
    ).toEqual(["round two"]);
    expect(await gateWorkflows(thread.id)).toHaveLength(2);
  });

  test('persist "always" with a caller workflow id rewrites the turn and enqueues it once', async () => {
    const thread = await newThread();
    const workflowID = `nudge-test:${run}:${thread.id}`;
    const message = userMessage("finish what you started", `nudge-${run}`);

    await deliver(thread, message, { persist: "always", workflowID });
    const again = await deliver(
      thread,
      { ...message, parts: [{ type: "text", text: "finish it, again" }] },
      { persist: "always", workflowID },
    );

    expect(again.outcome).toMatchObject({ delivery: "queued", workflowID });
    expect(storedText(await storedRows(thread.id, message.id))).toEqual([
      "finish it, again",
    ]);
    const gates = await gateWorkflows(thread.id);
    expect(gates.map((w) => w.workflowID)).toEqual([workflowID]);
  });

  test("live_or_queue: a working run that cannot be reached gets the turn queued, stored without a run", async () => {
    const agent = await ctx.storage.virtualMcps.create(env.orgId, env.userId, {
      title: "deliver-to-thread agent",
      connections: [],
      status: "active",
      pinned: false,
    });
    const thread = await newThread({
      virtual_mcp_id: agent.id,
      harness_id: "claude-code",
      status: "in_progress",
    });
    await ctx.storage.threads.setRunFence(thread.id, "fence-1");
    const message = userMessage("also update the changelog");

    const { outcome, built } = await deliver(thread, message, {
      mode: "live_or_queue",
      live: {
        userId: env.userId,
        agentId: agent.id,
        harnessId: "claude-code",
        runBranch: threadBranch(thread.id),
      },
    });

    expect(outcome).toMatchObject({
      delivery: "queued",
      workflowID: `thread-run:${thread.id}:${message.id}`,
    });
    expect(liveRunIdOf(built[0]?.metadata)).toBeNull();
    const rows = await storedRows(thread.id, message.id);
    expect(storedText(rows)).toEqual(["also update the changelog"]);
    expect(
      liveRunIdOf(rows.find((row) => row.kind === "finish")?.metadata),
    ).toBeNull();
    expect(await gateWorkflows(thread.id)).toHaveLength(1);
  });
});
