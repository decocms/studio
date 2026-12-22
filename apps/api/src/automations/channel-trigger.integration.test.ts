/**
 * Real-Postgres coverage for channel triggers on an event that is a message.
 * A conversation trigger (`params.conversation` on) takes messages through
 * the offer (claim, segment, debounce, caps), narrowed to its connection;
 * one on another event or another connection takes none, and a
 * `channel_message` row migration 323 kept takes none either. Those
 * migration 323 made run as before. One with the conversation off, or on an
 * event without one (a new Jira issue), enqueues one plain run per message
 * it accepts, once, within its hourly cap.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../storage/automations";
import { ChannelSegmentsStorage } from "../storage/channel-segments";
import { ChannelsStorage, type InsertedMessage } from "../storage/channels";
import type { AutomationTriggerType } from "../storage/types";
import { up as up323 } from "../../migrations/323-channel-trigger";
import { ensureDmAutomation } from "../tools/channel-accounts/dm-channel";
import { MESSAGE_EVENT_TYPES } from "../tools/channels/trigger-events";
import {
  type ChannelMessageDeps,
  dispatchChannelMessages,
  listeningConnections,
  messageTrigger,
  PLAIN_RUNS_PER_HOUR,
  type SegmentDebounce,
} from "./channel-message";
import type { FireAutomationContext } from "./dbos-workflow";

const ORG = "org_1";
const MINUTE = 60_000;

describe("conversation triggers (real Postgres)", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let pumps: SegmentDebounce[];
  /** The plain runs enqueued, by idempotency key. */
  let fires: Map<string, FireAutomationContext>;
  let deps: ChannelMessageDeps;
  let n = 0;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    segments = new ChannelSegmentsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    pumps = [];
    fires = new Map();
    deps = {
      automations,
      segments,
      debounceTurn: async (pump) => {
        pumps.push(pump);
      },
      fire: async (fire, { idempotencyKey }) => {
        fires.set(idempotencyKey, fire);
      },
    };
  });

  afterEach(() => {
    pumps = [];
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = async (source = "whatsapp") => {
    const created = await channels.createConnection({
      organizationId: ORG,
      source,
      externalId: `+55111${++n}`,
    });
    if (!created) throw new Error("connection not created");
    return created.connection;
  };

  const automation = () =>
    automations.create({
      organization_id: ORG,
      name: "On channel events",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });

  const starter = async (
    type: AutomationTriggerType,
    fields: { connection_id?: string; event_type?: string } = {},
    params: Record<string, unknown> = {},
  ) =>
    automations.addTrigger({
      automation_id: (await automation()).id,
      type,
      connection_id: fields.connection_id ?? null,
      event_type: fields.event_type ?? null,
      params: JSON.stringify(params),
    });

  /** A conversation trigger on the connection's messages, as
   *  AUTOMATION_TRIGGER_ADD stores one. */
  const onMessage = (
    connectionId: string,
    params: Record<string, unknown> = {},
  ) =>
    starter(
      "channel_trigger",
      { connection_id: connectionId, event_type: "message" },
      { conversation: true, ...params },
    );

  const inserted = (
    connectionId: string,
    id: string,
    ts: number,
    extra: Partial<InsertedMessage> = {},
  ): InsertedMessage => ({
    connectionId,
    conversationId: "group-1",
    externalId: id,
    ts: new Date(ts),
    threadId: null,
    authorId: "u-1",
    authorName: "Ana",
    kind: "text",
    text: "hello",
    replyTo: null,
    mentions: [],
    addressedConnectionId: connectionId,
    ...extra,
  });

  const dispatch = (messages: InsertedMessage[], now: number) =>
    dispatchChannelMessages(deps, ORG, "whatsapp", messages, now);

  const placedFor = async (triggerId: string) =>
    (
      await database.db
        .selectFrom("channel_segment_messages as m")
        .innerJoin("channel_segments as s", "s.id", "m.segment_id")
        .select("m.message_id")
        .where("s.trigger_id", "=", triggerId)
        .orderBy("m.message_id")
        .execute()
    ).map((r) => r.message_id);

  it("are found by event type, conversation on or off, but not an old channel_message row; one with it unset or unparsed takes nothing", async () => {
    const connection = await connect();
    await starter("channel_message", {}, { connection_ids: [connection.id] });
    const event = await onMessage(connection.id);
    await starter(
      "channel_trigger",
      { connection_id: connection.id, event_type: "issue.created" },
      { conversation: true },
    );
    const off = await onMessage(connection.id, { conversation: false });
    await starter("channel_trigger", {
      connection_id: connection.id,
      event_type: "message",
    });
    await starter(
      "channel_trigger",
      { connection_id: connection.id, event_type: "message" },
      { conversation: "true" },
    );
    const found = await automations.findActiveChannelTriggers(
      ORG,
      MESSAGE_EVENT_TYPES,
    );
    // The `channel_message` row and the unknown event aren't found; of the
    // rest, only one with the conversation stored on or off takes messages.
    expect(found).toHaveLength(4);
    expect(
      found
        .map((t) => ({ id: t.id, taken: messageTrigger(t) }))
        .filter(({ taken }) => taken !== null)
        .map(({ id, taken }) => ({
          id,
          conversation: typeof taken === "object" && taken?.conversation,
        }))
        .sort((a, b) => Number(b.conversation) - Number(a.conversation)),
    ).toEqual([
      { id: event.id, conversation: true },
      { id: off.id, conversation: false },
    ]);
    // By the event types given, not by the name `message`.
    expect(await automations.findActiveChannelTriggers(ORG, new Set())).toEqual(
      [],
    );
    expect(
      (
        await automations.findActiveChannelTriggers(
          ORG,
          new Set(["issue.created"]),
        )
      ).map((t) => t.event_type),
    ).toEqual(["issue.created"]);
  });

  it("one with the conversation off or unset places no message in a segment", async () => {
    const connection = await connect();
    const off = await onMessage(connection.id, { conversation: false });
    const unset = await starter("channel_trigger", {
      connection_id: connection.id,
      event_type: "message",
    });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base)], base);
    expect(await placedFor(off.id)).toEqual([]);
    expect(await placedFor(unset.id)).toEqual([]);
    expect(pumps).toEqual([]);
  });

  it("a channel_message trigger migration 323 copied starts the same segmented conversation", async () => {
    const connection = await connect();
    const automation = await automations.create({
      organization_id: ORG,
      name: "On channel messages",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const debounce = { quiet_ms: 1000, max_wait_ms: 5000 };
    const legacy = await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_message",
      params: JSON.stringify({
        connection_ids: [connection.id],
        debounce,
        segmentation: { idle_gap_s: 600 },
      }),
    });
    await up323(database.db as unknown as Kysely<unknown>);
    const [copy, ...others] = (
      await automations.findActiveChannelTriggers(ORG, MESSAGE_EVENT_TYPES)
    ).filter((t) => t.automation_id === automation.id);
    expect(others).toEqual([]);
    expect(copy).toMatchObject({
      type: "channel_trigger",
      connection_id: connection.id,
      event_type: "message",
    });
    expect(JSON.parse(copy!.params ?? "null")).toEqual({
      debounce,
      segmentation: { idle_gap_s: 600 },
      conversation: true,
    });

    const base = Date.now();
    for (let i = 1; i <= 3; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base + i * 1000)],
        base + i * 1000,
      );
    }
    // One segment, its turn debounced as the old row said.
    expect(await placedFor(copy!.id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(await placedFor(legacy.id)).toEqual([]);
    const bySegment = new Map(pumps.map((p) => [p.segmentId, p]));
    expect(bySegment.size).toBe(1);
    for (const pump of bySegment.values()) {
      expect(pump.firstMessageId).toBe("m-1");
      expect(pump.debounce).toEqual(debounce);
    }
  });

  it("take a message once, beside the channel_message row migration 323 kept: one segment, one debounced turn", async () => {
    const connection = await connect();
    const debounce = { quiet_ms: 1000, max_wait_ms: 5000 };
    const event = await onMessage(connection.id, { debounce });
    // The row it was copied from, on the same automation.
    const legacy = await automations.addTrigger({
      automation_id: event.automation_id,
      type: "channel_message",
      params: JSON.stringify({ connection_ids: [connection.id], debounce }),
    });
    const base = Date.now();
    for (let i = 1; i <= 3; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base + i * 1000)],
        base + i * 1000,
      );
    }
    expect(await placedFor(event.id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(await placedFor(legacy.id)).toEqual([]);
    const bySegment = new Map(pumps.map((p) => [p.segmentId, p]));
    expect(bySegment.size).toBe(1);
    for (const pump of bySegment.values()) {
      expect(pump.firstMessageId).toBe("m-1");
      expect(pump.debounce).toEqual(debounce);
    }
    // Neither is listed on its automation twice.
    expect(
      (await automations.listTriggers(event.automation_id)).map((t) => t.id),
    ).toEqual([event.id]);
  });

  it("removing one also removes the channel_message rows it was copied from", async () => {
    const connection = await connect();
    const other = await connect();
    const event = await onMessage(connection.id);
    const legacy = (connectionIds: string[]) =>
      automations.addTrigger({
        automation_id: event.automation_id,
        type: "channel_message",
        params: JSON.stringify({ connection_ids: connectionIds }),
      });
    await legacy([connection.id]);
    const elsewhere = await legacy([other.id]);
    await automations.addTrigger({
      automation_id: event.automation_id,
      type: "channel_message",
      params: "{not json",
    });
    await automations.removeTrigger(event.id, event.automation_id);
    const left = await database.db
      .selectFrom("automation_triggers")
      .select(["id", "type"])
      .where("automation_id", "=", event.automation_id)
      .orderBy("params")
      .execute();
    expect(left.map((r) => r.id)).toContain(elsewhere.id);
    expect(left).toHaveLength(2);
    expect(left.every((r) => r.type === "channel_message")).toBe(true);
  });

  it("a segment an old row placed moves to the copy on its next message", async () => {
    const connection = await connect();
    const event = await onMessage(connection.id);
    const legacy = await automations.addTrigger({
      automation_id: event.automation_id,
      type: "channel_message",
      params: JSON.stringify({ connection_ids: [connection.id] }),
    });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base)], base);
    const [pump] = pumps;
    // As the previous release left it: the segment names the old row.
    await database.db
      .updateTable("channel_segments")
      .set({ trigger_id: legacy.id })
      .where("id", "=", pump!.segmentId)
      .execute();
    expect((await segments.turnSegment(pump!.segmentId))?.triggerId).toBe(
      legacy.id,
    );
    await dispatch([inserted(connection.id, "m-2", base + 1000)], base + 1000);
    expect(pumps.at(-1)?.segmentId).toBe(pump!.segmentId);
    expect((await segments.turnSegment(pump!.segmentId))?.triggerId).toBe(
      event.id,
    );
  });

  it("take only their connection's messages, and an event_type that isn't message takes none", async () => {
    const mine = await connect();
    const other = await connect();
    const event = await onMessage(mine.id);
    const created = await starter("channel_trigger", {
      connection_id: mine.id,
      event_type: "issue.created",
    });
    const base = Date.now();
    await dispatch(
      [
        inserted(mine.id, "m-1", base),
        inserted(other.id, "o-1", base + 1, { conversationId: "group-2" }),
      ],
      base + 10,
    );
    expect(await placedFor(event.id)).toEqual(["m-1"]);
    expect(await placedFor(created.id)).toEqual([]);
  });

  it("params can't widen the connection: one naming connection_ids takes nothing", async () => {
    const mine = await connect();
    const other = await connect();
    const event = await onMessage(mine.id, { connection_ids: [other.id] });
    const base = Date.now();
    await dispatch(
      [
        inserted(mine.id, "m-1", base),
        inserted(other.id, "o-1", base + 1, { conversationId: "group-2" }),
      ],
      base + 10,
    );
    expect(await placedFor(event.id)).toEqual([]);
    expect(pumps).toEqual([]);
  });

  it("hold the same filters: old, unaddressed, past the rate, and on a built-in or inactive automation", async () => {
    const connection = await connect();
    const event = await onMessage(connection.id, {
      per_conversation_per_minute: 2,
    });
    const off = await onMessage(connection.id);
    await automations.update(off.automation_id, ORG, { active: false });
    const builtin = await onMessage(connection.id);
    await sql`UPDATE automations SET system_key = 'dex_channels'
      WHERE id = ${builtin.automation_id}`.execute(database.db);
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "old", base - 10 * MINUTE),
        inserted(connection.id, "unaddressed", base, {
          addressedConnectionId: null,
        }),
        inserted(connection.id, "m-1", base + 1),
        inserted(connection.id, "m-2", base + 2),
        inserted(connection.id, "m-3", base + 3),
      ],
      base + 10,
    );
    expect(await placedFor(event.id)).toEqual(["m-1", "m-2"]);
    expect(await placedFor(off.id)).toEqual([]);
    expect(await placedFor(builtin.id)).toEqual([]);
  });

  it("make their connection one a message trigger listens on", async () => {
    const heard = await connect();
    const unheard = await connect();
    await onMessage(heard.id);
    expect(
      await listeningConnections(automations, [
        { organizationId: ORG, id: heard.id },
        { organizationId: ORG, id: unheard.id },
      ]),
    ).toEqual(new Set([heard.id]));
  });

  it("name their connection for Dex's DM automation, which then adds none; an old row, or one with no conversation, doesn't", async () => {
    const origin = await connect();
    const dm = await channels.createVirtualConnection({
      organizationId: ORG,
      source: "whatsapp",
      externalId: `virtual:${origin.id}:user_1`,
      createdBy: "user_1",
      encryptedKey: "encrypted",
      originId: origin.id,
    });
    if (!dm) throw new Error("virtual connection not created");
    const ensure = () =>
      ensureDmAutomation(database.db, {
        organizationId: ORG,
        dexId: "user_dex",
        connectionId: dm.id,
        account: { channel: "whatsapp", accountId: "5511999990000" },
      });
    const legacy = await starter(
      "channel_message",
      {},
      { connection_ids: [dm.id] },
    );
    expect(await ensure()).toBe("added");
    expect(await ensure()).toBe("present");
    await automations.removeTrigger(legacy.id, legacy.automation_id);
    const added = await database.db
      .selectFrom("automation_triggers")
      .select(["type", "connection_id", "event_type"])
      .where("connection_id", "=", dm.id)
      .execute();
    expect(added).toEqual([
      { type: "channel_trigger", connection_id: dm.id, event_type: "message" },
    ]);
    const clear = () =>
      database.db
        .deleteFrom("automation_triggers")
        .where("connection_id", "=", dm.id)
        .execute();
    await clear();
    // One that isn't a conversation takes no hand-over: Dex's is added.
    await starter("channel_trigger", {
      connection_id: dm.id,
      event_type: "message",
    });
    expect(await ensure()).toBe("added");
    await clear();
    await onMessage(dm.id);
    expect(await ensure()).toBe("present");
  });

  /** The messages each plain run enqueued is about, in order. */
  const firedMessages = () =>
    [...fires.values()].map((fire) => {
      const part = fire.contextMessages?.[0]?.parts.find(
        (p) => p.type === "data-trigger-event",
      );
      const data = (part as { data: { data: { message: { id: string } } } })
        ?.data.data;
      return { trigger: fire.triggerId, message: data?.message.id };
    });

  it("with the conversation off, a message starts one plain run with it as its event, once", async () => {
    const connection = await connect();
    const off = await onMessage(connection.id, { conversation: false });
    const base = Date.now();
    const message = inserted(connection.id, "m-1", base, {
      text: "deploy please",
      replyTo: "m-0",
    });
    await dispatch([message], base);
    await dispatch([message], base + 1000);

    expect(fires.size).toBe(1);
    const [fire] = [...fires.values()];
    expect(fire).toMatchObject({
      automationId: off.automation_id,
      organizationId: ORG,
      triggerId: off.id,
    });
    const event = fire!.contextMessages?.[0]?.parts.find(
      (p) => p.type === "data-trigger-event",
    );
    expect(event).toMatchObject({
      data: {
        source: "channels",
        type: "channel.message",
        data: {
          event_type: "message",
          connection_id: connection.id,
          conversation_id: "group-1",
          reply: {
            connection_id: connection.id,
            conversation_id: "group-1",
            message_id: "m-1",
          },
          message: { id: "m-1", text: "deploy please", reply_to: "m-0" },
        },
      },
    });
    // No segment, no turn.
    expect(await placedFor(off.id)).toEqual([]);
    expect(pumps).toEqual([]);
  });

  it("a plain run holds the filters: old, unaddressed, before the trigger, another connection's", async () => {
    const connection = await connect();
    const other = await connect();
    const off = await onMessage(connection.id, {
      conversation: false,
      max_age_s: 60,
    });
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "old", base - 10 * MINUTE),
        inserted(connection.id, "unaddressed", base, {
          addressedConnectionId: null,
        }),
        inserted(other.id, "o-1", base, { conversationId: "group-2" }),
        inserted(connection.id, "m-1", base + 1),
      ],
      base + 10,
    );
    expect(firedMessages()).toEqual([{ trigger: off.id, message: "m-1" }]);
  });

  it("a trigger starts at most its hourly cap of plain runs", async () => {
    const connection = await connect();
    const off = await onMessage(connection.id, { conversation: false });
    await database.db
      .insertInto("automation_trigger_fires")
      .values(
        Array.from({ length: PLAIN_RUNS_PER_HOUR }, (_, i) => ({
          trigger_id: off.id,
          event_key: `run:earlier-${i}`,
        })),
      )
      .execute();
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base)], base);
    expect(fires.size).toBe(0);
    // A message refused over the cap doesn't count toward it: once the runs
    // age out, the next message starts one. Older runs don't count.
    await sql`UPDATE automation_trigger_fires
      SET created_at = ${new Date(base - 2 * 60 * MINUTE).toISOString()}
      WHERE trigger_id = ${off.id}`.execute(database.db);
    await dispatch([inserted(connection.id, "m-2", base + 1)], base + 1);
    expect(firedMessages()).toEqual([{ trigger: off.id, message: "m-2" }]);
  });

  it("an enqueue that fails leaves the message unclaimed, and the retry starts its run", async () => {
    const connection = await connect();
    await onMessage(connection.id, { conversation: false });
    let failing = true;
    const atomic: ChannelMessageDeps = {
      ...deps,
      fire: async (fire, { idempotencyKey }) => {
        if (failing) throw new Error("queue down");
        fires.set(idempotencyKey, fire);
      },
      transaction: (fn) =>
        database.db.transaction().execute((trx) =>
          fn({
            automations: createAutomationsStorage(trx),
            segments: new ChannelSegmentsStorage(trx),
          }),
        ),
    };
    const base = Date.now();
    const message = inserted(connection.id, "m-1", base);
    await dispatchChannelMessages(atomic, ORG, "whatsapp", [message], base);
    expect(fires.size).toBe(0);
    failing = false;
    await dispatchChannelMessages(atomic, ORG, "whatsapp", [message], base);
    expect(fires.size).toBe(1);
  });

  it("Jira: a new issue starts a plain run, a comment joins its conversation, each only on its own kind", async () => {
    const jira = await connect("jira");
    const created = await starter(
      "channel_trigger",
      { connection_id: jira.id, event_type: "issue_created" },
      { conversation_ids: ["board:42"] },
    );
    const comments = await starter(
      "channel_trigger",
      { connection_id: jira.id, event_type: "comment_created" },
      { conversation: true },
    );
    const base = Date.now();
    const onBoard = { conversationId: "board:42", threadId: "issue:1" };
    await dispatchChannelMessages(
      deps,
      ORG,
      "jira",
      [
        // An issue is addressed to nobody; its trigger takes it anyway.
        inserted(jira.id, "issue:1", base, {
          ...onBoard,
          kind: "issue",
          addressedConnectionId: null,
        }),
        inserted(jira.id, "comment:2", base + 1, {
          ...onBoard,
          kind: "comment",
        }),
        inserted(jira.id, "change:3", base + 2, { ...onBoard, kind: "event" }),
        inserted(jira.id, "issue:9", base + 3, {
          conversationId: "board:7",
          threadId: "issue:9",
          kind: "issue",
        }),
      ],
      base + 10,
    );
    expect(firedMessages()).toEqual([
      { trigger: created.id, message: "issue:1" },
    ]);
    expect(await placedFor(comments.id)).toEqual(["comment:2"]);
  });

  it("make the connection of a trigger with the conversation off one a message trigger listens on", async () => {
    const heard = await connect();
    const unheard = await connect();
    await onMessage(heard.id, { conversation: false });
    await starter("channel_trigger", {
      connection_id: unheard.id,
      event_type: "message",
    });
    expect(
      await listeningConnections(automations, [
        { organizationId: ORG, id: heard.id },
        { organizationId: ORG, id: unheard.id },
      ]),
    ).toEqual(new Set([heard.id]));
  });
});
