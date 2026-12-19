/**
 * Real-Postgres coverage for the answers Studio sends a founder: one per turn
 * of Dex's DM automation across replays, dead pods, refusals, 5xx and
 * timeouts, none for a turn that isn't its own, and a failed run's notice only
 * where no answer went. The channels worker is the one boundary replaced, by
 * one that sends once per `idempotency_key`, or ignores it (`takesKey`).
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
  /** The keys the worker sent. */
  let keys: Set<string>;
  let takesKey: () => Promise<boolean>;
  /** What becomes of the next sends, in order: the message `went` or not
   *  before the error, or the worker doesn't know yet (`sending`). */
  let failures: ({ error: Error; went?: true } | "sending")[];
  /** A text that fails every time, and how often it was tried. */
  let fails: { text: string; error: Error } | null;
  let tries: number;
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
    takesKey = async () => true;
    failures = [];
    fails = null;
    tries = 0;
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
        tries++;
        const text = String(input.arguments.text);
        const key = input.arguments.idempotency_key;
        expect(typeof key).toBe((await takesKey()) ? "string" : "undefined");
        if (text === fails?.text) throw fails.error;
        const took = () => {
          if (typeof key === "string" && keys.has(key)) return;
          if (typeof key === "string") keys.add(key);
          sent.push(text);
        };
        const failure = failures.shift();
        if (failure === "sending") return { result: { status: "sending" } };
        if (!failure || failure.went) took();
        if (failure) throw failure.error;
        return { result: { id: 1, status: "sent" } };
      },
      showTyping: async (to, messageId) => {
        typed.push([to, messageId]);
      },
      takesKey: () => takesKey(),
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

    // However many died before it.
    const twice = await turn("chmsg-c", says("São 14."));
    for (const claim of ["", ":again", ":again2"]) {
      await automations.claimTriggerFire(
        triggerId,
        `${dmAnswerKey("chmsg-c")}${claim}`,
      );
    }
    await pod().onRunEnded({ ...twice, ...completed });
    expect(sent).toEqual(["São 12.", "São 14."]);
  });

  it("a pod that died after the channel took the message: the next sends with the same key, and it goes once", async () => {
    const { automations, triggerId, turn } = await chat();
    const run = await turn("chmsg-a", says("São 12."));
    await automations.claimTriggerFire(triggerId, dmAnswerKey("chmsg-a"));
    keys.add(dmAnswerKey("chmsg-a"));
    await pod().onRunEnded({ ...run, ...completed });
    await pod().onRunEnded({ ...run, status: "failed" });
    expect(tries).toBe(1);
    expect(sent).toEqual([]);
  });

  it("a 5xx, a timeout or a worker that doesn't know yet is tried again: one message, no notice", async () => {
    const { turn } = await chat();
    const broke = new Error(CHANNEL_BROKE);
    const late = new Error("whatsapp didn't answer in time.");
    for (const [turnId, first] of [
      ["chmsg-a", [{ error: broke }, { error: late }]],
      ["chmsg-b", [{ error: broke, went: true }, { error: broke }]],
      ["chmsg-c", [{ error: late, went: true }]],
      ["chmsg-d", ["sending", "sending"]],
    ] as [string, typeof failures][]) {
      sent = [];
      failures = [...first];
      tries = 0;
      const run = await turn(turnId, says("São 12."));
      await pod().onRunEnded({ ...run, ...completed });
      await pod().onRunEnded({ ...run, status: "failed" });
      expect(tries).toBe(first.length + 1);
      expect(sent).toEqual(["São 12."]);
    }
  });

  it("a worker that can't be asked whether it takes the key is asked again before anything is sent", async () => {
    const { turn } = await chat();
    let asked = 0;
    const run = await turn("chmsg-a", says("São 12."));
    const answerer = pod();
    takesKey = async () => {
      if (++asked < 3) throw new Error("unreachable");
      return true;
    };
    await answerer.onRunEnded({ ...run, ...completed });
    expect(tries).toBe(1);
    expect(sent).toEqual(["São 12."]);
  });

  it("on a worker that ignores the key, a refused send is tried again, and never one that may have gone out", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      takesKey = async () => false;
      const { automations, triggerId, turn } = await chat();
      failures = [{ error: new Error(CHANNEL_REFUSED) }];
      await pod().onRunEnded({
        ...(await turn("chmsg-a", says("São 12."))),
        ...completed,
      });
      expect(sent).toEqual(["São 12."]);

      for (const [turnId, message] of [
        ["chmsg-b", "whatsapp didn't answer in time."],
        ["chmsg-c", CHANNEL_BROKE],
      ] as const) {
        failures = [{ error: new Error(message) }];
        tries = 0;
        const run = await turn(turnId, says("São 13."));
        await pod().onRunEnded({ ...run, ...completed });
        await pod().onRunEnded({ ...run, ...completed });
        await pod().onRunEnded({ ...run, status: "failed" });
        expect(tries).toBe(1);
      }
      // Nor one a dead pod may have sent.
      tries = 0;
      const died = await turn("chmsg-d", says("São 14."));
      await automations.claimTriggerFire(triggerId, dmAnswerKey("chmsg-d"));
      await pod().onRunEnded({ ...died, ...completed });
      expect(tries).toBe(0);
      expect(sent).toEqual(["São 12."]);
    } finally {
      error.mockRestore();
    }
  });

  it("an answer the worker breaks on every time ends in one failure notice", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { turn } = await chat();
      fails = { text: "São 12.", error: new Error(CHANNEL_BROKE) };
      const run = await turn("chmsg-a", says("São 12."));
      await pod().onRunEnded({ ...run, ...completed });
      await pod().onRunEnded({ ...run, ...completed });
      await pod().onRunEnded({ ...run, status: "failed" });
      expect(sent).toEqual([DM_RUN_FAILED_TEXT]);
    } finally {
      error.mockRestore();
    }
  });

  it("a failure notice is tried again as an answer is, and goes once", async () => {
    const { turn } = await chat();
    const broke = new Error(CHANNEL_BROKE);
    failures = [{ error: broke }, { error: broke, went: true }];
    const run = await turn("chmsg-a", says("metade da resp"));
    await pod().onRunEnded({ ...run, status: "failed" });
    expect(tries).toBe(3);
    expect(sent).toEqual([DM_RUN_FAILED_TEXT]);
  });

  it("an answer refused every time ends in one failure notice, however often its end is told", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { automations, triggerId, turn } = await chat();
      fails = { text: "São 12.", error: new Error(CHANNEL_REFUSED) };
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
      const second = "b".repeat(3_000);
      fails = { text: second, error: new Error(CHANNEL_REFUSED) };
      const run = await turn(
        "chmsg-a",
        says(`${"a".repeat(3_000)}\n\n${second}`),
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

  it("a message that joined the run is answered as the run goes on, once, with no notice of its own", async () => {
    const { thread, turn } = await chat();
    const run = await turn("chmsg-a", [
      { type: "data-live-message", data: { messageId: "chmsg-b" } },
      ...says("Sim, dá para trocar a cor."),
      {
        type: "tool-bash",
        toolCallId: "t-1",
        state: "output-available",
        input: { command: "bun run build" },
        output: "ok",
      },
      ...says("O banner está pronto."),
    ]);
    const joined = {
      id: "chmsg-b",
      role: "user" as const,
      parts: says("dá para trocar a cor?"),
      metadata: { liveRunId: `${thread}:${FENCE}` },
    };
    await new PartEmitter({
      storage: new SqlThreadMessagePartStorage(database.db),
      orgId: ORG,
      threadId: thread,
      runId: thread,
      baseTimeMs: Date.now() + 60_000,
    }).emitRequestMessage(joined);
    for (const answerer of [pod(), pod()]) {
      answerer.onRunAnswer({
        ...run,
        text: "Sim, dá para trocar a cor.",
        liveMessageId: joined.id,
      });
      // Its answer to something else that joined, not the founder's.
      answerer.onRunAnswer({
        ...run,
        text: "Registrei o evento.",
        liveMessageId: "msg_event",
      });
      await answerer.onRunEnded({ ...run, ...completed });
    }
    expect(sent).toEqual([
      "Sim, dá para trocar a cor.",
      "O banner está pronto.",
    ]);
  });

  it("two messages that joined get the same answer each, and the final text stays whole", async () => {
    const { turn } = await chat();
    const run = await turn("chmsg-a", says("Publiquei. Sim. Está no ar."));
    for (const answerer of [pod(), pod()]) {
      for (const liveMessageId of ["chmsg-b", "chmsg-c"]) {
        answerer.onRunAnswer({ ...run, text: "Sim.", liveMessageId });
      }
      await answerer.onRunEnded({ ...run, ...completed });
    }
    expect(sent).toEqual(["Sim.", "Sim.", "Publiquei. Sim. Está no ar."]);
  });

  it("turns that end on the same answer to two messages send it for each, once", async () => {
    const { turn } = await chat();
    const read = (messageId: string) => ({
      type: "data-live-message",
      data: { messageId },
    });
    const run = await turn("chmsg-a", [
      read("chmsg-b"),
      ...says("Sim."),
      read("chmsg-c"),
      ...says("Sim."),
      ...says("Feito."),
    ]);
    for (const answerer of [pod(), pod()]) {
      for (const readId of ["chmsg-b", "chmsg-c"]) {
        answerer.onRunAnswer({ ...run, text: "Sim.", readId });
      }
      await answerer.onRunEnded({ ...run, ...completed });
    }
    expect(sent).toEqual(["Sim.", "Sim.", "Feito."]);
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
