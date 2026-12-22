/**
 * Real-Postgres coverage for message triggers (`channel_trigger` on
 * `message`): which messages a trigger takes (filter, age, claim, rate), the
 * segment each joins, and the pump each burst opens, and the hardening
 * around them (own-account and future messages, caps, arrival order,
 * pruning, the conversation a run on a segment's thread is pinned to). The pump's enqueue is the one boundary
 * replaced: it records the pump instead of starting a DBOS workflow.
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
import type { StudioContext, VerifiedApiKey } from "../core/studio-context";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../storage/automations";
import {
  CHANNEL_SEGMENT_CAPS,
  ChannelSegmentsStorage,
  type TurnRange,
} from "../storage/channel-segments";
import {
  type ChannelEvent,
  ChannelsStorage,
  type InsertedMessage,
} from "../storage/channels";
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import {
  dmThreadId,
  DM_SOURCE_CONNECTION_ENV,
  ensureDmAutomation,
} from "../tools/channel-accounts/dm-channel";
import { ingestChannelEvents } from "../tools/channels/ingest-events";
import {
  eventReadSource,
  eventShares,
  forgetOpenedShareKeys,
  SHARE_KEY_TOOLS,
  shareKeyMetadata,
} from "../tools/channels/virtual";
import { defaultKeyHasher } from "@better-auth/api-key";
import { ensureDexAutomation } from "./builtin";
import {
  deliverTurn,
  setChannelSegmentTurnRuntime,
  turnMessages,
} from "./channel-segment-turn";
import {
  type ChannelMessageDeps,
  channelMessageConfig,
  channelMessageEventKey,
  dispatchChannelMessages,
  listeningConnections,
  type SegmentDebounce,
  setChannelMessageDispatcher,
} from "./channel-message";

const ORG = "org_1";

/** What a turn's `take` hands it: what it took, or (nothing left) a range
 *  of nothing. */
async function took(
  segments: ChannelSegmentsStorage,
  segmentId: string,
): Promise<TurnRange> {
  const taken = await segments.take(segmentId, 50, LONG_AGO);
  return taken?.through
    ? { after: taken.after, through: taken.through }
    : { after: null, through: { at: new Date(0).toISOString(), id: "" } };
}
/** A debounced turn: its segment and the first message it had pending. */
const turnKey = (t: SegmentDebounce) => `${t.segmentId}:${t.firstMessageId}`;
const MINUTE = 60_000;

/** Nothing placed in these tests is too old to take. */
const LONG_AGO = new Date(0);

describe("message triggers (real Postgres)", () => {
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
      // No plain trigger here: nothing to enqueue.
      fire: async () => {},
      markOffered: (messages) => channels.markOffered(messages),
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

  /** An automation with a message trigger on `connectionId`. */
  const trigger = async (
    connectionId: string,
    config: Record<string, unknown> = {},
  ) => {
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
      type: "channel_trigger",
      connection_id: connectionId,
      event_type: "message",
      params: JSON.stringify({ conversation: true, ...config }),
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

  const distinctPumps = () => new Set(pumps.map(turnKey));

  it("a burst in one conversation opens one segment and one pump", async () => {
    const connection = await connect();
    await trigger(connection.id);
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
    await trigger(connection.id);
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
    await trigger(connection.id);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const [first] = pumps;
    // The pump delivered m-1 (a run is now working on the thread).
    const [delivered] = await segments.undelivered(first!.segmentId, 50);
    await segments.markDelivered(first!.segmentId, delivered!.cursor);
    for (let i = 2; i <= 4; i++) {
      await dispatch(
        [inserted(connection.id, `m-${i}`, base, i * 1000)],
        base + i * 1000,
      );
    }
    expect(distinctPumps()).toEqual(
      new Set([turnKey(first!), turnKey({ ...first!, firstMessageId: "m-2" })]),
    );
    expect(
      (await segments.undelivered(first!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-2", "m-3", "m-4"]);
  });

  it("an idle gap starts a new segment; a reply to the old one continues it", async () => {
    const connection = await connect();
    await trigger(connection.id, { segmentation: { idle_gap_s: 600 } });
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
    await trigger(connection.id);
    const base = Date.now();
    const message = inserted(connection.id, "m-1", base, 0);
    await dispatch([message], base);
    // The forwarder's copy, or a replay of the batch: placed once; before a
    // turn delivers it, it debounces the same segment (one debouncer).
    await dispatch([message], base + 1000);
    expect(pumps).toHaveLength(2);
    expect(pumps[1]).toEqual(pumps[0]!);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);
    expect(
      await database.db
        .selectFrom("channel_segment_messages")
        .select("message_id")
        .where("message_id", "=", "m-1")
        .execute(),
    ).toHaveLength(1);
  });

  it("claims and places a message in one transaction: a placement that fails leaves no claim, and the next offer takes it", async () => {
    const connection = await connect();
    const { id: triggerId } = await trigger(connection.id);
    let fail = true;
    class PlaceFails extends ChannelSegmentsStorage {
      override async place(
        ...args: Parameters<ChannelSegmentsStorage["place"]>
      ) {
        if (fail) throw new Error("placement failed");
        return super.place(...args);
      }
    }
    const atomic: ChannelMessageDeps = {
      ...deps,
      transaction: (fn) =>
        database.db.transaction().execute((trx) =>
          fn({
            automations: createAutomationsStorage(trx),
            segments: new PlaceFails(trx),
          }),
        ),
    };
    const base = Date.now();
    const message = inserted(connection.id, "m-1", base, 0);
    const key = channelMessageEventKey(message);

    expect(
      await dispatchChannelMessages(atomic, ORG, "whatsapp", [message], base),
    ).toEqual([]);
    expect(await automations.triggerFired(triggerId, key)).toBe(false);

    fail = false;
    const [turn, ...others] = await dispatchChannelMessages(
      atomic,
      ORG,
      "whatsapp",
      [message],
      base,
    );
    expect(others).toEqual([]);
    expect(turn?.firstMessageId).toBe("m-1");
    expect(await automations.triggerFired(triggerId, key)).toBe(true);
    // Offered again before a turn delivered it (a retried offer that ended
    // before it debounced): placed once, its turn debounced again.
    expect(
      await dispatchChannelMessages(atomic, ORG, "whatsapp", [message], base),
    ).toEqual([turn!]);
    const pending = await segments.undelivered(turn!.segmentId, 50);
    expect(pending.map((m) => m.id)).toEqual(["m-1"]);
    // Once delivered, a copy is nothing.
    await segments.markDelivered(turn!.segmentId, pending[0]!.cursor);
    expect(
      await dispatchChannelMessages(atomic, ORG, "whatsapp", [message], base),
    ).toEqual([]);
  });

  it("skips old messages, unaddressed ones, and those past the rate", async () => {
    const connection = await connect();
    await trigger(connection.id, { per_conversation_per_minute: 2 });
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
    const off = await trigger(connection.id);
    await automations.update(off.automation_id, ORG, { active: false });
    const builtin = await trigger(connection.id);
    await sql`UPDATE automations SET system_key = 'dex_channels'
      WHERE id = ${builtin.automation_id}`.execute(database.db);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    expect(pumps).toEqual([]);
  });

  it("ingestion offers only what a batch stored first, with the message's text", async () => {
    const connection = await connect();
    await trigger(connection.id);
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
    expect(await segments.turnSegment(pump!.segmentId)).toMatchObject({
      connectionId: connection.id,
      conversationId: "group-1",
      threadId: null,
    });
  });

  it("a message stored first without saying it is addressed is offered when a later copy says it is, once", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const at = new Date();
    const message = (addressed: boolean | undefined, id = "m-1", ts = at) =>
      ({
        type: "message.upsert",
        message: {
          id,
          conversation_id: "group-1",
          ts,
          text: "@dex oi",
          author_id: "u-1",
          ...(addressed === undefined ? {} : { addressed }),
        },
      }) as ChannelEvent;
    const ingest = (events: ChannelEvent[]) =>
      ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: ORG, id: connection.id, source: "whatsapp" },
        events,
      );
    // The hub's copy first: nothing says it's addressed, nothing starts.
    await ingest([message(undefined)]);
    expect(pumps).toHaveLength(0);
    // The worker's, saying it is: offered now.
    await ingest([message(true)]);
    expect(distinctPumps().size).toBe(1);
    // Copies after that, saying it or not, offer nothing again.
    await ingest([message(true)]);
    await ingest([message(undefined)]);
    expect(pumps).toHaveLength(1);
    // Nor one that says it isn't, then is again: only a first claim offers.
    await ingest([message(false)]);
    await ingest([message(true)]);
    expect(pumps).toHaveLength(1);
    // A late copy dated later than the stored one makes nothing young again.
    await ingest([message(undefined, "m-2")]);
    await ingest([
      message(true, "m-2", new Date(at.getTime() + 2 * 60 * 60_000)),
    ]);
    expect(pumps).toHaveLength(1);
    // Both copies at once: one offer.
    await Promise.all([
      ingest([message(undefined, "m-3")]),
      ingest([message(true, "m-3")]),
    ]);
    expect(
      pumps.filter((p) => p.firstMessageId === "m-3").length,
    ).toBeLessThanOrEqual(1);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1", "m-3"]);
  });

  it("a new segment takes the trigger's thread only when the automation's runs may write it", async () => {
    const connection = await connect();
    const now = new Date().toISOString();
    const thread = (id: string, org: string, by: string, agent: string) =>
      database.db
        .insertInto("threads")
        .values({
          id,
          organization_id: org,
          title: id,
          description: null,
          status: "completed",
          virtual_mcp_id: agent,
          hidden: false,
          created_at: now,
          updated_at: now,
          created_by: by,
          updated_by: null,
        })
        .execute();
    await thread("thrd_own", ORG, "user_1", "vir_org_1");
    await thread("thrd_others", ORG, "user_123", "vir_org_1");
    await thread("thrd_other_agent", ORG, "user_1", "vir_other");
    await thread("thrd_other_org", "org_123", "user_1", "vir_org_1");
    const cases = [
      ["thrd_own", "thrd_own"],
      ["thrd_others", null],
      ["thrd_other_agent", null],
      ["thrd_other_org", null],
      ["thrd_missing", null],
    ] as const;
    for (const [threadId] of cases)
      await trigger(connection.id, { thread_id: threadId });

    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    expect(pumps).toHaveLength(cases.length);
    const bound = await Promise.all(
      pumps.map(async (p) => {
        const segment = await segments.turnSegment(p.segmentId);
        const config = await automations.findTriggerById(segment!.triggerId!);
        return [JSON.parse(config!.params!).thread_id, segment!.threadId];
      }),
    );
    expect(bound.sort()).toEqual(cases.map((c) => [...c]).sort());
  });

  it("a segment left without a thread takes the trigger's once it exists, and keeps a bound one", async () => {
    const connection = await connect();
    await trigger(connection.id, {
      thread_id: "thrd_late",
      segmentation: { idle_gap_s: null },
    });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const segmentId = pumps[0]!.segmentId;
    expect((await segments.turnSegment(segmentId))?.threadId).toBeNull();

    const now = new Date().toISOString();
    await database.db
      .insertInto("threads")
      .values({
        id: "thrd_late",
        organization_id: ORG,
        title: "chat",
        description: null,
        status: "completed",
        virtual_mcp_id: "vir_org_1",
        hidden: false,
        created_at: now,
        updated_at: now,
        created_by: "user_1",
        updated_by: null,
      })
      .execute();
    await dispatch([inserted(connection.id, "m-2", base, 1000)], base + 1000);
    expect(pumps.at(-1)?.segmentId).toBe(segmentId);
    expect((await segments.turnSegment(segmentId))?.threadId).toBe("thrd_late");

    // A thread bound to the segment is never replaced.
    await database.db
      .updateTable("channel_segments")
      .set({ thread_id: null })
      .where("id", "=", segmentId)
      .execute();
    const automation = await automations.findById(
      (await segments.turnSegment(segmentId))!.automationId,
      ORG,
    );
    const own = await automations.createAutomationRunThread(
      automation!,
      null,
      "decopilot",
    );
    await segments.bindThread(segmentId, own);
    await dispatch([inserted(connection.id, "m-3", base, 2000)], base + 2000);
    expect((await segments.turnSegment(segmentId))?.threadId).toBe(own);
  });

  it("a segment keeps the first thread bound to it, and moves its delivery forward only", async () => {
    const connection = await connect();
    const { automation_id } = await trigger(connection.id);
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

    const [delivered] = await segments.undelivered(pump!.segmentId, 50);
    await segments.markDelivered(pump!.segmentId, delivered!.cursor);
    await segments.markDelivered(pump!.segmentId, {
      at: new Date(base - MINUTE).toISOString(),
      id: "m-0",
    });
    expect(await segments.undelivered(pump!.segmentId, 50)).toEqual([]);
  });

  /** Dex's DM automation as `ensureDmAutomation` makes it (or, with
   *  `createdBy`, a look-alike someone else made), its segment holding one
   *  message, and the segment's thread. */
  const dexDm = async ({
    createdBy = "user_dex",
    name = "Dex on WhatsApp",
    active = true,
  } = {}) => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_dex', 'dex@deco.bot', true, 'Dex', ${now}, ${now})
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    const thread = crypto.randomUUID();
    const automation = await automations.create({
      organization_id: ORG,
      name,
      active,
      created_by: createdBy,
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const config = {
      conversation: true,
      conversation_ids: ["5511999990000@s.whatsapp.net"],
      thread_id: thread,
      segmentation: { idle_gap_s: null },
    };
    const dm = await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: "chan_v",
      event_type: "message",
      params: JSON.stringify(config),
    });
    await database.db
      .insertInto("threads")
      .values({
        id: thread,
        organization_id: ORG,
        title: "WhatsApp",
        description: null,
        status: "failed",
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
        triggerId: dm.id,
        connectionId: "chan_v",
        conversationId: "5511999990000@s.whatsapp.net",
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
    return { automation, thread, segmentId: placed.segmentId };
  };

  describe("a turn the pump drops", () => {
    const runtime = (contextOf: () => Promise<StudioContext | null>) =>
      setChannelSegmentTurnRuntime({
        segments,
        channels,
        automations,
        studioContextFactory: contextOf as never,
      });
    const pump = (segmentId: string) => ({
      organizationId: ORG,
      segmentId,
      firstMessageId: "m-1",
    });

    it("is dropped, not kept for later, when Dex's DM automation was turned off meanwhile", async () => {
      const { automation, segmentId } = await dexDm();
      await automations.update(automation.id, ORG, { active: false });
      runtime(async () => null);
      expect(
        await deliverTurn(pump(segmentId), await took(segments, segmentId)),
      ).toEqual({
        skipped: "automation_off",
      });
      expect(await segments.undelivered(segmentId, 50)).toEqual([]);
    });

    it("is dropped when the chat can't be read as Dex", async () => {
      const { segmentId } = await dexDm();
      runtime(async () => null);
      expect(
        await deliverTurn(pump(segmentId), await took(segments, segmentId)),
      ).toEqual({
        skipped: "channel_unreadable",
      });
    });

    it("is dropped when Dex's DM automation or its trigger was deleted meanwhile", async () => {
      const { automation, segmentId } = await dexDm();
      runtime(async () => null);
      await database.db
        .deleteFrom("automation_triggers")
        .where("automation_id", "=", automation.id)
        .execute();
      expect(
        await deliverTurn(pump(segmentId), await took(segments, segmentId)),
      ).toEqual({
        skipped: "automation_off",
      });

      const other = await dexDm();
      await automations.delete(other.automation.id, ORG);
      expect(
        await deliverTurn(
          pump(other.segmentId),
          await took(segments, other.segmentId),
        ),
      ).toEqual({
        skipped: "segment_gone",
      });
    });
  });

  it("a turn shows what the worker read beside the words only for Dex's DM automation", async () => {
    const ts = new Date();
    const message = {
      id: "m-1",
      ts,
      cursor: { at: ts.toISOString(), id: "m-1" },
      authorId: "p-1",
      authorName: null,
      text: "sim",
      derivedText: "[áudio] sim, pode mandar",
      replyTo: null,
      threadId: null,
    };
    const config = channelMessageConfig(
      JSON.stringify({
        connection_ids: ["chan_v"],
        conversation_ids: ["5511999990000@s.whatsapp.net"],
        thread_id: "thread-1",
      }),
    )!;
    const rt = { dexId: async () => "user_dex" };
    expect(
      await turnMessages(rt, { created_by: "user_dex" }, config, [message]),
    ).toEqual([message]);
    expect(
      await turnMessages(rt, { created_by: "user_1" }, config, [message]),
    ).toEqual([{ ...message, derivedText: null }]);
    expect(
      await turnMessages(
        rt,
        { created_by: "user_dex" },
        { ...config, thread_id: undefined },
        [message],
      ),
    ).toEqual([{ ...message, derivedText: null }]);
  });

  it("skips what the connection's own account wrote", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "m-1", base, 0, {
          authorId: connection.external_id,
        }),
      ],
      base,
    );
    expect(pumps).toEqual([]);
    await dispatch([inserted(connection.id, "m-2", base, 1)], base + 1);
    expect(pumps).toHaveLength(1);
  });

  it("skips a message dated ahead of now, and a trigger on every message", async () => {
    const connection = await connect();
    await trigger(connection.id, { addressed: "any" });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    expect(pumps).toEqual([]);
    await trigger(connection.id);
    await dispatch(
      [inserted(connection.id, "m-2", base, 10 * MINUTE)],
      base + 1000,
    );
    expect(pumps).toEqual([]);
    await dispatch([inserted(connection.id, "m-3", base, 30_000)], base + 1000);
    expect(pumps).toHaveLength(1);
  });

  it("counts the per-conversation rate under the placement lock", async () => {
    const connection = await connect();
    await trigger(connection.id, { per_conversation_per_minute: 2 });
    const base = Date.now();
    await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        dispatch([inserted(connection.id, `m-${i}`, base, i)], base + 10),
      ),
    );
    const [pump] = pumps;
    expect(await segments.undelivered(pump!.segmentId, 50)).toHaveLength(2);
  });

  it("delivers a late copy dated before what was delivered", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-2", base, 2000)], base + 2000);
    const [pump] = pumps;
    const [delivered] = await segments.undelivered(pump!.segmentId, 50);
    await segments.markDelivered(pump!.segmentId, delivered!.cursor);
    // m-1 was said first but reaches Studio after m-2 was delivered.
    await dispatch([inserted(connection.id, "m-1", base, 1000)], base + 3000);
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);
    expect(pumps.at(-1)?.firstMessageId).toBe("m-1");
  });

  it("caps the new segments of an automation in an hour", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const capped = new ChannelSegmentsStorage(database.db, {
      ...CHANNEL_SEGMENT_CAPS,
      newSegmentsPerAutomationPerHour: 2,
    });
    deps = { ...deps, segments: capped };
    const base = Date.now();
    await dispatch(
      [1, 2, 3].map((i) =>
        inserted(connection.id, `m-${i}`, base, i, { threadId: `t-${i}` }),
      ),
      base + 10,
    );
    expect(new Set(pumps.map((p) => p.segmentId)).size).toBe(2);
    // The open segments still take their messages.
    await dispatch(
      [inserted(connection.id, "m-4", base, 4, { threadId: "t-1" })],
      base + 10,
    );
    expect(new Set(pumps.map((p) => p.segmentId)).size).toBe(2);
    expect(pumps).toHaveLength(3);
  });

  it("claims each turn once, within the segment's, automation's and org's hourly caps", async () => {
    const connection = await connect();
    const { automation_id } = await trigger(connection.id);
    const capped = new ChannelSegmentsStorage(database.db, {
      ...CHANNEL_SEGMENT_CAPS,
      turnsPerSegmentPerHour: 2,
      turnsPerOrgPerHour: 3,
    });
    const base = Date.now();
    await dispatch(
      [
        inserted(connection.id, "m-1", base, 0, { threadId: "t-1" }),
        inserted(connection.id, "m-2", base, 1, { threadId: "t-2" }),
      ],
      base,
    );
    const [one, two] = [...new Set(pumps.map((p) => p.segmentId))];
    const claim = (segmentId: string, turnId: string) =>
      capped.claimTurn({
        turnId,
        segmentId,
        automationId: automation_id,
        organizationId: ORG,
      });
    expect(await claim(one!, "turn-1")).toEqual({ claimed: true });
    expect(await claim(one!, "turn-1")).toEqual({ claimed: true });
    expect(await claim(one!, "turn-2")).toEqual({ claimed: true });
    expect(await claim(one!, "turn-3")).toEqual({
      claimed: false,
      why: "segment_turns",
    });
    expect(await claim(two!, "turn-4")).toEqual({ claimed: true });
    expect(await claim(two!, "turn-5")).toEqual({
      claimed: false,
      why: "org_turns",
    });
    // An org that spent its turns opens no more pumps.
    deps = { ...deps, segments: capped };
    pumps = [];
    await dispatch([inserted(connection.id, "m-3", base, 2)], base + 10);
    expect(pumps).toEqual([]);
  });

  it("prunes a conversation's segments idle past the retention", async () => {
    const connection = await connect();
    await trigger(connection.id, { segmentation: { idle_gap_s: 600 } });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const [old] = pumps;
    await sql`UPDATE channel_segments SET last_message_at = now() - interval '40 days'
      WHERE id = ${old!.segmentId}`.execute(database.db);
    await dispatch([inserted(connection.id, "m-2", base, 1000)], base + 1000);
    const rows = await database.db
      .selectFrom("channel_segments")
      .select("id")
      .execute();
    expect(rows.map((r) => r.id)).not.toContain(old!.segmentId);
    expect(rows).toHaveLength(1);
  });
});

/**
 * A conversation shared with another organization through a share key
 * (a virtual connection there): a message ingested under the source
 * connection starts that organization's message triggers on the virtual
 * connection, only when the key grants `events` and reads
 * the conversation; and the pump reads the messages through the key.
 */
describe("message triggers through a shared channel (real Postgres)", () => {
  const SOURCE_ORG = "org_1";
  const SHARED_ORG = "org_456";
  const OTHER_ORG = "org_123";
  const THIRD_ORG = "org_test";
  const vault = new CredentialVault("channel-message-shares-test");
  /** The keys Better Auth would verify right now, and those it was asked
   *  to verify. */
  const keys = new Map<string, VerifiedApiKey>();
  const verified: string[] = [];
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let pumps: SegmentDebounce[];
  let accountChatsFail = false;
  let n = 0;

  /** What opens keys: the boundary is Better Auth's verify. */
  const ctx = () =>
    ({
      vault,
      boundAuth: {
        apiKey: {
          verify: async (k: string) => {
            verified.push(k);
            return keys.get(k) ?? null;
          },
        },
      },
      storage: { channels, organizationSettings },
    }) as unknown as StudioContext;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    segments = new ChannelSegmentsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    keys.clear();
    verified.length = 0;
    forgetOpenedShareKeys();
    pumps = [];
    for (const org of [SOURCE_ORG, SHARED_ORG, OTHER_ORG, THIRD_ORG]) {
      await organizationSettings.upsert(org, {
        flags: { channels_enabled: true },
      });
    }
    accountChatsFail = false;
    setChannelMessageDispatcher({
      automations,
      segments,
      debounceTurn: async (pump) => {
        pumps.push(pump);
      },
      // No plain trigger here: nothing to enqueue.
      fire: async () => {},
      markOffered: (messages) => channels.markOffered(messages),
      transaction: (fn) =>
        database.db.transaction().execute((trx) =>
          fn({
            automations: createAutomationsStorage(trx),
            segments: new ChannelSegmentsStorage(trx),
          }),
        ),
      shares: (organizationId, conversations) =>
        eventShares(
          {
            channels: Object.assign(Object.create(channels), {
              channelAccountChats: (
                ...a: Parameters<ChannelsStorage["channelAccountChats"]>
              ) =>
                accountChatsFail
                  ? Promise.reject(new Error("db hiccup"))
                  : channels.channelAccountChats(...a),
            }) as ChannelsStorage,
            listening: (virtuals) =>
              listeningConnections(automations, virtuals),
            context: async () => ctx(),
          },
          organizationId,
          conversations,
        ),
    });
  });

  afterEach(() => {
    setChannelMessageDispatcher(null);
    delete process.env[DM_SOURCE_CONNECTION_ENV];
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  /** The source connection, with `group-1` shared through a label and
   *  `group-2` not. */
  const source = async () => {
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: `+55119${String(++n).padStart(8, "0")}`,
    });
    if (!created) throw new Error("connection not created");
    const connection = created.connection;
    for (const id of ["group-1", "group-2"]) {
      await channels.ensureConversation(SOURCE_ORG, connection.id, {
        id,
        kind: "group",
      });
    }
    const label = await channels.createLabel(SOURCE_ORG, {
      key: "customer",
      value: `acme-${n}`,
    });
    const other = await channels.createLabel(SOURCE_ORG, {
      key: "customer",
      value: `globex-${n}`,
    });
    await channels.labelConversation(SOURCE_ORG, {
      connectionId: connection.id,
      conversationId: "group-1",
      add: [label.value!.id],
      remove: [],
      visibility: "external",
    });
    return {
      connection,
      labelValueId: label.value!.id,
      otherLabelValueId: other.value!.id,
    };
  };

  /** A virtual connection in `organizationId` over `originId`, holding a
   *  share key for `labelValueId`, stored as Better Auth stores it. */
  const share = async (
    organizationId: string,
    originId: string,
    labelValueId: string,
    events: boolean,
    issuer = SOURCE_ORG,
  ) => {
    const plain = `share-key-${++n}`;
    const metadata = shareKeyMetadata(
      { id: issuer, slug: issuer, name: issuer },
      [labelValueId],
      { canSend: true, events },
    );
    keys.set(plain, {
      id: `key_${n}`,
      userId: "user_1",
      permissions: { self: SHARE_KEY_TOOLS },
      metadata,
    });
    const now = new Date().toISOString();
    await sql`
      INSERT INTO apikey (id, name, key, "userId", "createdAt", "updatedAt", metadata)
      VALUES (${`key_${n}`}, ${`key ${n}`}, ${await defaultKeyHasher(plain)},
        'user_1', ${now}, ${now}, ${JSON.stringify(metadata)})
    `.execute(database.db);
    const created = await channels.createVirtualConnection({
      organizationId,
      source: "whatsapp",
      externalId: `key_${n}`,
      createdBy: "user_123",
      encryptedKey: await vault.encrypt(plain),
      originId,
    });
    if (!created) throw new Error("virtual connection not created");
    return { connectionId: created.id, plain };
  };

  /** An automation of `organizationId` with a message trigger on
   *  `connectionId`. */
  const trigger = async (
    organizationId: string,
    connectionId: string,
    config: Record<string, unknown> = {},
  ) => {
    const automation = await automations.create({
      organization_id: organizationId,
      name: "On shared channel messages",
      created_by: "user_123",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `vir_${organizationId}`,
    });
    return automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: connectionId,
      event_type: "message",
      params: JSON.stringify({ conversation: true, ...config }),
    });
  };

  const ingest = (
    connectionId: string,
    messages: [string, string, string?][],
  ) =>
    ingestChannelEvents(
      { db: database.db, channels, orgFs: null },
      { organizationId: SOURCE_ORG, id: connectionId, source: "whatsapp" },
      messages.map(
        ([id, conversationId, authorId]) =>
          ({
            type: "message.upsert",
            message: {
              id,
              conversation_id: conversationId,
              ts: new Date(),
              text: `said in ${conversationId}`,
              author_id: authorId ?? "u-1",
              addressed: true,
            },
          }) as ChannelEvent,
      ),
    );

  it("starts the sharing org's trigger, only for what its key reads and only with events", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    const other = await share(OTHER_ORG, connection.id, labelValueId, false);
    await trigger(SHARED_ORG, shared.connectionId);
    await trigger(OTHER_ORG, other.connectionId);

    await ingest(connection.id, [
      ["m-in", "group-1"],
      ["m-out", "group-2"],
    ]);

    expect(pumps).toHaveLength(1);
    const [pump] = pumps;
    expect(pump?.organizationId).toBe(SHARED_ORG);
    expect(pump?.firstMessageId).toBe("m-in");
    expect(await segments.turnSegment(pump!.segmentId)).toMatchObject({
      organizationId: SHARED_ORG,
      connectionId: shared.connectionId,
      conversationId: "group-1",
    });
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-in"]);
  });

  /** The Dex built-in of `org`, with these overrides on its catch-all;
   *  the catch-all's id. */
  const dexCatchAll = async (
    org: string,
    overrides?: Record<string, unknown>,
  ) => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_dex', 'dex@deco.bot', true, 'Dex', ${now}, ${now})
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    const automationId = await ensureDexAutomation(database.db, {
      organizationId: org,
      dexId: "user_dex",
    });
    if (!automationId) throw new Error("Dex built-in not seeded");
    const { id } = await database.db
      .selectFrom("automation_triggers")
      .select("id")
      .where("automation_id", "=", automationId)
      .where("connection_id", "is", null)
      .executeTakeFirstOrThrow();
    if (overrides) {
      await database.db
        .updateTable("automation_triggers")
        .set({
          params: JSON.stringify({
            conversation: true,
            addressed: "addressed",
            overrides,
          }),
        })
        .where("id", "=", id)
        .execute();
    }
    return id;
  };

  it("a sharing org's Dex built-in takes a shared conversation as on its own channel, by the origin's source", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    // WhatsApp is off by default: the share isn't even opened.
    await dexCatchAll(SHARED_ORG);
    await ingest(connection.id, [["m-off", "group-1"]]);
    expect(pumps).toEqual([]);
    expect(verified).not.toContain(shared.plain);
    // The org turns it on.
    const dex = await dexCatchAll(SHARED_ORG, {
      sources: { whatsapp: { message: true } },
    });
    await ingest(connection.id, [["m-on", "group-1"]]);
    expect(pumps).toHaveLength(1);
    expect(await segments.turnSegment(pumps[0]!.segmentId)).toMatchObject({
      organizationId: SHARED_ORG,
      connectionId: shared.connectionId,
      conversationId: "group-1",
    });
    const placed = await database.db
      .selectFrom("channel_segments")
      .select("trigger_id")
      .where("id", "=", pumps[0]!.segmentId)
      .executeTakeFirstOrThrow();
    expect(placed.trigger_id).toBe(dex);
  });

  it("a sharing org's Dex built-in takes a shared connection the org turned on by id, and leaves one turned off", async () => {
    const { connection, labelValueId } = await source();
    const on = await share(SHARED_ORG, connection.id, labelValueId, true);
    const off = await share(THIRD_ORG, connection.id, labelValueId, true);
    const dex = await dexCatchAll(SHARED_ORG, {
      connections: { [on.connectionId]: true },
    });
    await dexCatchAll(THIRD_ORG, {
      sources: { whatsapp: { message: true } },
      connections: { [off.connectionId]: false },
    });
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(pumps).toHaveLength(1);
    expect(pumps[0]!.organizationId).toBe(SHARED_ORG);
    const placed = await database.db
      .selectFrom("channel_segments")
      .select("trigger_id")
      .where("id", "=", pumps[0]!.segmentId)
      .executeTakeFirstOrThrow();
    expect(placed.trigger_id).toBe(dex);
    expect(verified).not.toContain(off.plain);
  });

  it("the source org's own triggers still fire, once each, beside the shared one", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SOURCE_ORG, connection.id);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-1", "group-1"]]);
    // The hub forwarder's later copy stores nothing new.
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(pumps.map((p) => p.organizationId).sort()).toEqual([
      SOURCE_ORG,
      SHARED_ORG,
    ]);
  });

  it("opens no key of an org without a trigger, nor one whose labels the batch doesn't carry", async () => {
    const { connection, labelValueId, otherLabelValueId } = await source();
    const untriggered = await share(
      OTHER_ORG,
      connection.id,
      labelValueId,
      true,
    );
    const elsewhere = await share(
      SHARED_ORG,
      connection.id,
      otherLabelValueId,
      true,
    );
    const narrowed = await share(THIRD_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, elsewhere.connectionId);
    // On another connection: it can't take this one's messages.
    await trigger(THIRD_ORG, "chan_elsewhere");

    await ingest(connection.id, [["m-1", "group-1"]]);

    expect(pumps).toEqual([]);
    expect(verified).not.toContain(untriggered.plain);
    expect(verified).not.toContain(elsewhere.plain);
    expect(verified).not.toContain(narrowed.plain);
  });

  it("an org with two shares of the conversation takes each message once on the one its trigger is on", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(pumps).toHaveLength(1);
    expect(pumps[0]?.organizationId).toBe(SHARED_ORG);
  });

  it("a key another org issued over this connection's labels starts nothing", async () => {
    const { connection, labelValueId } = await source();
    // Names this org's label, but the source org didn't issue it.
    const foreign = await share(
      SHARED_ORG,
      connection.id,
      labelValueId,
      true,
      THIRD_ORG,
    );
    await trigger(SHARED_ORG, foreign.connectionId);
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(verified).toContain(foreign.plain);
    expect(pumps).toEqual([]);
  });

  it("never offers the account's own messages, so a reply through the share doesn't come back", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    // Every message is addressed; "any" starts nothing (see the module doc).
    await trigger(SHARED_ORG, shared.connectionId);
    const account = connection.external_id.replace(/\D/g, "");
    await ingest(connection.id, [
      ["m-own", "group-1", connection.external_id],
      ["m-own-jid", "group-1", `${account}@s.whatsapp.net`],
      ["m-theirs", "group-1", "u-1"],
    ]);
    expect(pumps).toHaveLength(1);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-theirs"]);
  });

  it("in a shared 1:1 chat, what someone says is addressed to the account and its own sends are not", async () => {
    const { connection, labelValueId } = await source();
    await channels.ensureConversation(SOURCE_ORG, connection.id, {
      id: "dm-1",
      kind: "direct",
    });
    await channels.labelConversation(SOURCE_ORG, {
      connectionId: connection.id,
      conversationId: "dm-1",
      add: [labelValueId],
      remove: [],
      visibility: "external",
    });
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, shared.connectionId);
    // As the hub forwards them: nothing says whom they're addressed to.
    const message = (id: string, conversationId: string, authorId?: string) =>
      ({
        type: "message.upsert",
        message: {
          id,
          conversation_id: conversationId,
          ts: new Date(),
          text: "hi",
          ...(authorId ? { author_id: authorId } : {}),
        },
      }) as ChannelEvent;
    await ingestChannelEvents(
      { db: database.db, channels, orgFs: null },
      { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
      [
        message("m-said", "dm-1", "u-1"),
        // The number's own reply, sent through the Cloud API.
        message("m-sent", "dm-1"),
        message("m-group", "group-1", "u-1"),
      ],
    );
    expect(pumps).toHaveLength(1);
    expect(pumps[0]?.organizationId).toBe(SHARED_ORG);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-said"]);
    // The worker's own copy then says it is addressed: offered again, and
    // the trigger the hub's copy already started takes it once.
    await ingestChannelEvents(
      { db: database.db, channels, orgFs: null },
      { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
      [
        {
          type: "message.upsert",
          message: {
            id: "m-said",
            conversation_id: "dm-1",
            ts: new Date(Date.now() - 1000),
            text: "hi",
            author_id: "u-1",
            addressed: true,
          },
        } as ChannelEvent,
      ],
    );
    expect(new Set(pumps.map(turnKey)).size).toBe(1);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-said"]);
  });

  it("a key revoked between the message and its turn leaves nothing to read", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(pumps).toHaveLength(1);
    const target = {
      connectionId: shared.connectionId,
      conversationId: "group-1",
    };
    forgetOpenedShareKeys();
    expect(await eventReadSource(ctx(), SHARED_ORG, target)).not.toBeNull();

    keys.delete(shared.plain);
    forgetOpenedShareKeys();
    // The pump drops the batch as unreadable.
    expect(await eventReadSource(ctx(), SHARED_ORG, target)).toBeNull();
  });

  it("a founder's DM automation takes nothing sent before it was made, then answers as Dex in the worker's thread", async () => {
    const DEX = "user_dex";
    const PHONE = "5511999990000";
    const DM = `${PHONE}@s.whatsapp.net`;
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', ${now}, ${now})
    `.execute(database.db);
    const { connection, labelValueId } = await source();
    await channels.ensureConversation(SOURCE_ORG, connection.id, {
      id: DM,
      kind: "direct",
    });
    await channels.labelConversation(SOURCE_ORG, {
      connectionId: connection.id,
      conversationId: DM,
      add: [labelValueId],
      remove: [],
      visibility: "external",
    });
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    expect(
      await ensureDmAutomation(database.db, {
        organizationId: SHARED_ORG,
        dexId: DEX,
        connectionId: shared.connectionId,
        account: { channel: "whatsapp", accountId: PHONE },
      }),
    ).toBe("added");
    // The thread the worker keeps for the chat, made as Dex.
    const threadId = dmThreadId({
      bot: connection.external_id,
      phone: PHONE,
      chat: DM,
      organizationId: SHARED_ORG,
    });
    await database.db
      .insertInto("threads")
      .values({
        id: threadId,
        organization_id: SHARED_ORG,
        title: "WhatsApp",
        description: null,
        status: "completed",
        virtual_mcp_id: `decopilot_${SHARED_ORG}`,
        hidden: false,
        created_at: now,
        updated_at: now,
        created_by: DEX,
        updated_by: null,
      })
      .execute();
    const say = (id: string, ts: Date) =>
      ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
        [
          {
            type: "message.upsert",
            message: {
              id,
              conversation_id: DM,
              ts,
              text: "oi",
              author_id: `${PHONE}@s.whatsapp.net`,
            },
          } as ChannelEvent,
        ],
      );
    const segmentRows = () =>
      database.db.selectFrom("channel_segments").selectAll().execute();

    // Sent before its trigger was made: no segment, no turn.
    await say("m-before", new Date(Date.now() - 60_000));
    expect(pumps).toEqual([]);
    expect(await segmentRows()).toEqual([]);

    await say("m-after", new Date());
    expect(pumps).toHaveLength(1);
    const [pump] = pumps;
    expect(pump?.organizationId).toBe(SHARED_ORG);
    expect(await segments.turnSegment(pump!.segmentId)).toMatchObject({
      connectionId: shared.connectionId,
      conversationId: DM,
      threadId,
    });
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-after"]);
  });

  it("a trigger an earlier release stamped pending takes what was sent from when Studio took the chats over", async () => {
    const { say, dexTrigger } = await founderDm("5511999990003");
    const dex = await dexTrigger(SHARED_ORG);
    await sql`UPDATE automation_triggers
      SET created_at = '2099-01-01T00:00:00.000Z' WHERE id = ${dex.id}`.execute(
      database.db,
    );
    await say("m-1");
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
  });

  /**
   * A founder's DM on the number's connection (the DM source), labeled
   * with the account, shared into the org the account is mapped to and
   * into one it was in before, each with Dex's DM automation.
   */
  const founderDm = async (phone: string) => {
    const DEX = "user_dex";
    const DM = `${phone}@s.whatsapp.net`;
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', ${now}, ${now})
      ON CONFLICT DO NOTHING
    `.execute(database.db);
    const { connection } = await source();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    await channels.ensureConversation(SOURCE_ORG, connection.id, {
      id: DM,
      kind: "direct",
    });
    const label = await channels.createLabel(SOURCE_ORG, {
      key: "channel-account",
      value: `whatsapp:${phone}`,
    });
    await channels.labelConversation(SOURCE_ORG, {
      connectionId: connection.id,
      conversationId: DM,
      add: [label.value!.id],
      remove: [],
      visibility: "external",
    });
    // Its org now, and the one it was in before a claim moved it.
    const mapped = await share(
      SHARED_ORG,
      connection.id,
      label.value!.id,
      true,
    );
    const left = await share(OTHER_ORG, connection.id, label.value!.id, true);
    for (const [org, channel] of [
      [SHARED_ORG, mapped.connectionId],
      [OTHER_ORG, left.connectionId],
    ] as const) {
      await ensureDmAutomation(database.db, {
        organizationId: org,
        dexId: DEX,
        connectionId: channel,
        account: { channel: "whatsapp", accountId: phone },
      });
    }
    const mapTo = (org: string) =>
      database.db
        .insertInto("channel_accounts")
        .values({
          channel: "whatsapp",
          account_id: phone,
          user_id: "user_123",
          organization_id: org,
        })
        .onConflict((oc) =>
          oc
            .columns(["channel", "account_id"])
            .doUpdateSet({ organization_id: org }),
        )
        .execute();
    await mapTo(SHARED_ORG);
    const thread = async (
      org: string,
      createdBy = DEX,
      id: string = crypto.randomUUID(),
    ) => {
      await database.db
        .insertInto("threads")
        .values({
          id,
          organization_id: org,
          title: "WhatsApp",
          description: null,
          status: "completed",
          virtual_mcp_id: `decopilot_${org}`,
          hidden: false,
          created_at: now,
          updated_at: now,
          created_by: createdBy,
          updated_by: null,
        })
        .execute();
      return id;
    };
    /** The chat's thread in `org`, as `ensureDmAutomation` names it. */
    const dmThread = (org: string) =>
      thread(
        org,
        DEX,
        dmThreadId({
          bot: connection.external_id,
          phone,
          chat: DM,
          organizationId: org,
        }),
      );
    const say = async (
      id: string,
      extra: Record<string, unknown> = {},
      at = new Date(),
    ) => {
      const result = await ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
        [
          {
            type: "message.upsert",
            message: {
              id,
              conversation_id: DM,
              ts: at,
              text: "sim",
              author_id: "p-1",
              ...extra,
            },
          } as ChannelEvent,
        ],
      );
      expect(result.ok).toBe(true);
    };
    const dexTrigger = async (org: string) =>
      database.db
        .selectFrom("automation_triggers as t")
        .innerJoin("automations as a", "a.id", "t.automation_id")
        .select([
          "t.id",
          "t.connection_id",
          "t.event_type",
          "t.params",
          "a.id as automation_id",
        ])
        .where("a.organization_id", "=", org)
        .where("a.created_by", "=", DEX)
        // The chat's, not the Dex built-in's on every connection.
        .where("t.connection_id", "is not", null)
        .executeTakeFirstOrThrow();
    return {
      DEX,
      DM,
      connection,
      mapped,
      left,
      mapTo,
      thread,
      dmThread,
      say,
      dexTrigger,
    };
  };

  it("a founder's DM is answered once, in the org its account is mapped to, in the chat's thread", async () => {
    const { connection, mapped, left, mapTo, dmThread, say } =
      await founderDm("5511999990001");
    const kept = await dmThread(SHARED_ORG);

    await say("m-1", {
      derived_text: "[daily de hoje] Novo banner — prévia: https://x.test",
    });
    // Another copy (a retry, the hub's) is not taken again.
    await say("m-1");
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
    const segmentId = pumps[0]!.segmentId;
    expect(await segments.turnSegment(segmentId)).toMatchObject({
      connectionId: mapped.connectionId,
      threadId: kept,
    });
    expect(
      await segments.undelivered(segmentId, 50, {
        organizationId: SOURCE_ORG,
        connectionId: connection.id,
      }),
    ).toMatchObject([
      {
        id: "m-1",
        text: "sim",
        derivedText: "[daily de hoje] Novo banner — prévia: https://x.test",
      },
    ]);

    // Moved: the org it left takes nothing more, the new one does.
    pumps.length = 0;
    await mapTo(OTHER_ORG);
    const own = await dmThread(OTHER_ORG);
    await say("m-2");
    expect(pumps.map((p) => p.organizationId)).toEqual([OTHER_ORG]);
    expect(await segments.turnSegment(pumps[0]!.segmentId)).toMatchObject({
      connectionId: left.connectionId,
      threadId: own,
    });
    // Unmapped: no org takes it.
    pumps.length = 0;
    await database.db
      .deleteFrom("channel_accounts")
      .where("account_id", "=", "5511999990001")
      .execute();
    await say("m-3");
    expect(pumps).toEqual([]);
  });

  it("a message an earlier worker still marks handed over, naming its own thread, is taken like any other", async () => {
    const { thread, dmThread, say } = await founderDm("5511999990002");
    const kept = await dmThread(SHARED_ORG);
    const workers = await thread(SHARED_ORG);
    await say("m-1", { handed_over: true, agent_thread_id: workers });
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
    expect(await segments.turnSegment(pumps[0]!.segmentId)).toMatchObject({
      threadId: kept,
    });
  });

  it("another automation of the mapped org on the chat takes it too", async () => {
    const { mapped, say } = await founderDm("5511999990004");
    await trigger(SHARED_ORG, mapped.connectionId);
    await say("m-1");
    expect(pumps.map((p) => p.organizationId)).toEqual([
      SHARED_ORG,
      SHARED_ORG,
    ]);
    expect(new Set(pumps.map((p) => p.segmentId)).size).toBe(2);
  });

  it("concurrent provisionings make one Dex DM automation", async () => {
    const { DEX, mapped, dexTrigger } = await founderDm("5511999990020");
    const dex = await dexTrigger(SHARED_ORG);
    await database.db
      .deleteFrom("automations")
      .where("id", "=", dex.automation_id)
      .execute();
    // Connections open for each call, so none runs ahead on the only one.
    await Promise.all(
      [1, 2, 3].map(() => sql`select pg_sleep(0.05)`.execute(database.db)),
    );
    const ensure = () =>
      ensureDmAutomation(database.db, {
        organizationId: SHARED_ORG,
        dexId: DEX,
        connectionId: mapped.connectionId,
        account: { channel: "whatsapp", accountId: "5511999990020" },
      });
    expect((await Promise.all([ensure(), ensure(), ensure()])).sort()).toEqual([
      "added",
      "present",
      "present",
    ]);
    const made = await database.db
      .selectFrom("automations")
      .select("id")
      .where("organization_id", "=", SHARED_ORG)
      .where("created_by", "=", DEX)
      .execute();
    expect(made).toHaveLength(1);
  });

  it("the direct chats not read leave every share's messages offered", async () => {
    const { say } = await founderDm("5511999990012");
    accountChatsFail = true;
    // Which org the account is mapped to isn't known: both shares take it.
    await say("m-1");
    expect(pumps.map((p) => p.organizationId).sort()).toEqual(
      [OTHER_ORG, SHARED_ORG].sort(),
    );

    pumps.length = 0;
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-in", "group-1"]]);
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
  });

  it("the pump reads the shared conversation through the key", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    const plain = await share(OTHER_ORG, connection.id, labelValueId, false);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-in", "group-1"]]);
    const [pump] = pumps;

    const from = await eventReadSource(ctx(), SHARED_ORG, {
      connectionId: shared.connectionId,
      conversationId: "group-1",
    });
    expect(from).toEqual({
      organizationId: SOURCE_ORG,
      connectionId: connection.id,
    });
    expect(
      await segments.undelivered(pump!.segmentId, 50, from!),
    ).toMatchObject([{ id: "m-in", text: "said in group-1", authorId: "u-1" }]);

    // Outside the key's scope, or without events: nothing to read.
    expect(
      await eventReadSource(ctx(), SHARED_ORG, {
        connectionId: shared.connectionId,
        conversationId: "group-2",
      }),
    ).toBeNull();
    expect(
      await eventReadSource(ctx(), OTHER_ORG, {
        connectionId: plain.connectionId,
        conversationId: "group-1",
      }),
    ).toBeNull();
    // A connection of the org's own reads its own rows.
    expect(
      await eventReadSource(ctx(), SOURCE_ORG, {
        connectionId: connection.id,
        conversationId: "group-2",
      }),
    ).toEqual({ organizationId: SOURCE_ORG, connectionId: connection.id });
  });
});
