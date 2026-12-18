/**
 * The native webhook route on `channelEventWorkflow`, with deco.chat's
 * provider (`chat`), against real Postgres and a real DBOS executor: the
 * route verifies, claims and maps a delivery in the request, records the
 * events as a run and answers; the run stores and offers them. deco.chat is
 * faked at the network edge, so every line the bot posts is counted here.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { createHmac } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Hono } from "hono";
import {
  registerChannelEventWorkflow,
  setChannelEventRuntime,
  setChannelEventStarter,
  startChannelEvent,
} from "@/automations/channel-event-workflow";
import {
  type ChannelMessageDeps,
  setChannelMessageDispatcher,
} from "@/automations/channel-message";
import {
  debounceSegmentTurn,
  registerChannelSegmentTurnWorkflow,
  setChannelSegmentTurnRuntime,
} from "@/automations/channel-segment-turn";
import { AccessControl } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { buildDbosConfig } from "@/dbos/config";
import {
  CHANNEL_EVENTS_QUEUE,
  CHANNEL_SEGMENTS_QUEUE,
} from "@/dispatch-queue/queue-names";
import { CredentialVault } from "@/encryption/credential-vault";
import { getSettings } from "@/settings";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "@/storage/automations";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { __setDecoChatForTesting } from "@/tools/channels/native/chat-client";
import { createNativeChannelWebhookRoutes } from "./channels-native-webhook";

const ORG = "org_1";
const SECRET = "example-signing-secret-0123456789abcdefghijk";
const BOT_ID = "0123456789abcdef";
const QUIET_MS = 1_000;

const sign = (body: string) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    "x-deco-timestamp": timestamp,
    "x-deco-signature": `v1=${createHmac("sha256", SECRET).update(`v1:${timestamp}:${body}`).digest("hex")}`,
  };
};

const installed = (room: string) =>
  JSON.stringify({ event_id: `evt-install-${room}`, type: "installed", room });

const line = (room: string, id: number) =>
  JSON.stringify({
    event_id: `evt-${room}-${id}`,
    type: "message",
    room,
    thread: "main",
    message: {
      id,
      text: `@bot line ${id}`,
      ts: Date.now(),
      from: { kind: "person", name: "Ana" },
    },
  });

async function until<T>(
  read: () => Promise<T | undefined | null | false>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe("the native webhook route through channelEventWorkflow (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let credentials: ChannelCredentialStorage;
  let webhooks: ChannelWebhookStorage;
  /** What the bot posted to fake deco.chat: the path and the body. */
  let posts: { path: string; body: Record<string, unknown> }[];
  /** deco.chat's answer to whether a room is all at the allowed domains. */
  let allMatch: boolean;
  /** What each run's connection held when the route started it. */
  let storedAtStart: string[][];
  const run = crypto.randomUUID().slice(0, 8);
  let n = 0;

  const recording = () =>
    setChannelEventStarter(async (input) => {
      storedAtStart.push(await storedIds(input.connectionId));
      return startChannelEvent(input);
    });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    credentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault(getSettings().encryptionKey),
    );
    webhooks = new ChannelWebhookStorage(database.db);
    const segments = new ChannelSegmentsStorage(database.db);

    registerChannelEventWorkflow();
    registerChannelSegmentTurnWorkflow();
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    await DBOS.registerQueue(CHANNEL_SEGMENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    await DBOS.registerQueue(CHANNEL_EVENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 4,
    });

    setChannelEventRuntime({ db: database.db });
    // A turn can't be built here (no model credentials): it drops what it
    // takes, which is all these tests need of it.
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: async () => null,
      noticeDropped: async () => {},
    });
    const dispatch: ChannelMessageDeps = {
      automations,
      segments,
      debounceTurn: debounceSegmentTurn,
      markOffered: (messages) => channels.markOffered(messages),
      transaction: (fn) =>
        database.db.transaction().execute((trx) =>
          fn({
            automations: createAutomationsStorage(trx),
            segments: new ChannelSegmentsStorage(trx),
          }),
        ),
    };
    setChannelMessageDispatcher(dispatch);
  });

  afterAll(async () => {
    __setDecoChatForTesting(null);
    setChannelEventStarter(null);
    setChannelMessageDispatcher(null);
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  });

  beforeEach(() => {
    posts = [];
    allMatch = true;
    storedAtStart = [];
    recording();
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        if (path.endsWith("/post")) {
          posts.push({
            path,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return Response.json({ ok: true, id: 1_000 + posts.length });
        }
        if (path.endsWith("/members")) {
          return Response.json({ all_match: allMatch });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
  });

  /**
   * A deco.chat connection with `settings`, a `channel_message` trigger on
   * it alone, and its webhook route over a context like the request's.
   */
  async function setup(settings: Record<string, string> = {}) {
    const created = await channels.createConnection({
      organizationId: ORG,
      source: "chat",
      externalId: `bot-${run}-${++n}`,
    });
    if (!created) throw new Error("connection not created");
    const connection = created.connection;
    await credentials.set(ORG, connection.id, {
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: SECRET,
      ...settings,
    });
    const automation = await automations.create({
      organization_id: ORG,
      name: "On deco.chat lines",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_message",
      params: JSON.stringify({
        connection_ids: [connection.id],
        debounce: { quiet_ms: QUIET_MS, max_wait_ms: 5_000 },
      }),
    });
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      // The route binds the connection's org on it, as on every request.
      c.set("studioContext", {
        db: database.db,
        baseUrl: "https://studio.example.com",
        auth: {},
        access: new AccessControl(),
        orgFs: null,
        storage: {
          channels,
          channelCredentials: credentials,
          channelWebhooks: webhooks,
          threads: { setOrganizationId: () => {} },
          asyncResearchJobs: { setOrganizationId: () => {} },
        },
      } as unknown as StudioContext);
      await next();
    });
    app.route("/api/_channels", createNativeChannelWebhookRoutes());
    const deliver = (body: string) =>
      app.request(`/api/_channels/native/chat/${connection.id}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sign(body) },
        body,
      });
    return { connection, deliver };
  }

  /** The `channelEvent` runs of a connection. */
  const runsOf = async (connectionId: string) =>
    (
      await DBOS.listWorkflows({
        workflowName: "channelEventWorkflow",
        loadInput: true,
      })
    ).filter(
      (w) =>
        (w.input as [{ connectionId: string }] | undefined)?.[0]
          ?.connectionId === connectionId,
    );

  /** Wait for every run of the connection to end. */
  const settle = async (connectionId: string) => {
    for (const r of await runsOf(connectionId)) {
      await DBOS.retrieveWorkflow(r.workflowID)
        .getResult()
        .catch(() => undefined);
    }
  };

  const storedIds = async (connectionId: string) =>
    (
      await database.db
        .selectFrom("channels.messages")
        .select("external_id")
        .where("connection_id", "=", connectionId)
        .execute()
    ).map((m) => m.external_id);

  const segmentsOf = (connectionId: string) =>
    database.db
      .selectFrom("channel_segments")
      .select("id")
      .where("connection_id", "=", connectionId)
      .execute();

  const holds = (connectionId: string, room: string) =>
    channels.holdsConversation(
      ORG,
      { connectionId, conversationId: room },
      null,
    );

  it("answers 200 once the run is recorded, before anything is stored; the run stores the line and starts the trigger", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_a`;
    const res = await deliver(line(room, 42));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 2 });
    // Nothing was stored in the request.
    expect(storedAtStart).toEqual([[]]);

    const runs = await runsOf(connection.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.queueName).toBe(CHANNEL_EVENTS_QUEUE);
    expect(runs[0]!.queuePartitionKey).toBe(connection.id);
    const input = (runs[0]!.input as [{ body: string }])[0];
    expect(
      (JSON.parse(input.body) as { events: { type: string }[] }).events.map(
        (e) => e.type,
      ),
    ).toEqual(["conversation.upsert", "message.upsert"]);

    await settle(connection.id);
    expect(await storedIds(connection.id)).toEqual(["42"]);
    expect(await holds(connection.id, room)).toBe(true);
    await until(async () => (await segmentsOf(connection.id)).length > 0);
  }, 60_000);

  it("a redelivery is acknowledged and starts no second run: the welcome is posted once and the line stored once", async () => {
    const { connection, deliver } = await setup({
      welcome_message: "Hi, room!",
    });
    const room = `room_${run}_b`;
    expect(await (await deliver(installed(room))).json()).toEqual({
      accepted: 1,
    });
    expect(await (await deliver(installed(room))).json()).toEqual({
      accepted: 0,
      duplicate: true,
    });
    await settle(connection.id);
    expect(await holds(connection.id, room)).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toContain(room);
    expect(posts[0]!.body).toMatchObject({
      text: "Hi, room!",
      client_id: `welcome-${BOT_ID}-${room}`,
    });

    // The room is held now: its first line gets no welcome of its own.
    const body = line(room, 7);
    expect(await (await deliver(body)).json()).toEqual({ accepted: 2 });
    expect(await (await deliver(body)).json()).toEqual({
      accepted: 0,
      duplicate: true,
    });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(2);
    expect(await storedIds(connection.id)).toEqual(["7"]);
    expect(posts).toHaveLength(1);
  }, 60_000);

  it("a line the allowlist refuses is never stored nor offered; the notice is posted once", async () => {
    const { connection, deliver } = await setup({
      allowed_email_domains: "example.com",
    });
    const room = `room_${run}_c`;
    await deliver(installed(room));
    await settle(connection.id);
    expect(await holds(connection.id, room)).toBe(true);

    allMatch = false;
    const body = line(room, 9);
    const res = await deliver(body);
    expect(res.status).toBe(200);
    // The room's row only.
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(await (await deliver(body)).json()).toEqual({
      accepted: 0,
      duplicate: true,
    });
    await settle(connection.id);
    // The run carried the room, not the line.
    for (const r of await runsOf(connection.id)) {
      const { events } = JSON.parse((r.input as [{ body: string }])[0].body);
      expect(
        (events as { type: string }[]).some((e) => e.type === "message.upsert"),
      ).toBe(false);
    }
    expect(await storedIds(connection.id)).toEqual([]);
    expect(await segmentsOf(connection.id)).toEqual([]);
    // The notice isn't waited for: it lands after the answer.
    await until(async () => posts.length > 0);
    await new Promise((r) => setTimeout(r, 500));
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.body.client_id)).toMatch(/^notice-/);
  }, 60_000);

  it("a run that can't be recorded answers 500 and releases the delivery: the resend is taken in", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_d`;
    setChannelEventStarter(async () => {
      throw new Error("system database down");
    });
    const body = line(room, 11);
    expect((await deliver(body)).status).toBe(500);
    expect(await runsOf(connection.id)).toEqual([]);

    recording();
    const retry = await deliver(body);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ accepted: 2 });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(1);
    expect(await storedIds(connection.id)).toEqual(["11"]);
  }, 60_000);

  it("before DBOS is up, the request stores and offers the line itself, as before", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_e`;
    setChannelEventStarter(null);
    const res = await deliver(line(room, 13));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 2 });
    // Stored by the time it answered, with no run.
    expect(await storedIds(connection.id)).toEqual(["13"]);
    expect(await runsOf(connection.id)).toEqual([]);
    await until(async () => (await segmentsOf(connection.id)).length > 0);
  }, 60_000);
});
