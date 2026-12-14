/**
 * Real-Postgres coverage for `channel_message` triggers: which messages a
 * trigger takes (filter, age, claim, rate), the segment each joins, and the
 * pump each burst opens. The pump's enqueue is the one boundary replaced: it
 * records the pump instead of starting a DBOS workflow.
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
  type ChannelEvent,
  ChannelsStorage,
  type InsertedMessage,
} from "../storage/channels";
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import { ingestChannelEvents } from "../tools/channels/ingest-events";
import { ensureBuiltinAutomations } from "./builtin";
import {
  type ChannelMessageDeps,
  dispatchChannelMessages,
  type PumpInput,
  pumpWorkflowId,
  setChannelMessageDispatcher,
} from "./channel-message";

const ORG = "org_1";
const MINUTE = 60_000;

describe("channel_message triggers (real Postgres)", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let pumps: PumpInput[];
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
      startPump: async (pump) => {
        pumps.push(pump);
      },
    };
    setChannelMessageDispatcher(deps);
  });

  afterEach(() => {
    setChannelMessageDispatcher(null);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = async () => {
    const created = await channels.createConnection({
      organizationId: ORG,
      source: "whatsapp",
      externalId: `+55000${++n}`,
    });
    if (!created) throw new Error("connection not created");
    return created.connection;
  };

  const trigger = async (config: Record<string, unknown> = {}) => {
    const automation = await automations.create({
      organization_id: ORG,
      name: "On channel messages",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    return automations.addTrigger({
      automation_id: automation.id,
      type: "channel_message",
      params: JSON.stringify(config),
    });
  };

  /** A message as a batch reports it, said `offsetMs` after `base`. */
  const inserted = (
    connectionId: string,
    id: string,
    base: number,
    offsetMs: number,
    extra: Partial<InsertedMessage> = {},
  ): InsertedMessage => ({
    connectionId,
    conversationId: "group-1",
    externalId: id,
    ts: new Date(base + offsetMs),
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

  const distinctPumps = () => new Set(pumps.map(pumpWorkflowId));

  it("a burst in one conversation opens one segment and one pump", async () => {
    const connection = await connect();
    await trigger();
    const base = Date.now();
    for (let i = 1; i <= 5; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base, i * 1000)],
        base + i * 1000,
      );
    }
    expect(pumps).toHaveLength(5);
    expect(distinctPumps().size).toBe(1);
    const [pump] = pumps;
    expect(pump?.firstMessageId).toBe("m-1");
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1", "m-2", "m-3", "m-4", "m-5"]);
  });

  it("two platform threads are two segments, two pumps", async () => {
    const connection = await connect();
    await trigger();
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "m-1", base, 0, { threadId: "t-1" }),
        inserted(connection.id, "m-2", base, 1, { threadId: "t-2" }),
        inserted(connection.id, "m-3", base, 2, { threadId: "t-1" }),
      ],
      base,
    );
    expect(distinctPumps().size).toBe(2);
    expect(new Set(pumps.map((p) => p.segmentId)).size).toBe(2);
  });

  it("what arrives after a turn was delivered opens exactly one next pump", async () => {
    const connection = await connect();
    await trigger();
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const [first] = pumps;
    // The pump delivered m-1 (a run is now working on the thread).
    await segments.markDelivered(first!.segmentId, {
      ts: new Date(base),
      id: "m-1",
    });
    for (let i = 2; i <= 4; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base, i * 1000)],
        base + i * 1000,
      );
    }
    expect(distinctPumps()).toEqual(
      new Set([
        pumpWorkflowId(first!),
        pumpWorkflowId({ ...first!, firstMessageId: "m-2" }),
      ]),
    );
    expect(
      (await segments.undelivered(first!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-2", "m-3", "m-4"]);
  });

  it("an idle gap starts a new segment; a reply to the old one continues it", async () => {
    const connection = await connect();
    await trigger({ segmentation: { idle_gap_s: 600 } });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    await dispatch(
      [inserted(connection.id, "m-2", base, 30 * MINUTE)],
      base + 30 * MINUTE,
    );
    await dispatch(
      [
        inserted(connection.id, "m-3", base, 40 * MINUTE, {
          replyTo: "m-1",
        }),
      ],
      base + 40 * MINUTE,
    );
    const [one, two, three] = pumps;
    expect(two?.segmentId).not.toBe(one?.segmentId);
    expect(three?.segmentId).toBe(one?.segmentId);
  });

  it("takes each message once per trigger", async () => {
    const connection = await connect();
    await trigger();
    const base = Date.now();
    const message = inserted(connection.id, "m-1", base, 0);
    await dispatch([message], base);
    // The forwarder's copy, or a replay of the batch.
    await dispatch([message], base + 1000);
    expect(pumps).toHaveLength(1);
  });

  it("skips old messages, unaddressed ones, and those past the rate", async () => {
    const connection = await connect();
    await trigger({ per_conversation_per_minute: 2 });
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "old", base, -10 * MINUTE),
        inserted(connection.id, "unaddressed", base, 0, {
          addressedConnectionId: null,
        }),
      ],
      base,
    );
    expect(pumps).toEqual([]);
    await dispatch(
      [
        inserted(connection.id, "m-1", base, 1),
        inserted(connection.id, "m-2", base, 2),
        inserted(connection.id, "m-3", base, 3),
      ],
      base + 10,
    );
    const [pump] = pumps;
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1", "m-2"]);
  });

  it("never takes a built-in's or an inactive automation's trigger", async () => {
    const connection = await connect();
    const off = await trigger();
    await automations.update(off.automation_id, ORG, { active: false });
    const builtin = await trigger();
    await sql`UPDATE automations SET system_key = 'dex_channels'
      WHERE id = ${builtin.automation_id}`.execute(database.db);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    expect(pumps).toEqual([]);
  });

  it("ingestion offers only what a batch stored first, with the message's text", async () => {
    const connection = await connect();
    await trigger();
    const message = (id: string, extra: Record<string, unknown> = {}) =>
      ({
        type: "message.upsert",
        message: {
          id,
          conversation_id: "group-1",
          ts: new Date(),
          text: "hello there",
          author_id: "u-1",
          addressed: true,
          ...extra,
        },
      }) as ChannelEvent;
    const ingest = (events: ChannelEvent[]) =>
      ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: ORG, id: connection.id, source: "whatsapp" },
        events,
      );

    await ingest([message("m-1"), message("m-2")]);
    await ingest([message("m-1", { text: "hello there (edited)" })]);
    expect(distinctPumps().size).toBe(1);
    const [pump] = pumps;
    expect(await segments.undelivered(pump!.segmentId, 50)).toMatchObject([
      { id: "m-1", text: "hello there (edited)", authorId: "u-1" },
      { id: "m-2", text: "hello there" },
    ]);
    expect(await segments.pumpSegment(pump!.segmentId)).toMatchObject({
      connectionId: connection.id,
      conversationId: "group-1",
      threadId: null,
      firstPendingAt: expect.any(Date),
    });
  });

  it("a segment keeps the first thread bound to it, and moves its delivery forward only", async () => {
    const connection = await connect();
    const { automation_id } = await trigger();
    const automation = await automations.findById(automation_id, ORG);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const [pump] = pumps;
    const first = await automations.createAutomationRunThread(
      automation!,
      null,
      "decopilot",
      {
        channelOrigin: { connection: connection.id, conversation: "group-1" },
        title: "On channel messages: hello",
      },
    );
    const second = await automations.createAutomationRunThread(
      automation!,
      null,
      "decopilot",
    );
    expect(await segments.bindThread(pump!.segmentId, first)).toBe(first);
    expect(await segments.bindThread(pump!.segmentId, second)).toBe(first);
    const thread = await database.db
      .selectFrom("threads")
      .select(["title", "metadata"])
      .where("id", "=", first)
      .executeTakeFirstOrThrow();
    expect(thread.title).toBe("On channel messages: hello");
    const metadata =
      typeof thread.metadata === "string"
        ? JSON.parse(thread.metadata)
        : thread.metadata;
    expect(metadata).toMatchObject({
      channel_origin: { connection: connection.id, conversation: "group-1" },
    });

    await segments.markDelivered(pump!.segmentId, {
      ts: new Date(base),
      id: "m-1",
    });
    await segments.markDelivered(pump!.segmentId, {
      ts: new Date(base - MINUTE),
      id: "m-0",
    });
    expect(await segments.undelivered(pump!.segmentId, 50)).toEqual([]);
  });

  describe("Dex: channels", () => {
    /** An org where Dex: channels is seeded (channels on, a bot connection)
     *  and turned on, with one stored message in `group-1`. */
    const dexOrg = async (base: number) => {
      await sql`
        insert into member (id, "organizationId", "userId", role, "createdAt")
        values ('mem_dex_1', ${ORG}, 'user_1', 'owner', ${new Date(0).toISOString()})
      `.execute(database.db);
      await new OrganizationSettingsStorage(database.db).upsert(ORG, {
        flags: { channels_enabled: true },
      });
      const created = await channels.createConnection({
        organizationId: ORG,
        source: "whatsapp",
        externalId: `+55000${++n}`,
        kind: "bot",
      });
      if (!created) throw new Error("connection not created");
      const connection = created.connection;
      await ensureBuiltinAutomations(database.db);
      await sql`update automations set active = true
                 where system_key = 'dex_channels'`.execute(database.db);
      await channels.ingest(ORG, connection.id, [
        {
          type: "message.upsert",
          message: {
            id: "m-0",
            conversation_id: "group-1",
            ts: new Date(base),
            text: "earlier",
          },
        } as ChannelEvent,
      ]);
      return connection;
    };

    const dexTrigger = async () =>
      (await automations.findActiveChannelMessageTriggers(ORG)).find(
        (t) => t.automation.system_key === "dex_channels",
      );

    it("is found as an active channel_message trigger once turned on", async () => {
      await dexOrg(Date.now());
      const found = await dexTrigger();
      expect(found?.params).toBe(JSON.stringify({ addressed: "addressed" }));
    });

    it("takes nothing while the conversation's dispatcher is off", async () => {
      const base = Date.now() + 1000;
      const connection = await dexOrg(base);
      await dispatch([inserted(connection.id, "m-1", base, 1000)], base + 1000);
      expect(pumps).toEqual([]);
    });

    it("takes what comes after the switch went on, never what was said before", async () => {
      const base = Date.now() + 1000;
      const connection = await dexOrg(base);
      expect(
        await channels.setConversationDispatcher(ORG, {
          connectionId: connection.id,
          conversationId: "group-1",
          enabled: true,
        }),
      ).toBe(true);

      // A late copy of something said before the switch went on.
      await dispatch([inserted(connection.id, "m-a", base, -1)], base + 1000);
      expect(pumps).toEqual([]);

      await dispatch(
        [
          inserted(connection.id, "m-1", base, 1000),
          inserted(connection.id, "m-2", base, 2000, {
            addressedConnectionId: null,
          }),
        ],
        base + 2000,
      );
      expect(pumps).toHaveLength(1);
      expect(
        (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
      ).toEqual(["m-1"]);
    });

    it("moves the dispatcher position forward only, while the switch is on", async () => {
      const base = Date.now() + 1000;
      const connection = await dexOrg(base);
      const facts = async () =>
        (
          await segments.conversationFacts(ORG, [
            { connectionId: connection.id, conversationId: "group-1" },
          ])
        ).get(`${connection.id}\u0000group-1`);
      const advance = (ts: number, id: string) =>
        channels.advanceDispatched(ORG, {
          connectionId: connection.id,
          conversationId: "group-1",
          ts: new Date(ts),
          id,
        });

      await advance(base + 5000, "m-5");
      expect(await facts()).toMatchObject({
        dispatcherEnabled: false,
        dispatchedThrough: null,
      });

      await channels.setConversationDispatcher(ORG, {
        connectionId: connection.id,
        conversationId: "group-1",
        enabled: true,
      });
      await advance(base + 5000, "m-5");
      await advance(base + 4000, "m-4");
      expect(await facts()).toMatchObject({
        dispatcherEnabled: true,
        dispatchedThrough: { ts: new Date(base + 5000), id: "m-5" },
      });
      expect(
        await channels.dispatchConversation(ORG, {
          connectionId: connection.id,
          conversationId: "group-1",
        }),
      ).toEqual({ source: "whatsapp", title: null, dispatcherEnabled: true });
      expect(
        await channels.dispatchConversation("org_123", {
          connectionId: connection.id,
          conversationId: "group-1",
        }),
      ).toBeNull();
    });
  });
});
