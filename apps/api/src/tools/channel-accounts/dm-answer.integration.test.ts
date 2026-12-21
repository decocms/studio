/**
 * Real-Postgres coverage for what Studio does in a founder's chat with Dex's
 * DM automation: "typing…" while a run works, and a failed run's notice. It
 * never sends Dex's text: Dex speaks with its tools. The channels worker is
 * the one boundary replaced.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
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
import { createDmAnswerer } from "./dm-answer";
import { DM_RUN_FAILED_TEXT } from "./dm-channel";

const ORG = "org_1";
const DEX = "user_dex";
const CHAT = "5511999990000@s.whatsapp.net";
const FENCE = "fence-1";

describe("Dex's DM automation, Studio's part (real Postgres)", () => {
  let database: StudioDatabase;
  let sent: string[];
  /** The keys the worker sent. */
  let keys: Set<string>;
  /** Where "typing…" was shown: the chat and the message. */
  let typed: [string, string][];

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
    keys = new Set();
    typed = [];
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
        // The worker sends once per key.
        const key = String(input.arguments.idempotency_key);
        if (!keys.has(key)) sent.push(String(input.arguments.text));
        keys.add(key);
        return { result: { id: 1, status: "sent" } };
      },
      showTyping: async (to, messageId) => {
        typed.push([to, messageId]);
      },
      takesKey: async () => true,
      retryMs: 1,
      retryForMs: 300,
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
    /** The founder writes again, in the same conversation. */
    const writes = (messageId: string) =>
      database.db
        .insertInto("channel_segment_messages")
        .values({
          segment_id: placed.segmentId,
          connection_id: "chan_v",
          conversation_id: CHAT,
          message_id: messageId,
          ts: new Date(),
          created_at: new Date(Date.now() + 1_000),
        })
        .execute();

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
    return { thread, triggerId: trigger.id, automations, turn, writes };
  };

  const says = (text: string) => [{ type: "text", text }];
  const completed = { status: "completed" } as const;

  it("a turn that ends sends nothing: Dex speaks with its tools", async () => {
    const { turn } = await chat();
    const run = await turn("chmsg-a", says("Waiting for the build."));
    await pod().onRunEnded({ ...run, ...completed });
    const asked = await turn("chmsg-b", [
      {
        type: "tool-user_ask",
        toolCallId: "t-1",
        state: "input-available",
        input: { prompt: "Qual?", type: "choice", options: ["A", "B"] },
      },
    ]);
    await pod().onRunEnded({ ...asked, status: "requires_action" });
    const silent = await turn("chmsg-c", []);
    await pod().onRunEnded({ ...silent, ...completed });
    expect(sent).toEqual([]);
  });

  it("no notice for a failed run the worker posted, or an automation that isn't Dex's", async () => {
    const { turn } = await chat();
    const posted = await turn(crypto.randomUUID(), says("Publicado."));
    const other = await chat("user_1");
    const lookalike = await other.turn("chmsg-a", says("São 12."));
    for (const run of [posted, lookalike]) {
      await pod().onRunEnded({ ...run, status: "failed" });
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

  it("a working turn shows typing on the newest message it took, and only in Dex's DM", async () => {
    const { turn, writes } = await chat();
    const run = await turn("chmsg-a", []);
    await pod().onRunProgress(run);
    await writes("m-2");
    await pod().onRunProgress(run);
    expect(typed).toEqual([
      [CHAT, "m-1"],
      [CHAT, "m-2"],
    ]);
    // A run the worker posted on the thread is the worker's to show.
    await pod().onRunProgress({ ...run, turnId: "msg_event" });
    const other = await chat("user_1");
    await pod().onRunProgress(await other.turn("chmsg-b", []));
    expect(typed).toHaveLength(2);
  });
});
