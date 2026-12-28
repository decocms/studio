/**
 * A failed turn of Dex's DM automation run again, against real Postgres and a
 * real DBOS executor. The thread gate is the one boundary replaced: a re-run
 * is a stand-in gate that ends the thread as each test scripts it, and the
 * turn's original gate is a stand-in holding the request it dispatched.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sql } from "kysely";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { buildDbosConfig } from "@/dbos/config";
import { DM_TURN_RETRIES_QUEUE } from "@/dispatch-queue/queue-names";
import type { ThreadGateContext } from "@/dispatch-queue/thread-gate-workflow";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import {
  DM_TURN_MAX_ATTEMPTS,
  type DmTurnRetryInput,
  dmTurnRetryWorkflowId,
  nextDmTurnRetry,
  registerDmTurnRetryWorkflow,
  retryDmTurn,
  setDmTurnRetryRuntime,
} from "./dm-turn-retry";

const ORG = "org_1";
const DEX = "user_dex";
const CHAT = "5511999990000@s.whatsapp.net";

/** How a stand-in re-run ends the thread: a status and its failure kind,
 *  or a throw (a run that failed before it started). */
type Ending =
  | { status: "completed" }
  | { status: "failed"; kind: string }
  | { throws: string };

/** What each thread's next re-runs end on, in order; past the script, the
 *  last again. */
const script = new Map<string, Ending[]>();
let database: StudioDatabase;

const standInRerun = DBOS.registerWorkflow(
  async (threadId: string): Promise<{ taskId: string }> => {
    const queue = script.get(threadId) ?? [];
    const ending = (queue.length > 1 ? queue.shift() : queue[0]) ?? {
      status: "completed",
    };
    if ("throws" in ending) throw new Error(ending.throws);
    await DBOS.runStep(
      async () => {
        await database.db
          .updateTable("threads")
          .set({
            status: ending.status,
            failure_kind: ending.status === "failed" ? ending.kind : null,
          })
          .where("id", "=", threadId)
          .execute();
      },
      { name: "endThread" },
    );
    return { taskId: threadId };
  },
  { name: "testDmRerunGate" },
);

const standInGate = DBOS.registerWorkflow(
  async (ctx: ThreadGateContext) => ({ taskId: ctx.threadId }),
  { name: "testDmTurnGate" },
);

/** A run's terminal hook: inside a DBOS step, as the projector's is. */
const terminalHook = DBOS.registerWorkflow(
  async (input: DmTurnRetryInput) => {
    await DBOS.runStep(() => retryDmTurn(input), { name: "onRunEnded" });
  },
  { name: "testDmTerminalHook" },
);

registerDmTurnRetryWorkflow();

describe("a failed DM turn run again (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  /** Each re-run's gate id and the request it was given. */
  let reruns: { workflowID: string; ctx: ThreadGateContext }[];

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', now(), now())
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    await DBOS.registerQueue(DM_TURN_RETRIES_QUEUE);
    setDmTurnRetryRuntime({
      db: database.db,
      systemDatabaseUrl: databaseUrl,
      backoff: { baseMs: 10, capMs: 20 },
      rerun: async (ctx, workflowID) => {
        reruns.push({ workflowID, ctx });
        await DBOS.startWorkflow(standInRerun, { workflowID })(ctx.threadId);
      },
    });
  });

  beforeEach(() => {
    reruns = [];
  });

  afterAll(async () => {
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  }, 60_000);

  /** Dex's DM automation (or a look-alike of `createdBy`), its thread ended
   *  failed with `kind`, and the gate of its turn `turnId`. */
  const failedTurn = async ({
    kind = "sandbox_unreachable",
    createdBy = DEX,
  }: {
    kind?: string | null;
    createdBy?: string;
  } = {}) => {
    const automations = createAutomationsStorage(database.db);
    const segments = new ChannelSegmentsStorage(database.db);
    const thread = crypto.randomUUID();
    const turnId = `chmsg-${crypto.randomUUID()}`;
    const automation = await automations.create({
      organization_id: ORG,
      name: "Dex on WhatsApp",
      active: true,
      created_by: createdBy,
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const trigger = await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: "chan_v",
      event_type: "message",
      params: JSON.stringify({
        conversation: true,
        conversation_ids: [CHAT],
        thread_id: thread,
        segmentation: { idle_gap_s: null },
      }),
    });
    const now = new Date().toISOString();
    await database.db
      .insertInto("threads")
      .values({
        id: thread,
        organization_id: ORG,
        title: "WhatsApp",
        description: null,
        status: kind ? "failed" : "in_progress",
        failure_kind: kind,
        run_fence_token: "fence-1",
        virtual_mcp_id: "vir_org_1",
        hidden: false,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        updated_by: null,
      })
      .execute();
    const placed = await segments.place(
      {
        native_threads: true,
        follow_replies: true,
        idle_gap_s: null,
        scope: "conversation",
      },
      {
        organizationId: ORG,
        automationId: automation.id,
        triggerId: trigger.id,
        connectionId: "chan_v",
        conversationId: CHAT,
        messageId: "m-1",
        authorId: "p-1",
        ts: new Date(),
        threadId: null,
        replyTo: null,
        topLevelThreads: false,
      },
    );
    if (!placed.placed) throw new Error(`not placed: ${placed.why}`);
    await segments.bindThread(placed.segmentId, thread);
    const gate = (id: string) =>
      DBOS.startWorkflow(standInGate, {
        workflowID: `thread-run:${thread}:${id}`,
      })({
        threadId: thread,
        source: "automation",
        request: {
          taskId: thread,
          runFenceToken: "fence-1",
          messages: [{ id, role: "user", parts: [] }],
        },
      } as unknown as ThreadGateContext).then((h) => h.getResult());
    await gate(turnId);
    const input: DmTurnRetryInput = {
      organizationId: ORG,
      threadId: thread,
      turnId,
    };
    /** Until the turn's retry ends; its workflow's status. */
    const settled = async () => {
      const id = dmTurnRetryWorkflowId(thread, turnId);
      await DBOS.retrieveWorkflow(id).getResult();
      return (await DBOS.getWorkflowStatus(id))?.status;
    };
    const status = () =>
      database.db
        .selectFrom("threads")
        .select("status")
        .where("id", "=", thread)
        .executeTakeFirstOrThrow()
        .then((t) => t.status);
    return { thread, turnId, input, gate, settled, status };
  };

  it("runs a turn whose sandbox went away again until it is answered, once however often it is asked", async () => {
    const turn = await failedTurn();
    script.set(turn.thread, [
      { status: "failed", kind: "sandbox_unreachable" },
      { status: "completed" },
    ]);
    // Asked from the run's terminal hook, inside a step, and again by a
    // later failure of the same turn while its retry goes on.
    await DBOS.startWorkflow(terminalHook)(turn.input).then((h) =>
      h.getResult(),
    );
    await retryDmTurn(turn.input);
    expect(await turn.settled()).toBe("SUCCESS");
    expect(await turn.status()).toBe("completed");
    expect(reruns.map((r) => r.workflowID)).toEqual([
      `thread-run:${turn.thread}:${turn.turnId}:retry-1`,
      `thread-run:${turn.thread}:${turn.turnId}:retry-2`,
    ]);
    // The turn's own request, for the gate to mint a fresh fence for.
    expect(reruns[0]?.ctx.request).toEqual({
      taskId: turn.thread,
      messages: [{ id: turn.turnId, role: "user", parts: [] }],
    } as unknown as ThreadGateContext["request"]);
    // Asked once it ended: nothing more.
    await retryDmTurn(turn.input);
    expect(await turn.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(2);
  }, 30_000);

  it("stops after its last re-run, the founder told nothing", async () => {
    const turn = await failedTurn({ kind: "stall" });
    script.set(turn.thread, [{ status: "failed", kind: "stall" }]);
    await retryDmTurn(turn.input);
    expect(await turn.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(DM_TURN_MAX_ATTEMPTS);
    expect(await turn.status()).toBe("failed");
  }, 30_000);

  it("doesn't run again a failure that would recur, or stops when a re-run meets one", async () => {
    for (const kind of ["credits", "plan_auth", "cancelled", "error"]) {
      const turn = await failedTurn({ kind });
      await retryDmTurn(turn.input);
      expect(await turn.settled()).toBe("SUCCESS");
    }
    expect(reruns).toEqual([]);

    const turn = await failedTurn();
    script.set(turn.thread, [{ status: "failed", kind: "credits" }]);
    await retryDmTurn(turn.input);
    expect(await turn.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(1);
  }, 30_000);

  it("a run that failed before it started goes by its error; a re-run that does is read the same way", async () => {
    // Nothing on the thread says it failed.
    const turn = await failedTurn({ kind: null });
    script.set(turn.thread, [
      { throws: "Sandbox did not become ready within 180 seconds" },
      { status: "completed" },
    ]);
    await retryDmTurn({
      ...turn.input,
      failure: { kind: "error", errorText: "sandbox claim failed" },
    });
    expect(await turn.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(2);
    expect(await turn.status()).toBe("completed");

    const membership = await failedTurn({ kind: null });
    await retryDmTurn({
      ...membership.input,
      failure: {
        kind: "error",
        errorText: "user membership lost mid-dispatch",
      },
    });
    expect(await membership.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(2);
  }, 30_000);

  it("leaves the turn when its thread went on to a newer founder turn, or isn't Dex's DM", async () => {
    const turn = await failedTurn();
    await turn.gate(`chmsg-${crypto.randomUUID()}`);
    await retryDmTurn(turn.input);
    expect(await turn.settled()).toBe("SUCCESS");

    const lookalike = await failedTurn({ createdBy: "user_1" });
    await retryDmTurn(lookalike.input);
    expect(await lookalike.settled()).toBe("SUCCESS");

    // A thread no longer failed (answered, or a newer run working).
    const answered = await failedTurn({ kind: null });
    await retryDmTurn(answered.input);
    expect(await answered.settled()).toBe("SUCCESS");
    expect(reruns).toEqual([]);

    // A run the worker posted on the thread since (an event) doesn't answer
    // the founder: the turn still runs again.
    const posted = await failedTurn();
    script.set(posted.thread, [{ status: "completed" }]);
    await posted.gate(`msg_event-${crypto.randomUUID()}`);
    await retryDmTurn(posted.input);
    expect(await posted.settled()).toBe("SUCCESS");
    expect(reruns).toHaveLength(1);
  }, 30_000);
});

describe("nextDmTurnRetry", () => {
  const backoff = { baseMs: 1_000, capMs: 4_000 };

  it("waits longer each time, up to the cap, and stops after the last re-run", () => {
    const failure = { kind: "sandbox_unreachable" };
    const waits = [0, 1, 2, 3].map((n) => nextDmTurnRetry(failure, n, backoff));
    for (const [n, wait] of waits.entries()) {
      const full = Math.min(4_000, 1_000 * 2 ** n);
      if (!("waitMs" in wait)) throw new Error(`stopped at ${n}`);
      expect(wait.waitMs).toBeGreaterThanOrEqual(full / 2);
      expect(wait.waitMs).toBeLessThanOrEqual(full);
    }
    expect(nextDmTurnRetry(failure, DM_TURN_MAX_ATTEMPTS, backoff)).toEqual({
      stop: "exhausted",
    });
  });

  it("never runs again a failure that would recur", () => {
    for (const failure of [
      { kind: "credits" },
      { kind: "plan_auth" },
      { kind: "cancelled" },
      { kind: "error", errorText: "Agent not found" },
      { kind: null },
    ]) {
      expect(nextDmTurnRetry(failure, 0, backoff)).toEqual({
        stop: "not_transient",
      });
    }
  });
});
