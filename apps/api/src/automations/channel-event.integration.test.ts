/**
 * Real-Postgres coverage for `channel_event` triggers on `message`: they
 * take messages through the same offer as `channel_message` (claim, segment,
 * debounce, caps), narrowed to their connection, and a `channel_event` on
 * another event or connection takes none.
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
import { sql } from "kysely";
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
import { ensureDmAutomation } from "../tools/channel-accounts/dm-channel";
import {
  type ChannelMessageDeps,
  dispatchChannelMessages,
  listeningConnections,
  type SegmentDebounce,
} from "./channel-message";

const ORG = "org_1";
const MINUTE = 60_000;

describe("channel_event triggers on message (real Postgres)", () => {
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

  const onMessage = (
    connectionId: string,
    params: Record<string, unknown> = {},
  ) =>
    starter(
      "channel_event",
      { connection_id: connectionId, event_type: "message" },
      params,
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

  it("are found beside channel_message triggers, and no other channel_event", async () => {
    const connection = await connect();
    const alias = await starter("channel_message");
    const event = await onMessage(connection.id);
    await starter("channel_event", {
      connection_id: connection.id,
      event_type: "issue.created",
    });
    expect(
      (await automations.findActiveChannelMessageTriggers(ORG))
        .map((t) => t.id)
        .sort(),
    ).toEqual([alias.id, event.id].sort());
  });

  it("take a message like the channel_message trigger they alias: one segment, one debounced turn each", async () => {
    const connection = await connect();
    const alias = await starter(
      "channel_message",
      {},
      {
        connection_ids: [connection.id],
        debounce: { quiet_ms: 1000, max_wait_ms: 5000 },
      },
    );
    const event = await onMessage(connection.id, {
      debounce: { quiet_ms: 1000, max_wait_ms: 5000 },
    });
    const base = Date.now();
    for (let i = 1; i <= 3; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base + i * 1000)],
        base + i * 1000,
      );
    }
    expect(await placedFor(alias.id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(await placedFor(event.id)).toEqual(["m-1", "m-2", "m-3"]);
    // One segment per automation, each turn with its trigger's debounce.
    const bySegment = new Map(pumps.map((p) => [p.segmentId, p]));
    expect(bySegment.size).toBe(2);
    for (const pump of bySegment.values()) {
      expect(pump.firstMessageId).toBe("m-1");
      expect(pump.debounce).toEqual({ quiet_ms: 1000, max_wait_ms: 5000 });
    }
  });

  it("take only their connection's messages, and an event_type that isn't message takes none", async () => {
    const mine = await connect();
    const other = await connect();
    const event = await onMessage(mine.id);
    const created = await starter("channel_event", {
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

  it("make their connection one a channel_message trigger listens on", async () => {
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

  it("name their connection for Dex's DM automation, which then adds none", async () => {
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
    await onMessage(dm.id);
    expect(
      await ensureDmAutomation(database.db, {
        organizationId: ORG,
        dexId: "user_dex",
        connectionId: dm.id,
        account: { channel: "whatsapp", accountId: "5511999990000" },
      }),
    ).toBe("present");
  });
});
