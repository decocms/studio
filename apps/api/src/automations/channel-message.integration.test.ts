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
import { ChannelSegmentsStorage } from "../storage/channel-segments";
import {
  type ChannelEvent,
  ChannelsStorage,
  type InsertedMessage,
} from "../storage/channels";
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import {
  DM_CUTOVER_AT,
  DM_RUN_FAILED_TEXT,
  dmThreadId,
  ensureDmAutomation,
  noticeDmRunFailed,
} from "../tools/channel-accounts/dm-channel";
import { ingestChannelEvents } from "../tools/channels/ingest-events";
import {
  eventReadSource,
  eventShares,
  forgetOpenedShareKeys,
  SHARE_KEY_TOOLS,
  shareKeyMetadata,
} from "../tools/channels/virtual";
import { defaultKeyHasher } from "better-auth/plugins";
import {
  type ChannelMessageDeps,
  dispatchChannelMessages,
  listeningConnections,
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
    for (const [threadId] of cases) await trigger({ thread_id: threadId });

    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    expect(pumps).toHaveLength(cases.length);
    const bound = await Promise.all(
      pumps.map(async (p) => {
        const segment = await segments.pumpSegment(p.segmentId);
        const config = await automations.findTriggerById(segment!.triggerId!);
        return [JSON.parse(config!.params!).thread_id, segment!.threadId];
      }),
    );
    expect(bound.sort()).toEqual(cases.map((c) => [...c]).sort());
  });

  it("a segment left without a thread takes the trigger's once it exists, and keeps a bound one", async () => {
    const connection = await connect();
    await trigger({
      thread_id: "thrd_late",
      segmentation: { idle_gap_s: null },
    });
    const base = Date.now();
    await dispatch([inserted(connection.id, "m-1", base, 0)], base);
    const segmentId = pumps[0]!.segmentId;
    expect((await segments.pumpSegment(segmentId))?.threadId).toBeNull();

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
    expect((await segments.pumpSegment(segmentId))?.threadId).toBe("thrd_late");

    // A thread bound to the segment is never replaced.
    await database.db
      .updateTable("channel_segments")
      .set({ thread_id: null })
      .where("id", "=", segmentId)
      .execute();
    const automation = await automations.findById(
      (await segments.pumpSegment(segmentId))!.automationId,
      ORG,
    );
    const own = await automations.createAutomationRunThread(
      automation!,
      null,
      "decopilot",
    );
    await segments.bindThread(segmentId, own);
    await dispatch([inserted(connection.id, "m-3", base, 2000)], base + 2000);
    expect((await segments.pumpSegment(segmentId))?.threadId).toBe(own);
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

  it("a failed run of a DM automation's turn tells the chat once; a run the worker posted there doesn't", async () => {
    const automation = await automations.create({
      organization_id: ORG,
      name: "Dex on WhatsApp",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const dm = await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_message",
      params: "{}",
    });
    const now = new Date().toISOString();
    const thread = crypto.randomUUID();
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
        created_by: "user_1",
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
    await segments.bindThread(placed.segmentId, thread);
    const said = async (id: string) =>
      database.db
        .insertInto("thread_messages")
        .values({
          id,
          thread_id: thread,
          metadata: null,
          parts: JSON.stringify([{ type: "text", text: "oi" }]) as never,
          role: "user",
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
    const sent: unknown[] = [];
    const notice = (fenceToken: string) =>
      noticeDmRunFailed(
        {
          db: database.db,
          contextOf: async (org, user) =>
            ({ org, user }) as unknown as StudioContext,
          send: async (ctx, input) => {
            sent.push({ ctx, input });
          },
        },
        { runId: thread, fenceToken },
      );

    await said("chmsg-1");
    expect(await notice("f-1")).toBe(true);
    expect(await notice("f-1")).toBe(false);
    expect(sent).toEqual([
      {
        ctx: { org: ORG, user: "user_1" },
        input: {
          connection_id: "chan_v",
          tool: "send_message",
          arguments: {
            group_jid: "5511999990000@s.whatsapp.net",
            text: DM_RUN_FAILED_TEXT,
          },
        },
      },
    ]);
    // The worker's own run on the thread: its failure is the worker's to tell.
    await new Promise((r) => setTimeout(r, 5));
    await said("worker-1");
    expect(await notice("f-2")).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

/**
 * A conversation shared with another organization through a share key
 * (a virtual connection there): a message ingested under the source
 * connection starts that organization's `channel_message` triggers, under
 * the virtual connection's id, only when the key grants `events` and reads
 * the conversation; and the pump reads the messages through the key.
 */
describe("channel_message triggers through a shared channel (real Postgres)", () => {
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
  let pumps: PumpInput[];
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
    setChannelMessageDispatcher({
      automations,
      segments,
      startPump: async (pump) => {
        pumps.push(pump);
      },
      shares: (organizationId, conversations) =>
        eventShares(
          {
            channels,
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

  const trigger = async (
    organizationId: string,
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
      type: "channel_message",
      params: JSON.stringify(config),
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
    await share(OTHER_ORG, connection.id, labelValueId, false);
    await trigger(SHARED_ORG);
    await trigger(OTHER_ORG);

    await ingest(connection.id, [
      ["m-in", "group-1"],
      ["m-out", "group-2"],
    ]);

    expect(pumps).toHaveLength(1);
    const [pump] = pumps;
    expect(pump?.organizationId).toBe(SHARED_ORG);
    expect(pump?.firstMessageId).toBe("m-in");
    expect(await segments.pumpSegment(pump!.segmentId)).toMatchObject({
      organizationId: SHARED_ORG,
      connectionId: shared.connectionId,
      conversationId: "group-1",
    });
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-in"]);
  });

  it("the source org's own triggers still fire, once each, beside the shared one", async () => {
    const { connection, labelValueId } = await source();
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SOURCE_ORG);
    await trigger(SHARED_ORG);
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
    await trigger(SHARED_ORG);
    // Narrowed to another connection: it can't take this one's messages.
    await trigger(THIRD_ORG, { connection_ids: ["chan_elsewhere"] });

    await ingest(connection.id, [["m-1", "group-1"]]);

    expect(pumps).toEqual([]);
    expect(verified).not.toContain(untriggered.plain);
    expect(verified).not.toContain(elsewhere.plain);
    expect(verified).not.toContain(narrowed.plain);
  });

  it("an org with two shares of the conversation takes each message once", async () => {
    const { connection, labelValueId } = await source();
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG);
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
    await trigger(SHARED_ORG);
    await ingest(connection.id, [["m-1", "group-1"]]);
    expect(verified).toContain(foreign.plain);
    expect(pumps).toEqual([]);
  });

  it("never offers the account's own messages, so a reply through the share doesn't come back", async () => {
    const { connection, labelValueId } = await source();
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG, { addressed: "any" });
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
    await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG);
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
  });

  it("a key revoked between the message and its turn leaves nothing to read", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    await trigger(SHARED_ORG);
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

    await say("m-after", new Date(Date.parse(DM_CUTOVER_AT) + 1000));
    expect(pumps).toHaveLength(1);
    const [pump] = pumps;
    expect(pump?.organizationId).toBe(SHARED_ORG);
    expect(await segments.pumpSegment(pump!.segmentId)).toMatchObject({
      connectionId: shared.connectionId,
      conversationId: DM,
      threadId,
    });
    expect(
      (await segments.undelivered(pump!.segmentId, 50)).map((m) => m.id),
    ).toEqual(["m-after"]);
  });

  it("a founder's DM is answered from the worker's hand-over only, in the org its account is mapped to, in the worker's thread, once", async () => {
    const DEX = "user_dex";
    const PHONE = "5511999990001";
    const DM = `${PHONE}@s.whatsapp.net`;
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', ${now}, ${now})
    `.execute(database.db);
    const { connection } = await source();
    await channels.ensureConversation(SOURCE_ORG, connection.id, {
      id: DM,
      kind: "direct",
    });
    const label = await channels.createLabel(SOURCE_ORG, {
      key: "channel-account",
      value: `whatsapp:${PHONE}`,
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
        account: { channel: "whatsapp", accountId: PHONE },
      });
    }
    const mapTo = (org: string) =>
      database.db
        .insertInto("channel_accounts")
        .values({
          channel: "whatsapp",
          account_id: PHONE,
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
    const thread = (id: string, org: string) =>
      database.db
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
          created_by: DEX,
          updated_by: null,
        })
        .execute();
    // The thread the worker keeps for the chat (a reset gave it a new id),
    // made as Dex.
    const kept = crypto.randomUUID();
    await thread(kept, SHARED_ORG);
    const ts = new Date(Date.parse(DM_CUTOVER_AT) + 1000);
    const say = async (
      id: string,
      extra: {
        derived_text?: string;
        agent_thread_id?: string;
        handed_over?: true;
      },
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
              ts,
              text: "sim",
              author_id: "p-1",
              ...extra,
            },
          } as ChannelEvent,
        ],
      );
      return result.ok ? result.handed : null;
    };

    // The hub's copy, first, starts nothing; the worker's hand-over, after
    // it, starts one turn in the mapped org, with the worker's context and
    // thread. A retried hand-over is taken already; the hub's again, nothing.
    expect(await say("m-1", {})).toBe(0);
    expect(pumps).toEqual([]);
    const handed = {
      derived_text: "[daily de hoje] Novo banner — prévia: https://x.test",
      agent_thread_id: kept,
      handed_over: true,
    } as const;
    expect(await say("m-1", handed)).toBe(1);
    expect(await say("m-1", handed)).toBe(1);
    expect(await say("m-1", {})).toBe(0);
    expect(pumps.map((p) => p.organizationId)).toEqual([SHARED_ORG]);
    const segmentId = pumps[0]!.segmentId;
    expect(await segments.pumpSegment(segmentId)).toMatchObject({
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
    const fresh = crypto.randomUUID();
    await thread(fresh, SHARED_ORG);
    expect(
      await say("m-2", { agent_thread_id: fresh, handed_over: true }),
    ).toBe(1);
    expect(await segments.pumpSegment(segmentId)).toMatchObject({
      threadId: fresh,
    });

    // Moved: the org it left takes nothing more, the new one does, in the
    // automation's own thread when the worker's isn't one it may write.
    pumps.length = 0;
    await mapTo(OTHER_ORG);
    const own = dmThreadId({
      bot: connection.external_id,
      phone: PHONE,
      chat: DM,
      organizationId: OTHER_ORG,
    });
    await thread(own, OTHER_ORG);
    expect(
      await say("m-3", { agent_thread_id: fresh, handed_over: true }),
    ).toBe(1);
    expect(pumps.map((p) => p.organizationId)).toEqual([OTHER_ORG]);
    expect(await segments.pumpSegment(pumps[0]!.segmentId)).toMatchObject({
      connectionId: left.connectionId,
      threadId: own,
    });
    // Unmapped: no org, and the worker hears none took it.
    pumps.length = 0;
    await database.db
      .deleteFrom("channel_accounts")
      .where("account_id", "=", PHONE)
      .execute();
    expect(await say("m-4", { handed_over: true })).toBe(0);
    expect(pumps).toEqual([]);
  });

  it("the pump reads the shared conversation through the key", async () => {
    const { connection, labelValueId } = await source();
    const shared = await share(SHARED_ORG, connection.id, labelValueId, true);
    const plain = await share(OTHER_ORG, connection.id, labelValueId, false);
    await trigger(SHARED_ORG);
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
