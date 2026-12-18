/**
 * Real-Postgres coverage for the answers Studio sends a founder: one per turn
 * of Dex's DM automation across replays, dead pods, refusals and timeouts,
 * none for a turn that isn't its own, and a failed run's notice only where no
 * answer went. The channel send is the one boundary replaced.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  it,
} from "bun:test";
import { sql } from "kysely";
import { PartEmitter } from "@/api/routes/decopilot/part-emitter";
import type { StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { SqlThreadMessagePartStorage } from "@/storage/thread-message-parts";
import { CHANNEL_BROKE, CHANNEL_REFUSED } from "@/tools/channels/refusal";
import { createDmAnswerer } from "./dm-answer";
import { DM_RUN_FAILED_TEXT, dmAnswerKey } from "./dm-channel";

const ORG = "org_1";
const DEX = "user_dex";
const CHAT = "5511999990000@s.whatsapp.net";
const FENCE = "fence-1";

describe("answers of Dex's DM automation (real Postgres)", () => {
  let database: StudioDatabase;
  let sent: string[];
  /** What the next sends throw, in order. */
  let failures: Error[];
  /** A text the channel refuses every time, and how often it was tried. */
  let refuses: string | null;
  let tries: number;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', now(), now())
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    sent = [];
    failures = [];
    refuses = null;
    tries = 0;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  /** A pod: what it holds in memory goes with it. */
  const pod = () =>
    createDmAnswerer({
      db: database.db,
      contextOf: async () => ({}) as StudioContext,
      send: async (_ctx, input) => {
        expect(input).toMatchObject({
          connection_id: "chan_v",
          tool: "send_message",
          arguments: { group_jid: CHAT },
        });
        tries++;
        if (input.arguments.text === refuses) throw new Error(CHANNEL_REFUSED);
        const failure = failures.shift();
        if (failure) throw failure;
        sent.push(String(input.arguments.text));
      },
      settleMs: 1,
      retryMs: 1,
    });

  /** The automation (or a look-alike of `createdBy`), and its thread. */
  const chat = async (createdBy = DEX) => {
    const automations = createAutomationsStorage(database.db);
    const segments = new ChannelSegmentsStorage(database.db);
    const thread = crypto.randomUUID();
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
      type: "channel_message",
      params: JSON.stringify({
        connection_ids: ["chan_v"],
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
        status: "completed",
        run_fence_token: FENCE,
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

    let clock = Date.now();
    /** A turn's message and the reply to it, as a run stores them. */
    const turn = async (turnId: string, parts: unknown[]) => {
      clock += 10_000;
      const emitter = (baseTimeMs: number) =>
        new PartEmitter({
          storage: new SqlThreadMessagePartStorage(database.db),
          orgId: ORG,
          threadId: thread,
          runId: thread,
          baseTimeMs,
        });
      await emitter(clock).emitRequestMessage({
        id: turnId,
        role: "user",
        parts: [{ type: "text", text: "oi" }],
      });
      await emitter(clock + 1_000).emitFinal({
        id: `msg-${turnId}`,
        role: "assistant",
        parts,
      });
      return { runId: thread, fenceToken: FENCE, turnId };
    };
    return { thread, triggerId: trigger.id, automations, turn };
  };

  const says = (text: string) => [{ type: "text", text }];
  const completed = { status: "completed" } as const;

  it("sends a turn's answer once, however often its end is told and by which pod", async () => {
    const { turn } = await chat();
    const run = await turn("chmsg-a", says("São 12."));
    const one = pod();
    await one.onRunEnded({ ...run, ...completed });
    await one.onRunEnded({ ...run, ...completed });
    await pod().onRunEnded({ ...run, ...completed });
    expect(sent).toEqual(["São 12."]);
    // The run's end told as failed after its answer went: no notice.
    await pod().onRunEnded({ ...run, status: "failed" });
    expect(sent).toEqual(["São 12."]);
    // The next turn has its own.
    await pod().onRunEnded({
      ...(await turn("chmsg-b", says("São 13."))),
      ...completed,
    });
    expect(sent).toEqual(["São 12.", "São 13."]);
  });

  it("sends the question a run stopped on", async () => {
    const { turn } = await chat();
    const run = await turn("chmsg-a", [
      {
        type: "tool-user_ask",
        toolCallId: "t-1",
        state: "input-available",
        input: { prompt: "Qual?", type: "choice", options: ["A", "B"] },
      },
    ]);
    await pod().onRunEnded({ ...run, status: "requires_action" });
    expect(sent).toEqual(["Qual?\n[opção] A\n[opção] B"]);
  });

  it("sends nothing for a run the worker posted, or an automation that isn't Dex's", async () => {
    const { turn } = await chat();
    const posted = await turn(crypto.randomUUID(), says("Publicado."));
    const other = await chat("user_1");
    const lookalike = await other.turn("chmsg-a", says("São 12."));
    for (const run of [posted, lookalike]) {
      for (const status of [
        "completed",
        "requires_action",
        "failed",
      ] as const) {
        const answerer = pod();
        answerer.onRunAnswer({ ...run, text: "Já volto." });
        await answerer.onRunEnded({ ...run, status });
      }
    }
    expect(sent).toEqual([]);
  });

  it("a failed run, or one its thread was settled as failed, keeps the notice", async () => {
    const { thread, turn } = await chat();
    const run = await turn("chmsg-a", says("metade da resp"));
    await pod().onRunEnded({ ...run, status: "failed" });
    await pod().onRunEnded({ ...run, status: "failed" });
    expect(sent).toEqual([DM_RUN_FAILED_TEXT]);

    const cancelled = await turn("chmsg-b", says("metade da resp"));
    await database.db
      .updateTable("threads")
      .set({ status: "failed" })
      .where("id", "=", thread)
      .execute();
    await pod().onRunEnded({ ...cancelled, ...completed });
    expect(sent).toEqual([DM_RUN_FAILED_TEXT, DM_RUN_FAILED_TEXT]);
  });

  it("sends in place of a pod that died after claiming, once; not after one that had sent", async () => {
    const { automations, triggerId, turn } = await chat();
    const died = await turn("chmsg-a", says("São 12."));
    await automations.claimTriggerFire(triggerId, dmAnswerKey("chmsg-a"));
    await Promise.all([
      pod().onRunEnded({ ...died, ...completed }),
      pod().onRunEnded({ ...died, ...completed }),
    ]);
    expect(sent).toEqual(["São 12."]);

    const done = await turn("chmsg-b", says("São 13."));
    await automations.claimTriggerFire(triggerId, dmAnswerKey("chmsg-b"));
    await automations.claimTriggerFire(
      triggerId,
      `${dmAnswerKey("chmsg-b")}:sent`,
    );
    await pod().onRunEnded({ ...done, ...completed });
    expect(sent).toEqual(["São 12."]);
  });

  it("tries a refused send again, and never one that may have gone out", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { turn } = await chat();
      failures = [new Error(CHANNEL_REFUSED)];
      await pod().onRunEnded({
        ...(await turn("chmsg-a", says("São 12."))),
        ...completed,
      });
      expect(sent).toEqual(["São 12."]);

      for (const [turnId, message] of [
        ["chmsg-b", "whatsapp didn't answer in time."],
        ["chmsg-c", CHANNEL_BROKE],
      ] as const) {
        failures = [new Error(message)];
        tries = 0;
        const run = await turn(turnId, says("São 13."));
        await pod().onRunEnded({ ...run, ...completed });
        await pod().onRunEnded({ ...run, ...completed });
        await pod().onRunEnded({ ...run, status: "failed" });
        expect(tries).toBe(1);
      }
      expect(sent).toEqual(["São 12."]);
    } finally {
      error.mockRestore();
    }
  });

  it("an answer refused every time ends in one failure notice, however often its end is told", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { automations, triggerId, turn } = await chat();
      refuses = "São 12.";
      const run = await turn("chmsg-a", says("São 12."));
      await pod().onRunEnded({ ...run, ...completed });
      expect(tries).toBeGreaterThan(3);
      expect(sent).toEqual([DM_RUN_FAILED_TEXT]);
      await pod().onRunEnded({ ...run, ...completed });
      await pod().onRunEnded({ ...run, status: "failed" });
      expect(sent).toEqual([DM_RUN_FAILED_TEXT]);

      // Two pods at once: only the one that took over tells, once.
      const both = await turn("chmsg-b", says("São 12."));
      await Promise.all([
        pod().onRunEnded({ ...both, ...completed }),
        pod().onRunEnded({ ...both, ...completed }),
      ]);
      expect(sent).toEqual([DM_RUN_FAILED_TEXT, DM_RUN_FAILED_TEXT]);

      // Refused here, but another pod is sending it in this one's place.
      const taken = await turn("chmsg-c", says("São 12."));
      await automations.claimTriggerFire(
        triggerId,
        `${dmAnswerKey("chmsg-c")}:again`,
      );
      await pod().onRunEnded({ ...taken, ...completed });
      await pod().onRunEnded({ ...taken, status: "failed" });
      expect(sent).toEqual([DM_RUN_FAILED_TEXT, DM_RUN_FAILED_TEXT]);
    } finally {
      error.mockRestore();
    }
  });

  it("a refusal after part of a long answer went gives no notice", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { turn } = await chat();
      refuses = "b".repeat(3_000);
      const run = await turn(
        "chmsg-a",
        says(`${"a".repeat(3_000)}\n\n${refuses}`),
      );
      await pod().onRunEnded({ ...run, ...completed });
      await pod().onRunEnded({ ...run, ...completed });
      expect(sent).toEqual(["a".repeat(3_000)]);
    } finally {
      error.mockRestore();
    }
  });

  it("a turn the run goes on from is answered at once, and not again at the end", async () => {
    const { turn } = await chat();
    const run = await turn("chmsg-a", [
      ...says("Estou gerando o banner agora."),
      ...says("Pronto."),
    ]);
    const answerer = pod();
    const text = "Estou gerando o banner agora.";
    answerer.onRunAnswer({ ...run, text });
    answerer.onRunAnswer({ ...run, text });
    answerer.onRunAnswer({ ...run, text: "[sem-dados]" });
    await answerer.onRunEnded({ ...run, ...completed });
    expect(sent).toEqual([text, "Pronto."]);
    // The stream projected again by another pod.
    const again = pod();
    again.onRunAnswer({ ...run, text });
    await again.onRunEnded({ ...run, ...completed });
    expect(sent).toEqual([text, "Pronto."]);
  });

  it("a long answer goes in order, each piece once", async () => {
    const { turn } = await chat();
    const long = Array.from({ length: 900 }, (_, i) => `palavra${i}`).join(" ");
    const run = await turn("chmsg-a", says(long));
    await pod().onRunEnded({ ...run, ...completed });
    await pod().onRunEnded({ ...run, ...completed });
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.join(" ")).toBe(long);
  });
});
