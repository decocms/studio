/**
 * Real-Postgres coverage for `channel_event` triggers: which triggers a
 * connection's batch finds, that ingestion fires them on the messages it
 * stores for the first time (never on an edit or a replay), and what a run's
 * thread records of its conversation.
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
import { type ChannelEvent, ChannelsStorage } from "../storage/channels";
import { ingestChannelEvents } from "../tools/channels/ingest-events";
import { channelFireKey, setChannelEventDispatcher } from "./channel-event";
import type { FireAutomationContext } from "./dbos-workflow";

describe("channel_event triggers (real Postgres)", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let fired: { ctx: FireAutomationContext; key: string }[];
  let n = 0;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    fired = [];
    setChannelEventDispatcher({
      automations,
      fire: async (ctx, { idempotencyKey }) => {
        fired.push({ ctx, key: idempotencyKey });
      },
    });
  });

  afterEach(() => {
    setChannelEventDispatcher(null);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = async (orgId = "org_1") => {
    const created = await channels.createConnection({
      organizationId: orgId,
      source: "slack",
      externalId: `T${++n}`,
    });
    if (!created) throw new Error("connection not created");
    return created.connection;
  };

  const channelTrigger = async (
    orgId: string,
    channelConnectionId: string,
    opts: {
      active?: boolean;
      conversationId?: string;
      event?: "message" | "addressed";
      filter?: Record<string, unknown>;
    } = {},
  ) => {
    const automation = await automations.create({
      organization_id: orgId,
      name: `${orgId} channel`,
      active: opts.active ?? true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `vir_${orgId}`,
    });
    return automations.addTrigger({
      automation_id: automation.id,
      type: "channel_event",
      event_type: opts.event ?? "message",
      params: opts.filter ? JSON.stringify(opts.filter) : null,
      channel_connection_id: channelConnectionId,
      channel_conversation_id: opts.conversationId ?? null,
    });
  };

  /** A message said now: after its trigger, and fresh. */
  const message = (
    conversationId: string,
    id: string,
    extra: Record<string, unknown> = {},
  ): ChannelEvent =>
    ({
      type: "message.upsert",
      message: {
        id,
        conversation_id: conversationId,
        ts: new Date(),
        text: "hello",
        ...extra,
      },
    }) as ChannelEvent;

  const ingest = (
    connection: { id: string; source: string },
    events: ChannelEvent[],
    orgId = "org_1",
  ) =>
    ingestChannelEvents(
      { db: database.db, channels, orgFs: null },
      { organizationId: orgId, id: connection.id, source: connection.source },
      events,
    );

  it("finds the org's active triggers on the batch's connections", async () => {
    const a = await connect();
    const b = await connect();
    const other = await connect("org_123");
    const onA = await channelTrigger("org_1", a.id);
    const onB = await channelTrigger("org_1", b.id, { conversationId: "C1" });
    await channelTrigger("org_1", a.id, { active: false });
    await channelTrigger("org_123", other.id);

    const found = await automations.findActiveChannelEventTriggers("org_1", [
      a.id,
      b.id,
      other.id,
    ]);
    expect(found.map((t) => t.id).sort()).toEqual([onA.id, onB.id].sort());
    expect(found.find((t) => t.id === onB.id)).toMatchObject({
      type: "channel_event",
      event_type: "message",
      channel_connection_id: b.id,
      channel_conversation_id: "C1",
    });
    expect(
      await automations.findActiveChannelEventTriggers("org_1", []),
    ).toEqual([]);
  });

  it("fires once per new message, never on an edit or a replay", async () => {
    const connection = await connect();
    const trigger = await channelTrigger("org_1", connection.id);

    await ingest(connection, [
      message("C1", "m-1", { thread_id: "t-1" }),
      message("C2", "m-2"),
    ]);
    expect(fired).toHaveLength(2);
    expect(
      fired.find(
        (f) =>
          f.ctx.target?.kind === "channel" && f.ctx.target.messageId === "m-1",
      ),
    ).toEqual({
      ctx: {
        automationId: trigger.automation_id,
        organizationId: "org_1",
        triggerId: trigger.id,
        target: {
          kind: "channel",
          connectionId: connection.id,
          conversationId: "C1",
          threadId: "t-1",
          messageId: "m-1",
          event: "message",
        },
      },
      key: channelFireKey(trigger.id, {
        connectionId: connection.id,
        conversationId: "C1",
        messageId: "m-1",
      }),
    });

    // The same batch again, and an edit: stored already.
    await ingest(connection, [
      message("C1", "m-1", { thread_id: "t-1" }),
      message("C2", "m-2", { text: "hello (edited)" }),
    ]);
    expect(fired).toHaveLength(2);
  });

  it("skips a message deleted in its own batch, a withheld one, and old history", async () => {
    const connection = await connect();
    await channelTrigger("org_1", connection.id);

    await ingest(connection, [
      message("C1", "m-1"),
      { type: "message.delete", message: { id: "m-1", conversation_id: "C1" } },
      message("C1", "m-2", { raw: { withheld: true } }),
      message("C1", "m-3", { ts: new Date(Date.now() - 2 * 60 * 60_000) }),
    ]);
    expect(fired).toEqual([]);
  });

  it("an addressed trigger fires on what is addressed to the bot; a conversation's, on that conversation", async () => {
    const connection = await connect();
    const addressed = await channelTrigger("org_1", connection.id, {
      event: "addressed",
    });
    const inC2 = await channelTrigger("org_1", connection.id, {
      conversationId: "C2",
    });

    await ingest(connection, [
      message("C1", "m-1"),
      message("C1", "m-2", { addressed: true, mentions: ["bot"] }),
      message("C2", "m-3"),
    ]);
    const firedBy = (triggerId: string) =>
      fired
        .filter((f) => f.ctx.triggerId === triggerId)
        .map((f) =>
          f.ctx.target?.kind === "channel" ? f.ctx.target.messageId : null,
        );
    expect(firedBy(addressed.id)).toEqual(["m-2"]);
    expect(
      fired.find((f) => f.ctx.triggerId === addressed.id)?.ctx.target,
    ).toMatchObject({ event: "addressed" });
    expect(firedBy(inC2.id)).toEqual(["m-3"]);
  });

  it("matches its filter on the message's fields", async () => {
    const connection = await connect();
    const trigger = await channelTrigger("org_1", connection.id, {
      filter: {
        text: { op: "contains", value: "deploy" },
        authorId: { op: "in", value: ["U1"] },
      },
    });

    await ingest(connection, [
      message("C1", "m-1", { text: "Please DEPLOY it", author_id: "U1" }),
      message("C1", "m-2", { text: "please deploy", author_id: "U2" }),
      message("C1", "m-3", { text: "nothing here", author_id: "U1" }),
      message("C1", "m-4", {
        text: undefined,
        derived_text: "deploy now",
        author_id: "U1",
      }),
    ]);
    expect(
      fired
        .filter((f) => f.ctx.triggerId === trigger.id)
        .map((f) =>
          f.ctx.target?.kind === "channel" ? f.ctx.target.messageId : null,
        )
        .sort(),
    ).toEqual(["m-1", "m-4"]);
  });

  it("fires only its own org's triggers, and none once its connection is deleted", async () => {
    const connection = await connect();
    const own = await channelTrigger("org_1", connection.id);
    // Another org's trigger naming this org's connection.
    await channelTrigger("org_123", connection.id);

    await ingest(connection, [message("C1", "m-1")]);
    expect(fired.map((f) => f.ctx.triggerId)).toEqual([own.id]);

    await channels.deleteConnection("org_1", connection.id);
    expect(await automations.findTriggerById(own.id)).toMatchObject({
      channel_connection_id: null,
    });
  });

  it("a run's thread records its channel conversation", async () => {
    const automation = await automations.create({
      organization_id: "org_1",
      name: "On messages",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const withOrigin = await automations.createAutomationRunThread(
      automation,
      null,
      "decopilot",
      { connection: "chan_x", conversation: "C1" },
    );
    const without = await automations.createAutomationRunThread(
      automation,
      null,
      "decopilot",
    );
    const metadataOf = async (id: string): Promise<Record<string, unknown>> => {
      const { metadata } = await database.db
        .selectFrom("threads")
        .select("metadata")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      return typeof metadata === "string" ? JSON.parse(metadata) : metadata;
    };
    expect(await metadataOf(withOrigin)).toMatchObject({
      automation_id: automation.id,
      channel_origin: { connection: "chan_x", conversation: "C1" },
    });
    expect(await metadataOf(without)).not.toHaveProperty("channel_origin");
  });
});
