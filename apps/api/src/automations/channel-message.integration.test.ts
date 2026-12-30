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
import { rm } from "node:fs/promises";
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
  ChannelEventSchema,
  ChannelsStorage,
  type InsertedMessage,
} from "../storage/channels";
import {
  dmCutoverAt,
  dmThreadId,
  DM_SOURCE_CONNECTION_ENV,
  ensureDmAutomation,
  setDmCutoverForTest,
} from "../tools/channel-accounts/dm-channel";
import { dexUserId } from "../auth/bot-role";
import { channelOrgFs } from "../tools/channels/channel-org-fs";
import { ingestChannelEvents } from "../tools/channels/ingest-events";
import { copySharedMedia } from "../tools/channels/shared-media";
import {
  eventReadSource,
  eventShares,
  forgetOpenedShareKeys,
  shareKeyMetadata,
} from "../tools/channels/virtual";
import { SHARE_KEY_TOOLS } from "../tools/channels/share-key-tools";
import { defaultKeyHasher } from "@better-auth/api-key";
import { ensureDexAutomation } from "./builtin";
import { filesOnTheWay, messageFiles } from "./channel-files";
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
  dispatchIngestedMessages,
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

  it("a message is offered again when a later copy first says what it replies to, and starts one turn", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const ts = new Date();
    const store = async (replyTo?: string) =>
      (
        await channels.ingest(ORG, connection.id, [
          {
            type: "message.upsert",
            message: {
              id: "m-1",
              conversation_id: "group-1",
              ts,
              text: "@dex oi",
              author_id: "u-1",
              addressed: true,
              ...(replyTo ? { reply_to: replyTo } : {}),
            },
          } as ChannelEvent,
        ])
      ).inserted;
    const offer = async (replyTo?: string) => {
      const inserted = await store(replyTo);
      await dispatchIngestedMessages(ORG, "whatsapp", {
        addressed: [],
        inserted,
      });
      return inserted.length;
    };
    expect(await offer()).toBe(1);
    expect(await offer()).toBe(0);
    expect(await offer("m-0")).toBe(1);
    expect(await offer("m-0")).toBe(0);
    expect(distinctPumps().size).toBe(1);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);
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

  it("a take of the turn that was looked at leaves what arrived since to the next one", async () => {
    const connection = await connect();
    await trigger(connection.id);
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const segmentId = pumps[0]!.segmentId;
    await sql`UPDATE channel_segment_messages
      SET created_at = created_at - interval '2 minutes'
      WHERE segment_id = ${segmentId}`.execute(database.db);
    await dispatch([inserted(connection.id, "m-2", base, 1)], base + 1);
    const next = await segments.nextTurn(segmentId, 50, MINUTE);
    expect(next).toEqual({ size: 2, recent: ["m-2"] });

    await dispatch([inserted(connection.id, "m-3", base, 2)], base + 2);
    const taken = await segments.take(segmentId, next.size, LONG_AGO);
    expect(taken).toMatchObject({ through: { id: "m-2" }, more: true });
    expect(await segments.nextTurn(segmentId, 50, MINUTE)).toEqual({
      size: 1,
      recent: ["m-3"],
    });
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
  let pumps: SegmentDebounce[];
  let pumpFails = false;
  let dexFails = false;
  let dexMissing = false;
  let placeFails = false;
  let sharesFail = false;
  let accountChatsFail = false;
  let handoversFail = false;
  /** Holds a hand-over's placement, inside its transaction, until settled. */
  let placeHeld: Promise<void> = Promise.resolve();
  let n = 0;

  /** What opens keys: the boundary is Better Auth's verify. */
  const ctx = () =>
    ({
      db: database.db,
      vault,
      boundAuth: {
        apiKey: {
          verify: async (k: string) => {
            verified.push(k);
            return keys.get(k) ?? null;
          },
        },
      },
      storage: { channels },
    }) as unknown as StudioContext;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    segments = new ChannelSegmentsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    keys.clear();
    verified.length = 0;
    forgetOpenedShareKeys();
    pumps = [];
    // The cutover a minute from now: a message dated past it is still
    // within the dispatcher's clock skew.
    setDmCutoverForTest(Date.now() + 60_000);
    pumpFails = false;
    dexFails = false;
    dexMissing = false;
    placeFails = false;
    sharesFail = false;
    accountChatsFail = false;
    handoversFail = false;
    placeHeld = Promise.resolve();
    setChannelMessageDispatcher({
      automations,
      segments: Object.assign(Object.create(segments), {
        handedOver: (...a: Parameters<typeof segments.handedOver>) =>
          handoversFail
            ? Promise.reject(new Error("db hiccup"))
            : segments.handedOver(...a),
      }) as ChannelSegmentsStorage,
      debounceTurn: async (pump) => {
        if (pumpFails) throw new Error("queue down");
        pumps.push(pump);
      },
      // No plain trigger here: nothing to enqueue.
      fire: async () => {},
      markOffered: (messages) => channels.markOffered(messages),
      dexId: async () => {
        if (dexFails) throw new Error("db down");
        return dexMissing ? null : dexUserId(database.db);
      },
      transaction: (fn) =>
        database.db.transaction().execute((trx) => {
          const tx = new ChannelSegmentsStorage(trx);
          return fn({
            automations: createAutomationsStorage(trx),
            segments: Object.assign(tx, {
              place: async (...a: Parameters<typeof tx.place>) => {
                await placeHeld;
                const placed =
                  await ChannelSegmentsStorage.prototype.place.apply(tx, a);
                if (placeFails) {
                  placeFails = false;
                  throw new Error("placement lost");
                }
                return placed;
              },
            }),
          });
        }),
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
            context: async () => {
              if (sharesFail) throw new Error("context not built");
              return ctx();
            },
          },
          organizationId,
          conversations,
        ),
    });
  });

  afterEach(() => {
    setChannelMessageDispatcher(null);
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    setDmCutoverForTest(null);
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

  it("a starter added to the Dex built-in takes only its conversations, and once where Dex is on for the connection too", async () => {
    const { connection } = await source();
    await dexCatchAll(SOURCE_ORG);
    const dex = await ensureDexAutomation(database.db, {
      organizationId: SOURCE_ORG,
    });
    await automations.addTrigger({
      automation_id: dex!,
      type: "channel_trigger",
      connection_id: connection.id,
      event_type: "message",
      params: JSON.stringify({
        conversation: true,
        conversation_ids: ["group-2"],
      }),
    });
    await ingest(connection.id, [
      ["m-1", "group-2"],
      ["m-2", "group-1"],
    ]);
    expect(pumps).toHaveLength(1);
    const { segmentId } = pumps[0]!;
    expect(await segments.turnSegment(segmentId)).toMatchObject({
      organizationId: SOURCE_ORG,
      connectionId: connection.id,
      conversationId: "group-2",
    });

    await dexCatchAll(SOURCE_ORG, { connections: { [connection.id]: true } });
    pumps = [];
    await ingest(connection.id, [["m-3", "group-2"]]);
    expect(pumps.map((p) => p.segmentId)).toEqual([segmentId]);
    expect(
      (await segments.undelivered(segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1", "m-3"]);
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

  it("a founder's DM automation takes nothing before the cutover, then answers as Dex in the worker's thread", async () => {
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

    // Before the cutover the worker answers: no segment, no turn.
    await say("m-before", new Date());
    expect(pumps).toEqual([]);
    expect(await segmentRows()).toEqual([]);

    await say("m-after", new Date(dmCutoverAt() + 1000));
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
    const ts = new Date(dmCutoverAt() + 1000);
    const say = async (
      id: string,
      extra: {
        derived_text?: string;
        agent_thread_id?: string;
        handed_over?: true;
      },
      at = ts,
      deps: Partial<Parameters<typeof ingestChannelEvents>[0]> = {},
    ) => {
      const result = await ingestChannelEvents(
        { db: database.db, channels, orgFs: null, ...deps },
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
      return result.ok ? result.handed : null;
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
      say,
      dexTrigger,
    };
  };

  it("a founder's DM is answered from the worker's hand-over only, in the org its account is mapped to, in the worker's thread, once", async () => {
    const { connection, mapped, left, mapTo, thread, say, DM } =
      await founderDm("5511999990001");
    // The thread the worker keeps for the chat (a reset gave it a new id),
    // made as Dex.
    const kept = await thread(SHARED_ORG);

    // The hub's copy, first, starts nothing; the worker's hand-over, after
    // it, starts one turn in the mapped org, with the worker's context and
    // thread. A retried hand-over is taken already; the hub's again, nothing.
    expect(await say("m-1", {})).toBeUndefined();
    expect(pumps).toEqual([]);
    const handed = {
      derived_text: "[daily de hoje] Novo banner — prévia: https://x.test",
      agent_thread_id: kept,
      handed_over: true,
    } as const;
    expect(await say("m-1", handed)).toBe(1);
    expect(await say("m-1", handed)).toBe(1);
    expect(await say("m-1", {})).toBeUndefined();
    // The retry starts the same pump again: one, in the mapped org.
    expect([...new Set(pumps.map(turnKey))]).toHaveLength(1);
    expect(pumps.map((p) => p.organizationId)).toEqual([
      SHARED_ORG,
      SHARED_ORG,
    ]);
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

    // Reset at the worker: the segment follows the thread it has now.
    const fresh = await thread(SHARED_ORG);
    expect(
      await say("m-2", { agent_thread_id: fresh, handed_over: true }),
    ).toBe(1);
    expect(await segments.turnSegment(segmentId)).toMatchObject({
      threadId: fresh,
    });
    // A late retry of the first, still naming the old thread, doesn't move
    // it back.
    expect(await say("m-1", handed)).toBe(1);
    expect(await segments.turnSegment(segmentId)).toMatchObject({
      threadId: fresh,
    });

    // Moved: the org it left takes nothing more, the new one does, in the
    // automation's own thread when the worker's isn't one it may write.
    pumps.length = 0;
    await mapTo(OTHER_ORG);
    const own = await thread(
      OTHER_ORG,
      "user_dex",
      dmThreadId({
        bot: connection.external_id,
        phone: "5511999990001",
        chat: DM,
        organizationId: OTHER_ORG,
      }),
    );
    expect(
      await say("m-3", { agent_thread_id: fresh, handed_over: true }),
    ).toBe(1);
    expect(pumps.map((p) => p.organizationId)).toEqual([OTHER_ORG]);
    expect(await segments.turnSegment(pumps[0]!.segmentId)).toMatchObject({
      connectionId: left.connectionId,
      threadId: own,
    });
    // Unmapped: no org, and the worker hears none took it.
    pumps.length = 0;
    await database.db
      .deleteFrom("channel_accounts")
      .where("account_id", "=", "5511999990001")
      .execute();
    expect(await say("m-4", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
  });

  it("only Dex's DM automation takes a hand-over in the chat, so the worker answers whatever else would", async () => {
    const { mapped, say, dexTrigger } = await founderDm("5511999990002");
    // The founder's own automation on the chat takes none: it would answer
    // beside the worker when Dex's doesn't.
    await trigger(SHARED_ORG, mapped.connectionId);
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
    // Dex's, edited out of its shape (no thread of its own now): it takes
    // none either, and the worker answers.
    const dex = await dexTrigger(SHARED_ORG);
    const { thread_id: _thread, ...edited } = JSON.parse(dex.params ?? "{}");
    await database.db
      .updateTable("automation_triggers")
      .set({ params: JSON.stringify(edited) })
      .where("id", "=", dex.id)
      .execute();
    pumps.length = 0;
    expect(await say("m-2", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
    await database.db
      .deleteFrom("automations")
      .where("id", "=", dex.automation_id)
      .execute();
    expect(await say("m-3", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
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

  it("a second Dex-shaped automation on the chat can't also take a hand-over", async () => {
    const { DEX, say, dexTrigger } = await founderDm("5511999990021");
    // A duplicate of Dex's, as a race before the lock could have made it.
    const dex = await dexTrigger(SHARED_ORG);
    const original = await database.db
      .selectFrom("automations")
      .selectAll()
      .where("id", "=", dex.automation_id)
      .executeTakeFirstOrThrow();
    const twin = await automations.create({
      organization_id: SHARED_ORG,
      name: original.name,
      active: true,
      created_by: DEX,
      messages: original.messages,
      models: original.models,
      virtual_mcp_id: original.virtual_mcp_id,
    });
    const twinTrigger = await automations.addTrigger({
      automation_id: twin.id,
      type: "channel_trigger",
      connection_id: dex.connection_id,
      event_type: dex.event_type,
      params: dex.params ?? "{}",
    });
    await sql`UPDATE automation_triggers SET created_at = t.created_at
      FROM automation_triggers t
      WHERE automation_triggers.id = ${twinTrigger.id} AND t.id = ${dex.id}`.execute(
      database.db,
    );
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(await say("m-1", { handed_over: true })).toBe(1);
    // One take, one pump (started again by the retry), one segment.
    expect([...new Set(pumps.map(turnKey))]).toHaveLength(1);
    const takes = await database.db
      .selectFrom("channel_handovers")
      .select("trigger_id")
      .execute();
    expect(takes).toHaveLength(1);
    const placed = await database.db
      .selectFrom("channel_segments")
      .select("trigger_id")
      .execute();
    expect(placed.map((r) => r.trigger_id)).toEqual([takes[0]!.trigger_id]);
    const claims = await database.db
      .selectFrom("automation_trigger_fires")
      .select("trigger_id")
      .where("trigger_id", "in", [dex.id, twinTrigger.id])
      .execute();
    expect(claims.map((r) => r.trigger_id)).toEqual([takes[0]!.trigger_id]);
  });

  it("a hand-over whose pump doesn't start is not settled, so it is sent again, and the retry starts it", async () => {
    const { say } = await founderDm("5511999990003");
    pumpFails = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    pumpFails = false;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toHaveLength(1);
    expect(
      (await segments.undelivered(pumps[0]!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);
  });

  it("a copy of a hand-over sent while the first is still being decided waits for it", async () => {
    const { say } = await founderDm("5511999990010");
    let release = () => {};
    placeHeld = new Promise((r) => {
      release = r;
    });
    const first = say("m-1", { handed_over: true });
    await new Promise((r) => setTimeout(r, 100));
    let secondDone = false;
    const second = say("m-1", { handed_over: true }).then((n) => {
      secondDone = true;
      return n;
    });
    await new Promise((r) => setTimeout(r, 200));
    // The second waits on the first's claim, not taking it as decided.
    expect(secondDone).toBe(false);
    placeFails = true;
    release();
    // The first's placement failed, its claim went with it: not settled
    // (the source asks again, and no one answers beside the take), and the
    // second decides afresh and takes it.
    await expect(first).rejects.toThrow("not settled");
    expect(await second).toBe(1);
    expect([...new Set(pumps.map(turnKey))]).toHaveLength(1);
  });

  it("a hand-over whose trigger throws inside its transaction is never answered 'none took it'; the retry takes it, once", async () => {
    const { say } = await founderDm("5511999990009");
    // Thrown inside the transaction (a deadlock, a lock timeout): rolled
    // back, no claim. Not "none took it", or the worker would answer the
    // founder and the retry's take would answer again.
    placeFails = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    expect(pumps).toEqual([]);
    // The worker asks again: Dex takes it, so only Studio answers.
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toHaveLength(1);
    // A retry of one taken that fails on the way is not "none took it".
    placeFails = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    expect(await say("m-1", { handed_over: true })).toBe(1);
  });

  it("a hand-over taken stays taken on a retry, by that trigger alone, whatever changed since", async () => {
    const { say, dexTrigger, mapTo, left } = await founderDm("5511999990013");
    expect(await say("m-1", { handed_over: true })).toBe(1);
    const [first] = pumps;
    const dex = await dexTrigger(SHARED_ORG);
    // Dex's trigger edited out of its shape, the account moved to another
    // org whose Dex would take it, and the share's key not opening: each
    // retry says taken, starts only its pump again, and nothing else takes
    // it.
    const { thread_id: _thread, ...edited } = JSON.parse(dex.params ?? "{}");
    await database.db
      .updateTable("automation_triggers")
      .set({ params: JSON.stringify(edited) })
      .where("id", "=", dex.id)
      .execute();
    await mapTo(OTHER_ORG);
    pumps.length = 0;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps.map(turnKey)).toEqual([turnKey(first!)]);
    // The other org's Dex takes what is new.
    expect(await say("m-2", { handed_over: true })).toBe(1);
    expect(
      (await segments.turnSegment(pumps.at(-1)!.segmentId))?.connectionId,
    ).toBe(left.connectionId);

    // Turned off, or its share's key no longer opening: still taken, and
    // its pump started again (a no-op once it ran; one that never did drops
    // it).
    await database.db
      .updateTable("automations")
      .set({ active: false })
      .where("id", "=", dex.automation_id)
      .execute();
    keys.clear();
    forgetOpenedShareKeys();
    pumps.length = 0;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toEqual([first!]);
  });

  /** The pump run for real. */
  const runPump = async (pump: SegmentDebounce) => {
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: (async () => null) as never,
    });
    return deliverTurn(pump, await took(segments, pump.segmentId));
  };

  it("a hand-over taken stays taken once Dex's trigger is deleted, and its turn is dropped", async () => {
    const { say, dexTrigger } = await founderDm("5511999990014");
    // Taken, its answer lost on the way: the trigger is deleted, and a
    // retry still says taken, its pump started again.
    expect(await say("m-1", { handed_over: true })).toBe(1);
    const [first] = pumps;
    const dex = await dexTrigger(SHARED_ORG);
    await database.db
      .deleteFrom("automation_triggers")
      .where("id", "=", dex.id)
      .execute();
    pumps.length = 0;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toEqual([first!]);
    expect(await runPump(first!)).toEqual({ skipped: "automation_off" });
  });

  it("a hand-over placed with no pump, its automation deleted since, is still taken by it alone, and its turn is dropped", async () => {
    const { say, dexTrigger, mapped } = await founderDm("5511999990016");
    const dex = await dexTrigger(SHARED_ORG);
    // Placed with no pump, then the whole automation deleted and Dex's made
    // again: still taken by the first, none other takes it, and its pump
    // finds the segment gone and tells the founder.
    pumpFails = true;
    await expect(say("m-2", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    pumpFails = false;
    await database.db
      .deleteFrom("automations")
      .where("id", "=", dex.automation_id)
      .execute();
    await ensureDmAutomation(database.db, {
      organizationId: SHARED_ORG,
      dexId: "user_dex",
      connectionId: mapped.connectionId,
      account: { channel: "whatsapp", accountId: "5511999990016" },
    });
    // What took it can't be read: not settled, and the new automation
    // doesn't take it meanwhile.
    handoversFail = true;
    await expect(say("m-2", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    handoversFail = false;
    expect(pumps).toEqual([]);
    pumps.length = 0;
    expect(await say("m-2", { handed_over: true })).toBe(1);
    expect(pumps).toHaveLength(1);
    expect(
      await database.db.selectFrom("channel_segments").selectAll().execute(),
    ).toEqual([]);
    expect(await runPump(pumps[0]!)).toEqual({ skipped: "segment_gone" });
  });

  it("a hand-over deleted since it was taken is still taken, and its turn still goes; one never taken is taken by none", async () => {
    const { say, connection, DM } = await founderDm("5511999990015");
    const remove = (id: string) =>
      ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
        [
          {
            type: "message.delete",
            message: { id, conversation_id: DM },
          } as ChannelEvent,
        ],
      );
    expect(await say("m-1", { handed_over: true })).toBe(1);
    const [first] = pumps;
    await remove("m-1");
    pumps.length = 0;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toEqual([first!]);
    // The pump delivers it still, without its words.
    expect(
      await segments.undelivered(first!.segmentId, 50, {
        organizationId: SOURCE_ORG,
        connectionId: connection.id,
      }),
    ).toMatchObject([{ id: "m-1", text: null }]);

    // Deleted before any copy was taken: nothing in Studio answers it.
    expect(await say("m-2", {})).toBeUndefined();
    await remove("m-2");
    pumps.length = 0;
    expect(await say("m-2", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
  });

  it("a hand-over is not settled when Dex's user can't be read, and taken by none when there is no Dex", async () => {
    const { say } = await founderDm("5511999990008");
    dexFails = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    expect(pumps).toEqual([]);
    dexFails = false;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    // Taken before: a retry that can't read Dex's user says so, not 0.
    dexFails = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    dexFails = false;
    dexMissing = true;
    pumps.length = 0;
    expect(await say("m-2", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
  });

  it("a hand-over is not settled when the shares or the direct chats can't be read; one taken before is still taken where its share is read", async () => {
    const { say } = await founderDm("5511999990011");
    for (const fail of [
      () => {
        sharesFail = true;
      },
      () => {
        accountChatsFail = true;
      },
    ]) {
      fail();
      await expect(say("m-1", { handed_over: true })).rejects.toThrow(
        "not settled",
      );
      sharesFail = false;
      accountChatsFail = false;
    }
    expect(await say("m-1", { handed_over: true })).toBe(1);
    // No share read at all: its pump can't be started again, so not settled.
    sharesFail = true;
    await expect(say("m-1", { handed_over: true })).rejects.toThrow(
      "not settled",
    );
    sharesFail = false;
    // Only the direct chats unread: its trigger takes it again.
    accountChatsFail = true;
    pumps.length = 0;
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(pumps).toHaveLength(1);
  });

  it("the direct chats not read hold back what comes from the cutover, and nothing before it", async () => {
    const { say } = await founderDm("5511999990012");
    accountChatsFail = true;
    // The hub's copy of a founder's DM, which might be one: offered to none.
    expect(await say("m-hub", {})).toBeUndefined();
    expect(pumps).toEqual([]);

    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, shared.connectionId);
    await ingest(connection.id, [["m-in", "group-1"]]);
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
  });

  it("a retried hand-over says what the first did, past the rate or not", async () => {
    const { say, dexTrigger } = await founderDm("5511999990004");
    const dex = await dexTrigger(SHARED_ORG);
    await database.db
      .updateTable("automation_triggers")
      .set({
        params: JSON.stringify({
          ...JSON.parse(dex.params ?? "{}"),
          per_conversation_per_minute: 1,
        }),
      })
      .where("id", "=", dex.id)
      .execute();
    // Taken, and taken again on a retry, though the rate is spent now.
    expect(await say("m-1", { handed_over: true })).toBe(1);
    expect(await say("m-1", { handed_over: true })).toBe(1);
    // Past the rate: not taken, nor on a retry.
    expect(await say("m-2", { handed_over: true })).toBe(0);
    expect(await say("m-2", { handed_over: true })).toBe(0);
    expect([...new Set(pumps.map(turnKey))]).toHaveLength(1);
  });

  it("what fails after a hand-over is dispatched doesn't fail its answer", async () => {
    const { say } = await founderDm("5511999990005");
    const broken = Object.assign(Object.create(channels), {
      recordAvatarPaths: async () => {
        throw new Error("db hiccup");
      },
    }) as ChannelsStorage;
    expect(
      await say("m-1", { handed_over: true }, undefined, { channels: broken }),
    ).toBe(1);
    // Any other batch still fails, for the worker's retry.
    await expect(
      say("m-2", {}, undefined, { channels: broken }),
    ).rejects.toThrow("db hiccup");
  });

  it("a hand-over or a thread named through any other connection is ignored", async () => {
    const { connection, say } = await founderDm("5511999990006");
    // Another connection is the number's now: this one hands nothing over.
    process.env[DM_SOURCE_CONNECTION_ENV] = "conn_other";
    expect(await say("m-1", { handed_over: true })).toBeUndefined();
    expect(pumps).toEqual([]);

    // A shared group of this connection, whose automation in another org
    // continues a thread: a thread the ingest names doesn't steer it, on
    // the first message or a later one.
    const { labelValueId } = await (async () => {
      const label = await channels.createLabel(SOURCE_ORG, {
        key: "customer",
        value: "steer",
      });
      await channels.labelConversation(SOURCE_ORG, {
        connectionId: connection.id,
        conversationId: "group-2",
        add: [label.value!.id],
        remove: [],
        visibility: "external",
      });
      return { labelValueId: label.value!.id };
    })();
    const group = await share(THIRD_ORG, connection.id, labelValueId, true);
    const own = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const id of [own, other]) {
      await database.db
        .insertInto("threads")
        .values({
          id,
          organization_id: THIRD_ORG,
          title: "t",
          description: null,
          status: "completed",
          virtual_mcp_id: `vir_${THIRD_ORG}`,
          hidden: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          created_by: "user_123",
          updated_by: null,
        })
        .execute();
    }
    await trigger(THIRD_ORG, group.connectionId, { thread_id: own });
    for (const id of ["g-1", "g-2", "g-3"]) {
      // The last through the number's connection: a hand-over there, but
      // to an automation that isn't Dex's DM one.
      if (id === "g-3") process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
      const result = await ingestChannelEvents(
        { db: database.db, channels, orgFs: null },
        { organizationId: SOURCE_ORG, id: connection.id, source: "whatsapp" },
        [
          {
            type: "message.upsert",
            message: {
              id,
              conversation_id: "group-2",
              ts: new Date(),
              text: "hi",
              author_id: "u-1",
              agent_thread_id: other,
              handed_over: true,
              addressed: true,
            },
          } as ChannelEvent,
        ],
      );
      expect(result).toMatchObject({ ok: true });
      expect(result.ok && result.handed).toBe(id === "g-3" ? 0 : undefined);
    }
    expect([...new Set(pumps.map((p) => p.segmentId))]).toHaveLength(1);
    expect(pumps.map((p) => p.organizationId)).toEqual([
      THIRD_ORG,
      THIRD_ORG,
      THIRD_ORG,
    ]);
    expect(await segments.turnSegment(pumps[0]!.segmentId)).toMatchObject({
      threadId: own,
    });
  });

  it("before the cutover a founder's DM goes as before: every copy, to every org holding the channel", async () => {
    const { left, say } = await founderDm("5511999990007");
    // A person's automation in the org the account left, as before the
    // cutover code: the hub's copy reaches it.
    await trigger(OTHER_ORG, left.connectionId);
    expect(await say("m-1", {}, new Date())).toBeUndefined();
    expect(pumps.map((p) => p.organizationId)).toEqual([OTHER_ORG]);
  });

  it("from the cutover's own instant, not a moment before, takes a message, and only its hand-over", async () => {
    const cutover = Date.now() - 60_000;
    setDmCutoverForTest(cutover);
    const { say } = await founderDm("5511999990018");
    const before = new Date(cutover - 1);
    const at = new Date(cutover);
    expect(await say("m-1", {}, before)).toBeUndefined();
    expect(await say("m-2", { handed_over: true }, before)).toBe(0);
    expect(await say("m-3", {}, at)).toBeUndefined();
    expect(pumps).toEqual([]);
    expect(await say("m-4", { handed_over: true }, at)).toBe(1);
    expect(pumps).toHaveLength(1);
  });

  it("one made after the cutover takes nothing when the cutover is put off again: the worker answers", async () => {
    setDmCutoverForTest(Date.now() - 60_000);
    const { say } = await founderDm("5511999990017");
    // A release back to the earlier date, or a pod still on it.
    setDmCutoverForTest(Date.now() + 60 * 60_000);
    expect(await say("m-1", {}, new Date(Date.now() + 1000))).toBeUndefined();
    expect(
      await say("m-2", { handed_over: true }, new Date(Date.now() + 1000)),
    ).toBe(0);
    expect(pumps).toEqual([]);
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

  describe("files of a shared conversation", () => {
    const home = (organizationId: string) =>
      channelOrgFs(database.db, organizationId);
    const MEDIA = "channels/media/whatsapp/group-1";
    const MB = 1024 * 1024;

    afterAll(async () => {
      // Where the dev object storage behind `channelOrgFs` wrote the files.
      for (const org of [SOURCE_ORG, SHARED_ORG]) {
        await rm(`./data/assets/${org}`, { recursive: true, force: true });
      }
    });

    /** A file of the source organization, as its source pushed it. */
    const push = (path: string, body = path) =>
      home(SOURCE_ORG).write("home", path, body, { actor: "source" });

    /** Makes a stored file count as this big. */
    const resize = (organizationId: string, path: string, size: number) =>
      database.db
        .updateTable("org_fs_entry")
        .set({ size })
        .where("organization_id", "=", organizationId)
        .where("path", "=", path)
        .execute();

    /** What SHARED_ORG keeps of shared files. */
    const kept = async () =>
      (
        await database.db
          .selectFrom("org_fs_entry")
          .select(["path", "seq"])
          .where("organization_id", "=", SHARED_ORG)
          .where("path", "like", "channels/shared/%")
          .where("kind", "=", "file")
          .where("deleted_at", "is", null)
          .execute()
      )
        .map((e) => ({ path: e.path, seq: String(e.seq) }))
        // Not `ORDER BY`: where `~` goes depends on the database's collation.
        .sort((a, b) => (a.path < b.path ? -1 : 1));

    /** `group-1` shared with SHARED_ORG, and what its turns are told. */
    const sharedGroup = async () => {
      const { connection, labelValueId } = await source();
      const { connectionId, plain } = await share(
        SHARED_ORG,
        connection.id,
        labelValueId,
        true,
      );
      const at = { connectionId, conversationId: "group-1" };
      const send = async (event: unknown) =>
        expect(
          await ingestChannelEvents(
            { db: database.db, channels, orgFs: home(SOURCE_ORG) },
            {
              organizationId: SOURCE_ORG,
              id: connection.id,
              source: "whatsapp",
            },
            [ChannelEventSchema.parse(event)],
          ),
        ).toMatchObject({ ok: true });
      const say = (id: string, message: Record<string, unknown>) =>
        send({
          type: "message.upsert",
          message: {
            id,
            conversation_id: "group-1",
            ts: new Date().toISOString(),
            ...message,
          },
        });
      return {
        connection,
        labelValueId,
        plain,
        at,
        send,
        say,
        /** A message with a photo, both in the source organization; the
         *  photo's path there. */
        sayPhoto: async (id: string, conversation = "group-1") => {
          const path = `channels/media/whatsapp/${conversation}/${id}/photo.jpg`;
          await push(path);
          await say(id, {
            conversation_id: conversation,
            attachments: [{ name: "photo.jpg", path }],
          });
          return path;
        },
        /** Where SHARED_ORG keeps the copies, and its agents open them. */
        copies: `channels/shared/${connectionId}/group-1`,
        /** What a turn that answers these messages is told of files, or null
         *  when its organization reads nothing. */
        told: async (...messages: { id: string; replyTo?: string }[]) => {
          forgetOpenedShareKeys();
          const from = await eventReadSource(ctx(), SHARED_ORG, at);
          return (
            from &&
            messageFiles(
              ctx(),
              { organizationId: SHARED_ORG, ...at, from },
              messages.map((m) => ({ replyTo: null, ...m })),
            )
          );
        },
      };
    };

    it("two files of a message are copied once, whatever their names, and the turn is told where", async () => {
      const { say, told, copies } = await sharedGroup();
      const id = "../m 1";
      const from = `${MEDIA}/~2E.~2Fm~201`;
      const to = `${copies}/~2E.~2Fm~201`;
      await push(`${from}/photo.jpg`, "a photo");
      await push(`${from}/~2Ereport.pdf`, "a report");
      await say(id, {
        text: "Look at these",
        attachments: [
          {
            name: "../../photo.jpg",
            type: "image/jpeg",
            path: `${from}/photo.jpg`,
          },
          {
            name: ".report",
            type: "application/pdf",
            path: `${from}/~2Ereport.pdf`,
          },
        ],
      });

      const expected = [
        {
          id,
          derivedText: null,
          attachments: [
            {
              name: "../../photo.jpg",
              type: "image/jpeg",
              size: 7,
              path: `/app/org/home/${to}/photo.jpg`,
            },
            {
              name: ".report",
              type: "application/pdf",
              size: 8,
              path: `/app/org/home/${to}/~2Ereport.pdf`,
            },
          ],
        },
      ];
      expect(await told({ id })).toEqual(expected);
      const first = await kept();
      expect(first.map((f) => f.path)).toEqual([
        `${to}/photo.jpg`,
        `${to}/~2Ereport.pdf`,
      ]);
      const bytes = await home(SHARED_ORG).read("home", `${to}/photo.jpg`);
      expect(new TextDecoder().decode(bytes)).toBe("a photo");

      // The turn retried, and another turn at the same time.
      expect(await Promise.all([told({ id }), told({ id })])).toEqual([
        expected,
        expected,
      ]);
      expect(await kept()).toEqual(first);
    });

    it("two turns that copy a file at once both find it", async () => {
      const { sayPhoto, told, copies } = await sharedGroup();
      await sayPhoto("m-1");
      const path = `/app/org/home/${copies}/m-1/photo.jpg`;
      for (const files of await Promise.all([
        told({ id: "m-1" }),
        told({ id: "m-1" }),
      ])) {
        expect(files).toMatchObject([{ attachments: [{ path }] }]);
      }
      expect(await kept()).toHaveLength(1);
    });

    it("the files of a message it replies to are told apart from its own", async () => {
      const { say, sayPhoto, told, copies } = await sharedGroup();
      await sayPhoto("m-1");
      await say("m-2", { text: "What is it?", reply_to: "m-1" });
      expect(await told({ id: "m-2", replyTo: "m-1" })).toMatchObject([
        {
          id: "m-1",
          attachments: [{ path: `/app/org/home/${copies}/m-1/photo.jpg` }],
        },
      ]);
    });

    it("a file on its way is waited for, and so is that of a message just said, by who replies to it", async () => {
      const { say, at } = await sharedGroup();
      const live = { observed_at: new Date().toISOString() };
      const photo = { ...live, attachments: [{ name: "photo.jpg" }] };
      await say("m-1", photo);
      await say("m-2", { ...live, text: "What is it?", reply_to: "m-1" });
      await say("m-3", { ...live, text: "hi" });
      const waits = (id: string) => filesOnTheWay(channels, at, [id]);
      expect(await waits("m-1")).toBe(true);
      expect(await waits("m-2")).toBe(true);
      expect(await waits("m-3")).toBe(false);
      // Said long before: it came, or it won't.
      const before = new Date(Date.now() - 2 * MINUTE).toISOString();
      await say("m-1", { ...photo, ts: before });
      expect(await waits("m-2")).toBe(false);
    });

    it("an organization that can't read the conversation gets nothing", async () => {
      const { connection, labelValueId, plain, at, sayPhoto, told } =
        await sharedGroup();
      await sayPhoto("m-1");
      // A message of a conversation the key doesn't read, asked for by id.
      await sayPhoto("m-9", "group-2");
      expect(await told({ id: "m-9" })).toEqual([]);

      // The conversation is taken out of what the key reads, then put back.
      const label = (add: string[], remove: string[]) =>
        channels.labelConversation(SOURCE_ORG, {
          connectionId: connection.id,
          conversationId: at.conversationId,
          add,
          remove,
          visibility: "external",
        });
      await label([], [labelValueId]);
      expect(await told({ id: "m-1" })).toBeNull();
      await label([labelValueId], []);
      // The key is revoked.
      const key = keys.get(plain)!;
      keys.delete(plain);
      expect(await told({ id: "m-1" })).toBeNull();
      expect(await kept()).toEqual([]);

      keys.set(plain, key);
      expect(await told({ id: "m-1" })).toHaveLength(1);
      expect(await kept()).toHaveLength(1);
    });

    it("a file stored under another message is never copied as this one's", async () => {
      const { connection, say, told } = await sharedGroup();
      const secret = "channels/media/whatsapp/group-2/m-9/secret.jpg";
      await push(secret);
      await say("m-1", { text: "hi" });
      // Ingestion refuses such a path: this is a row gone wrong.
      await database.db
        .updateTable("channels.messages")
        .set({ attachments: JSON.stringify([{ path: secret }]) as never })
        .where("connection_id", "=", connection.id)
        .where("external_id", "=", "m-1")
        .execute();
      expect(await told({ id: "m-1" })).toMatchObject([
        {
          attachments: [
            { error: "The file of message m-1 could not be copied." },
          ],
        },
      ]);
      expect(await kept()).toEqual([]);
    });

    it("a message deleted or withheld at the source leaves no copy, and a turn is told nothing of it", async () => {
      const { send, say, sayPhoto, told } = await sharedGroup();
      const both = [{ id: "m-1" }, { id: "m-2" }];
      for (const { id } of both) await sayPhoto(id);
      expect(await told(...both)).toHaveLength(2);
      expect(await kept()).toHaveLength(2);

      await send({
        type: "message.delete",
        message: { id: "m-1", conversation_id: "group-1" },
      });
      await say("m-2", { raw: { withheld: true } });
      expect(await kept()).toEqual([]);
      expect(await told(...both)).toEqual([]);
      expect(await kept()).toEqual([]);
    });

    it("a message deleted while its file is copied keeps no copy", async () => {
      const { sayPhoto, at, copies } = await sharedGroup();
      const copied = async (id: string, meanwhile?: () => Promise<unknown>) => {
        const path = await sayPhoto(id);
        const { gone } = await copySharedMedia(
          database.db,
          { from: SOURCE_ORG, organizationId: SHARED_ORG, ...at },
          [{ id, files: [{ path, size: 1 }] }],
          // By the time the copy is there, the message isn't.
          async () => {
            await meanwhile?.();
            return new Set();
          },
        );
        expect([...gone]).toEqual([id]);
        expect(await kept()).toEqual([]);
      };
      await copied("m-1");
      // The folder went before the file was in it.
      await copied("m-2", () =>
        database.db
          .updateTable("org_fs_entry")
          .set({ deleted_at: new Date() })
          .where("organization_id", "=", SHARED_ORG)
          .where("path", "=", `${copies}/m-2`)
          .execute(),
      );
    });

    it("a file over the limits isn't copied, and the turn is told why", async () => {
      const { say, told } = await sharedGroup();
      const refused = async (id: string) =>
        (await told({ id }))?.[0]?.attachments.map((a) => a.error);

      const path = `${MEDIA}/m-1/film.mp4`;
      await push(path);
      await resize(SOURCE_ORG, path, 26 * MB);
      await say("m-1", {
        attachments: [
          { name: "film.mp4", type: "video/mp4", path },
          { name: "longer.mp4", type: "video/mp4", size: 90 * MB },
        ],
      });
      const over = "The file of message m-1 is over the 25 MB limit.";
      expect(await refused("m-1")).toEqual([over, over]);

      // Five of 24 MB: the fifth is past what one turn copies.
      const names = ["0.jpg", "1.jpg", "2.jpg", "3.jpg", "4.jpg"];
      for (const name of names) {
        await push(`${MEDIA}/m-2/${name}`);
        await resize(SOURCE_ORG, `${MEDIA}/m-2/${name}`, 24 * MB);
      }
      await say("m-2", {
        attachments: names.map((name) => ({
          name,
          path: `${MEDIA}/m-2/${name}`,
        })),
      });
      expect(await refused("m-2")).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        "The file of message m-2 was not copied: one turn takes at most 100 MB.",
      ]);
      expect(await kept()).toHaveLength(4);
    });

    it("an organization with no space left gets no copy, and the turn is told", async () => {
      const { sayPhoto, told } = await sharedGroup();
      await home(SHARED_ORG).write("home", "big.bin", "x", { actor: "user_1" });
      await resize(SHARED_ORG, "big.bin", 10 * 1024 * MB);
      await sayPhoto("m-1");
      expect(await told({ id: "m-1" })).toMatchObject([
        {
          attachments: [
            {
              error:
                "There is no space left in the organization's files for the file of message m-1.",
            },
          ],
        },
      ]);
      expect(await kept()).toEqual([]);
    });

    it("a file that isn't here is told with its message's id, and so is a transcript", async () => {
      const { say, told } = await sharedGroup();
      await say("m-1", {
        observed_at: new Date().toISOString(),
        attachments: [{ name: "voice.ogg", type: "audio/ogg" }],
      });
      expect(await told({ id: "m-1" })).toEqual([
        {
          id: "m-1",
          derivedText: null,
          error: "The transcript of message m-1 did not arrive.",
          attachments: [
            {
              name: "voice.ogg",
              type: "audio/ogg",
              error: "The file of message m-1 did not arrive.",
            },
          ],
        },
      ]);
      // Its source found no words in it.
      await say("m-1", { derived_text: "" });
      expect(await told({ id: "m-1" })).toMatchObject([
        { error: "There is no transcript of message m-1." },
      ]);
      // Its words came, and its sound didn't.
      await say("m-1", { derived_text: "See you at three." });
      expect(await told({ id: "m-1" })).toEqual([
        {
          id: "m-1",
          derivedText: "See you at three.",
          attachments: [
            {
              name: "voice.ogg",
              type: "audio/ogg",
              note: "Only its transcript is here.",
            },
          ],
        },
      ]);
    });

    it("a message whose text names its file, put there by its source, is told once", async () => {
      const { sayPhoto, at } = await sharedGroup();
      await sayPhoto("m-1");
      const derivedText =
        "[Photo saved at /app/org/home/inbox/m-1.jpg. Open it.]";
      const from = await eventReadSource(ctx(), SHARED_ORG, at);
      expect(
        await messageFiles(
          ctx(),
          { organizationId: SHARED_ORG, ...at, from: from! },
          [{ id: "m-1", replyTo: null, derivedText }],
        ),
      ).toEqual([]);
      expect(await kept()).toEqual([]);
    });

    it("the organization that holds a file is told where it is, and nothing is copied", async () => {
      const { connection, sayPhoto } = await sharedGroup();
      const path = await sayPhoto("m-1");
      const at = { connectionId: connection.id, conversationId: "group-1" };
      const from = await eventReadSource(ctx(), SOURCE_ORG, at);
      expect(
        await messageFiles(
          ctx(),
          { organizationId: SOURCE_ORG, ...at, from: from! },
          [{ id: "m-1", replyTo: null }],
        ),
      ).toMatchObject([{ attachments: [{ path: `/app/org/home/${path}` }] }]);
      expect(await kept()).toEqual([]);
    });
  });
});
