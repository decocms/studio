/**
 * Real-Postgres coverage for conversation triggers (`channel_trigger`s on a
 * conversational event, `params.conversation` on): they take messages
 * through the offer (claim, segment, debounce, caps), narrowed to their
 * connection; one with the conversation off, on another event or another
 * connection takes none, and a `channel_message` row migration 323 kept
 * takes none either. Those migration 323 made run as before.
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
import { CONVERSATIONAL_EVENT_TYPES } from "../tools/channels/trigger-events";
import {
  type ChannelMessageDeps,
  dispatchChannelMessages,
  listeningConnections,
  type SegmentDebounce,
} from "./channel-message";

const ORG = "org_1";
const MINUTE = 60_000;

describe("conversation triggers (real Postgres)", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let pumps: SegmentDebounce[];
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
    deps = {
      automations,
      segments,
      debounceTurn: async (pump) => {
        pumps.push(pump);
      },
    };
  });

  afterEach(() => {
    pumps = [];
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = async () => {
    const created = await channels.createConnection({
      organizationId: ORG,
      source: "whatsapp",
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

  it("are the only ones found: not another event's, one with the conversation off or unset, nor an old channel_message row", async () => {
    const connection = await connect();
    await starter("channel_message", {}, { connection_ids: [connection.id] });
    const event = await onMessage(connection.id);
    await starter(
      "channel_trigger",
      { connection_id: connection.id, event_type: "issue.created" },
      { conversation: true },
    );
    await onMessage(connection.id, { conversation: false });
    await starter("channel_trigger", {
      connection_id: connection.id,
      event_type: "message",
    });
    await starter(
      "channel_trigger",
      { connection_id: connection.id, event_type: "message" },
      { conversation: "true" },
    );
    expect(
      (
        await automations.findActiveConversationTriggers(
          ORG,
          CONVERSATIONAL_EVENT_TYPES,
        )
      ).map((t) => t.id),
    ).toEqual([event.id]);
    // By the event types given, not by the name `message`.
    expect(
      await automations.findActiveConversationTriggers(ORG, new Set()),
    ).toEqual([]);
    expect(
      (
        await automations.findActiveConversationTriggers(
          ORG,
          new Set(["issue.created"]),
        )
      ).map((t) => t.event_type),
    ).toEqual(["issue.created"]);
  });

  it("one with the conversation off or unset takes no message", async () => {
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
      await automations.findActiveConversationTriggers(
        ORG,
        CONVERSATIONAL_EVENT_TYPES,
      )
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
});
