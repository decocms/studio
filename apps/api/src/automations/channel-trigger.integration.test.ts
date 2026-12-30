/**
 * Real-Postgres coverage for channel triggers on an event that is a message.
 * A conversation trigger (`params.conversation` on) takes messages through
 * the offer (claim, segment, debounce, caps), narrowed to its connection;
 * one on another event or another connection takes none. One with the
 * conversation off, or on an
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
import {
  ChannelEventSchema,
  ChannelsStorage,
  type InsertedMessage,
} from "../storage/channels";
import type { AutomationTriggerType } from "../storage/types";
import { ensureDmAutomation } from "../tools/channel-accounts/dm-channel";
import { MESSAGE_EVENT_TYPES } from "../tools/channels/trigger-events";
import { ensureDexAutomation } from "./builtin";
import { FILE_WAIT_MS } from "./channel-files";
import { findDexCatchAll, setDexOverrides } from "./dex-channels";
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

  it("are found by event type, conversation on or off; one with it unset or unparsed takes nothing", async () => {
    const connection = await connect();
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
    // The unknown event isn't found; of the rest, only one with the
    // conversation stored on or off takes messages.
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
        { organizationId: ORG, id: heard.id, source: "whatsapp" },
        { organizationId: ORG, id: unheard.id, source: "whatsapp" },
      ]),
    ).toEqual(new Set([heard.id]));
  });

  /** Dex, a member of the org, and its built-in, seeded twice. */
  const dexBuiltin = async () => {
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_dex', 'dex@deco.bot', true, 'Dex', now(), now())
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES ('mem_dex', ${ORG}, 'user_dex', 'bot', now())
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    await ensureDexAutomation(database.db);
    await ensureDexAutomation(database.db, { organizationId: ORG });
    const rows = await database.db
      .selectFrom("automation_triggers as t")
      .innerJoin("automations as a", "a.id", "t.automation_id")
      .select([
        "t.id",
        "t.connection_id",
        "t.event_type",
        "a.created_by",
        "a.name",
        "a.active",
      ])
      .where("a.organization_id", "=", ORG)
      .where("a.system_key", "=", "dex")
      .execute();
    expect(rows).toEqual([
      {
        id: expect.any(String),
        connection_id: null,
        event_type: "message",
        created_by: "user_dex",
        name: "Dex",
        active: true,
      },
    ]);
    return rows[0]!;
  };

  const chatRoom = (externalId: string) =>
    channels.createNativeConnection(ORG, {
      source: "chat",
      externalId,
      name: "Bot",
      kind: "bot",
      createdBy: "user_1",
    });

  /** Sets the org's overrides on Dex's catch-all. */
  const override = (triggerId: string, overrides: Record<string, unknown>) =>
    database.db
      .updateTable("automation_triggers")
      .set({
        params: JSON.stringify({
          conversation: true,
          addressed: "addressed",
          overrides,
        }),
      })
      .where("id", "=", triggerId)
      .execute();

  it("Dex's, on every connection, takes what is said to a native channel, beside any other trigger", async () => {
    const dex = await dexBuiltin();
    const free = await chatRoom(`bot-${++n}`);
    const claimed = await chatRoom(`bot-${++n}`);
    const person = await onMessage(claimed.id);
    const worker = await connect();
    // After the trigger's creation, which starts it.
    const base = Date.now() + 1000;
    await dispatchChannelMessages(
      deps,
      ORG,
      "chat",
      [
        inserted(free.id, "c-1", base),
        inserted(free.id, "c-unaddressed", base + 1, {
          conversationId: "group-2",
          addressedConnectionId: null,
        }),
        inserted(claimed.id, "t-1", base + 2, { conversationId: "group-3" }),
      ],
      base + 10,
    );
    await dispatch([inserted(worker.id, "w-1", base + 3)], base + 10);
    // No precedence: the person's trigger doesn't keep Dex out of its room.
    expect(await placedFor(dex.id)).toEqual(["c-1", "t-1"]);
    expect(await placedFor(person.id)).toEqual(["t-1"]);
    // A virtual connection is heard by its origin's source: deco.chat is on
    // by default, WhatsApp isn't.
    expect(
      await listeningConnections(automations, [
        { organizationId: ORG, id: free.id, source: "chat" },
        { organizationId: ORG, id: worker.id, source: "whatsapp" },
      ]),
    ).toEqual(new Set([free.id]));
  });

  it("Dex's takes a Jira comment by default, by its event, not a new issue", async () => {
    const dex = await dexBuiltin();
    const site = await channels.createNativeConnection(ORG, {
      source: "jira",
      externalId: "acc-bot",
      name: "Jira",
      kind: "bot",
      createdBy: "user_1",
    });
    const base = Date.now() + 1000;
    await dispatchChannelMessages(
      deps,
      ORG,
      "jira",
      [
        inserted(site.id, "comment:1", base, {
          conversationId: "issue-1",
          kind: "comment",
        }),
        inserted(site.id, "issue:2", base + 1, {
          conversationId: "issue-2",
          kind: "issue",
        }),
        // Not mentioning the connection's account: addressed to nobody.
        inserted(site.id, "comment:3", base + 2, {
          conversationId: "issue-1",
          kind: "comment",
          addressedConnectionId: null,
        }),
        // The account's own: Dex's own reply never answers itself.
        inserted(site.id, "comment:4", base + 3, {
          conversationId: "issue-1",
          kind: "comment",
          authorId: "acc-bot",
        }),
      ],
      base + 10,
    );
    expect(await placedFor(dex.id)).toEqual(["comment:1"]);
  });

  it("Dex's follows the org's overrides on top of the default: per source, and per connection over that", async () => {
    const dex = await dexBuiltin();
    const room = await chatRoom(`bot-${++n}`);
    const quiet = await chatRoom(`bot-${++n}`);
    const worker = await connect();
    const otherWorker = await connect();
    await override(dex.id, {
      sources: { whatsapp: { message: true } },
      connections: { [quiet.id]: false, [otherWorker.id]: false },
    });
    const base = Date.now() + 1000;
    await dispatchChannelMessages(
      deps,
      ORG,
      "chat",
      [
        inserted(room.id, "c-1", base),
        inserted(quiet.id, "q-1", base + 1, { conversationId: "group-2" }),
      ],
      base + 10,
    );
    await dispatch(
      [
        inserted(worker.id, "w-1", base + 2),
        inserted(otherWorker.id, "o-1", base + 3, {
          conversationId: "group-3",
        }),
      ],
      base + 10,
    );
    expect(await placedFor(dex.id)).toEqual(["c-1", "w-1"]);
    expect(
      await listeningConnections(automations, [
        { organizationId: ORG, id: quiet.id, source: "chat" },
        { organizationId: ORG, id: worker.id, source: "whatsapp" },
        { organizationId: ORG, id: otherWorker.id, source: "whatsapp" },
      ]),
    ).toEqual(new Set([worker.id]));
    // Off by source, on by connection: deco.chat off but this room on.
    await override(dex.id, {
      sources: { chat: { message: false } },
      connections: { [quiet.id]: true },
    });
    await dispatchChannelMessages(
      deps,
      ORG,
      "chat",
      [
        inserted(room.id, "c-2", base + 4),
        inserted(quiet.id, "q-2", base + 5, { conversationId: "group-2" }),
      ],
      base + 10,
    );
    expect(await placedFor(dex.id)).toEqual(["c-1", "q-2", "w-1"]);
  });

  it("Dex's overrides are set and cleared in its params, which keep the rest", async () => {
    const dex = await dexBuiltin();
    const worker = await connect();
    await setDexOverrides(database.db, ORG, [
      { source: "whatsapp", event_type: "message", on: true },
      { connection_id: "chan_elsewhere", on: false },
    ]);
    const set = await findDexCatchAll(database.db, ORG);
    expect(set).toMatchObject({
      triggerId: dex.id,
      active: true,
      overrides: {
        sources: { whatsapp: { message: true } },
        connections: { chan_elsewhere: false },
      },
      params: { conversation: true, addressed: "addressed" },
    });
    const base = Date.now() + 1000;
    await dispatch([inserted(worker.id, "w-1", base)], base + 10);
    expect(await placedFor(dex.id)).toEqual(["w-1"]);

    await setDexOverrides(database.db, ORG, [
      { source: "whatsapp", event_type: "message", on: null },
      { connection_id: "chan_elsewhere", on: null },
    ]);
    const cleared = await findDexCatchAll(database.db, ORG);
    expect(cleared?.overrides).toEqual({});
    expect(cleared?.params).toEqual({
      conversation: true,
      addressed: "addressed",
    });
    await dispatch(
      [inserted(worker.id, "w-2", base + 1, { conversationId: "group-2" })],
      base + 10,
    );
    expect(await placedFor(dex.id)).toEqual(["w-1"]);

    // An org without Dex has nothing to set.
    await expect(
      setDexOverrides(database.db, "org_without_dex", [
        { connection_id: "chan_a", on: true },
      ]),
    ).rejects.toThrow("no Dex built-in");
  });

  it("Dex's isn't seeded where Dex isn't a member, and stays off once turned off", async () => {
    await ensureDexAutomation(database.db);
    await ensureDexAutomation(database.db, { organizationId: ORG });
    expect(
      await database.db
        .selectFrom("automations")
        .select("id")
        .where("system_key", "=", "dex")
        .execute(),
    ).toEqual([]);
    const dex = await dexBuiltin();
    await sql`UPDATE automations SET active = false WHERE system_key = 'dex'`.execute(
      database.db,
    );
    await ensureDexAutomation(database.db);
    const free = await chatRoom(`bot-${++n}`);
    const base = Date.now() + 1000;
    await dispatchChannelMessages(
      deps,
      ORG,
      "chat",
      [inserted(free.id, "c-1", base)],
      base + 10,
    );
    expect(await placedFor(dex.id)).toEqual([]);
  });

  it("name their connection for Dex's DM automation, which then adds none; one with no conversation doesn't", async () => {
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
    expect(await ensure()).toBe("added");
    expect(await ensure()).toBe("present");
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

  it("a plain run knows the message it answers, and how long to wait, when that has files or replies to one that may", async () => {
    const connection = await connect();
    await onMessage(connection.id, { conversation: false });
    const base = Date.now();
    const said = (id: string, extra: Record<string, unknown> = {}) =>
      ChannelEventSchema.parse({
        type: "message.upsert",
        message: {
          id,
          conversation_id: "group-1",
          ts: new Date(base + Number(id.at(-1))).toISOString(),
          author_id: "u-1",
          addressed: true,
          ...extra,
        },
      });
    const { inserted: stored } = await channels.ingest(ORG, connection.id, [
      said("m-1", { text: "hi", attachments: [] }),
      said("m-2", { text: "this one", reply_to: "m-1" }),
      said("m-3", { attachments: [{ name: "photo.jpg" }] }),
      // Its source put the file here itself, and says so.
      said("m-4", {
        attachments: [{ name: "photo.jpg" }],
        derived_text: "[Photo saved at /app/org/home/inbox/m-4.jpg]",
      }),
    ]);
    await dispatch(stored, base + 10);
    const at = { connectionId: connection.id, conversationId: "group-1" };
    expect(fires.size).toBe(4);
    const [first, reply, photo, saved] = [...fires.values()].map(
      (fire) => fire.channelMessage,
    );
    expect(first).toBeUndefined();
    expect(saved).toBeUndefined();
    expect(reply).toMatchObject({
      ...at,
      id: "m-2",
      replyTo: "m-1",
      hasFiles: false,
    });
    expect(photo).toMatchObject({
      ...at,
      id: "m-3",
      replyTo: null,
      hasFiles: true,
    });
    for (const message of [reply, photo]) {
      const wait = (message?.filesUntil ?? 0) - base;
      expect(wait).toBeGreaterThanOrEqual(FILE_WAIT_MS);
      expect(wait).toBeLessThan(FILE_WAIT_MS + 30_000);
    }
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

  it("Jira: addressed any takes every comment but the connection's own account's; the default only one mentioning it", async () => {
    const jira = await connect("jira");
    const comment = { event_type: "comment_created", connection_id: jira.id };
    const every = await starter("channel_trigger", comment, {
      conversation: true,
      addressed: "any",
    });
    const everyPlain = await starter("channel_trigger", comment, {
      conversation: false,
      addressed: "any",
    });
    const mentioned = await starter("channel_trigger", comment, {
      conversation: true,
    });
    await starter("channel_trigger", {
      connection_id: jira.id,
      event_type: "issue_created",
    });
    const base = Date.now();
    const onBoard = {
      conversationId: "board:42",
      threadId: "issue:1",
      addressedConnectionId: null,
    };
    const own = { authorId: jira.external_id, authorName: "Studio" };
    await dispatchChannelMessages(
      deps,
      ORG,
      "jira",
      [
        inserted(jira.id, "issue:1", base, {
          ...onBoard,
          ...own,
          kind: "issue",
        }),
        inserted(jira.id, "comment:2", base + 1, {
          ...onBoard,
          ...own,
          kind: "comment",
        }),
        inserted(jira.id, "comment:3", base + 2, {
          ...onBoard,
          kind: "comment",
        }),
        inserted(jira.id, "comment:4", base + 3, {
          ...onBoard,
          kind: "comment",
          mentions: [jira.external_id],
          addressedConnectionId: jira.id,
        }),
      ],
      base + 10,
    );
    expect(await placedFor(every.id)).toEqual(["comment:3", "comment:4"]);
    expect(await placedFor(mentioned.id)).toEqual(["comment:4"]);
    // The account's own issue starts nothing either.
    expect(firedMessages()).toEqual([
      { trigger: everyPlain.id, message: "comment:3" },
      { trigger: everyPlain.id, message: "comment:4" },
    ]);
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
        { organizationId: ORG, id: heard.id, source: "whatsapp" },
        { organizationId: ORG, id: unheard.id, source: "whatsapp" },
      ]),
    ).toEqual(new Set([heard.id]));
  });
});
