/**
 * The native webhook route on `channelEventWorkflow`, with deco.chat's
 * provider (`chat`), against real Postgres and a real DBOS executor: the
 * route checks a delivery and records it as a run named by the delivery;
 * the run's `parse` step maps it (the room's title, the welcome on an
 * install), then it is stored, judged by the connection's policy (the
 * allowlist, the welcome on a room's first line, the notice) and offered. deco.chat is faked at the network edge and, as deco.chat
 * does, keeps one line per `client_id`.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import {
  afterAll,
  afterEach,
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
  nativeRunId,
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
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { CredentialStorage } from "@/storage/credentials";
import { __setNativeProviderForTesting } from "@/tools/channels/native";
import { chatProvider } from "@/tools/channels/native/chat";
import { __setDecoChatForTesting } from "@/tools/channels/native/chat-client";
import { refuseNetwork } from "@/tools/channels/native/test-helpers";
import type { ChannelPolicy } from "@/tools/channels/policy";
import { createNativeChannelWebhookRoutes } from "./channels-native-webhook";

const ORG = "org_1";
const SECRET = "example-signing-secret-0123456789abcdefghijk";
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

refuseNetwork();

describe("the native webhook route through channelEventWorkflow (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let credentials: CredentialStorage;
  let webhooks: ChannelWebhookStorage;
  /** Every line the bot sent to fake deco.chat: the path and the body. */
  let sent: { path: string; body: Record<string, unknown> }[];
  /** The lines fake deco.chat kept: one per `client_id`. */
  let kept: Set<string>;
  /** deco.chat's answer to whether a room is all at the allowed domains. */
  let allMatch: boolean;
  /**
   * How mapping a delivery fails, while set (`failingProvider`): `down` for a
   * while (a database away, tried again), `bug` for good (no retry passes).
   */
  let mappingFails: { down: number } | "bug" | null;
  /** What each run's connection held when the route started it. */
  let storedAtStart: string[][];
  const run = crypto.randomUUID().slice(0, 8);
  let n = 0;

  const recording = () =>
    setChannelEventStarter(async (input, workflowID) => {
      storedAtStart.push(await storedIds(input.connectionId));
      return startChannelEvent(input, workflowID);
    });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    credentials = new CredentialStorage(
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

    setChannelEventRuntime({ db: database.db, credentials });
    // A turn can't be built here (no model credentials): it drops what it
    // takes, which is all these tests need of it.
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: async () => null,
    });
    const dispatch: ChannelMessageDeps = {
      automations,
      segments,
      debounceTurn: debounceSegmentTurn,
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
    };
    setChannelMessageDispatcher(dispatch);
  });

  afterAll(async () => {
    setChannelEventStarter(null);
    setChannelMessageDispatcher(null);
    await DBOS.shutdown();
    // A run that was still going had the fake until here.
    __setDecoChatForTesting(null);
    await closeTestPgDatabase(database);
  }, 60_000);

  beforeEach(() => {
    sent = [];
    kept = new Set();
    allMatch = true;
    mappingFails = null;
    storedAtStart = [];
    recording();
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        if (path.endsWith("/post")) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          sent.push({ path, body });
          const repeat = kept.has(String(body.client_id));
          kept.add(String(body.client_id));
          return Response.json({ ok: true, id: 1_000 + kept.size, repeat });
        }
        if (path.endsWith("/members")) {
          return Response.json({ all_match: allMatch });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
  });

  afterEach(() => __setNativeProviderForTesting(null));

  /** deco.chat's provider under another source, failing as `mappingFails` says. */
  const failingProvider = () => {
    const source = "chat_failing_example";
    __setNativeProviderForTesting({
      ...chatProvider,
      source,
      handleWebhook: async (payload, webhook) => {
        if (mappingFails === "bug") throw new TypeError("a bug");
        if (mappingFails && mappingFails.down-- > 0) {
          throw new Error("database unreachable");
        }
        return (await chatProvider.handleWebhook?.(payload, webhook)) ?? [];
      },
    });
    return source;
  };

  /**
   * A connection of `source` with its bot and `policy`, a `channel_message`
   * trigger on it alone, and its webhook route over a context like the
   * request's.
   */
  async function setup(policy: ChannelPolicy | null = null, source = "chat") {
    const botId = (++n).toString(16).padStart(16, "0");
    const created = await channels.createConnection({
      organizationId: ORG,
      source,
      externalId: `bot-${run}-${n}`,
    });
    if (!created) throw new Error("connection not created");
    const connection = created.connection;
    await credentials.saveAccount(
      { organizationId: ORG, connectionId: connection.id },
      botId,
      {
        api: { type: "token", secret: "bot-token-example", createdBy: null },
        webhook: { type: "webhook", secret: SECRET, createdBy: null },
      },
    );
    if (policy) await channels.setConnectionPolicy(ORG, connection.id, policy);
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
      type: "channel_trigger",
      connection_id: connection.id,
      event_type: "message",
      params: JSON.stringify({
        conversation: true,
        debounce: { quiet_ms: QUIET_MS, max_wait_ms: 5_000 },
      }),
    });
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", {
        db: database.db,
        storage: {
          channels,
          credentials,
          channelWebhooks: webhooks,
        },
      } as unknown as StudioContext);
      await next();
    });
    app.route("/api/_channels", createNativeChannelWebhookRoutes());
    const deliver = (body: string) =>
      app.request(`/api/_channels/native/${source}/${connection.id}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sign(body) },
        body,
      });
    return { connection, botId, deliver };
  }

  /** The `channelEvent` runs of a connection, oldest first. */
  const runsOf = async (connectionId: string) =>
    (
      await DBOS.listWorkflows({
        workflowName: "channelEventWorkflow",
        loadInput: true,
        sortDesc: false,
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

  it("records the delivery as it came, under the delivery's id, and answers; the run maps, stores and offers it", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_a`;
    const body = line(room, 42);
    const res = await deliver(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    // Nothing was mapped nor stored in the request.
    expect(storedAtStart).toEqual([[]]);

    const runs = await runsOf(connection.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.workflowID).toBe(
      nativeRunId(connection.id, `evt-${room}-42`),
    );
    expect(runs[0]!.queueName).toBe(CHANNEL_EVENTS_QUEUE);
    expect(runs[0]!.queuePartitionKey).toBe(connection.id);
    expect((runs[0]!.input as [unknown])[0]).toMatchObject({
      connectionId: connection.id,
      body,
      native: { source: "chat" },
    });

    await settle(connection.id);
    expect(await storedIds(connection.id)).toEqual(["42"]);
    expect(await holds(connection.id, room)).toBe(true);
    await until(async () => (await segmentsOf(connection.id)).length > 0);
  }, 60_000);

  it("a redelivery joins the delivery's run: one run, one welcome, the line stored once", async () => {
    const { connection, botId, deliver } = await setup({
      welcome_message: "Hi, room!",
    });
    const room = `room_${run}_b`;
    const [first, again] = await Promise.all([
      deliver(installed(room)),
      deliver(installed(room)),
    ]);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(await (await deliver(installed(room))).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(1);
    expect(await holds(connection.id, room)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toContain(room);
    expect(sent[0]!.body).toMatchObject({
      text: "Hi, room!",
      client_id: `welcome-${botId}-${room}`,
    });

    // The room's first line asks again under the same client_id: deco.chat
    // keeps the one welcome.
    const body = line(room, 7);
    expect(await (await deliver(body)).json()).toEqual({ received: true });
    expect(await (await deliver(body)).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(2);
    expect(await storedIds(connection.id)).toEqual(["7"]);
    expect(new Set(sent.map((s) => s.body.client_id))).toEqual(
      new Set([`welcome-${botId}-${room}`]),
    );
    expect(kept.size).toBe(1);

    // A later line is not a first contact.
    const before = sent.length;
    await deliver(line(room, 8));
    await settle(connection.id);
    expect(sent).toHaveLength(before);
  }, 60_000);

  it("a line the allowlist refuses is stored, marked offered and offered to no trigger; the notice is posted once", async () => {
    const { connection, deliver } = await setup({
      allow: { email_domains: ["example.com"] },
    });
    const room = `room_${run}_c`;
    await deliver(installed(room));
    await settle(connection.id);
    expect(await holds(connection.id, room)).toBe(true);

    allMatch = false;
    const body = line(room, 9);
    expect((await deliver(body)).status).toBe(200);
    expect(await (await deliver(body)).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(2);
    expect(await storedIds(connection.id)).toEqual(["9"]);
    expect(await segmentsOf(connection.id)).toEqual([]);
    // Decided: no sweep or later copy offers it.
    const [stored] = await database.db
      .selectFrom("channels.messages")
      .select("offered_at")
      .where("connection_id", "=", connection.id)
      .execute();
    expect(stored?.offered_at).not.toBeNull();
    // The notice isn't waited for: it lands after the step.
    await until(async () => sent.length > 0);
    await new Promise((r) => setTimeout(r, 500));
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.body.client_id)).toMatch(/^notice-/);
  }, 60_000);

  it("a parse step tried again after it posted posts under the same client_id: deco.chat keeps one welcome", async () => {
    let failOnce = true;
    __setNativeProviderForTesting({
      ...chatProvider,
      source: "chat_retry_example",
      handleWebhook: async (payload, webhook) => {
        const events =
          (await chatProvider.handleWebhook?.(payload, webhook)) ?? [];
        if (failOnce) {
          failOnce = false;
          throw new Error("the step failed after posting");
        }
        return events;
      },
    });
    const { connection, botId, deliver } = await setup(
      { welcome_message: "Hi, room!" },
      "chat_retry_example",
    );
    const room = `room_${run}_d`;
    expect((await deliver(installed(room))).status).toBe(200);
    await settle(connection.id);
    const runs = await runsOf(connection.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("SUCCESS");
    expect(await holds(connection.id, room)).toBe(true);
    // Sent by each try of the step, kept once.
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((s) => s.body.client_id))).toEqual(
      new Set([`welcome-${botId}-${room}`]),
    );
    expect(kept.size).toBe(1);
  }, 60_000);

  it("a parse that fails for a while is tried again until it passes", async () => {
    const { connection, deliver } = await setup(null, failingProvider());
    const room = `room_${run}_e`;
    mappingFails = { down: 2 };
    expect((await deliver(line(room, 20))).status).toBe(200);
    await settle(connection.id);
    expect((await runsOf(connection.id)).map((r) => r.status)).toEqual([
      "SUCCESS",
    ]);
    expect(await storedIds(connection.id)).toEqual(["20"]);
  }, 60_000);

  it("a delivery whose run ended in an error is run again on its resend, once", async () => {
    const { connection, deliver } = await setup(null, failingProvider());
    const room = `room_${run}_e2`;
    const body = line(room, 21);
    mappingFails = "bug";
    expect((await deliver(body)).status).toBe(200);
    await settle(connection.id);
    const base = nativeRunId(connection.id, `evt-${room}-21`);
    expect((await runsOf(connection.id)).map((r) => r.status)).toEqual([
      "ERROR",
    ]);
    expect(await storedIds(connection.id)).toEqual([]);

    mappingFails = null;
    expect(await (await deliver(body)).json()).toEqual({ received: true });
    expect(await (await deliver(body)).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await settle(connection.id);
    const runs = await runsOf(connection.id);
    expect(runs.map((r) => [r.workflowID, r.status])).toEqual([
      [base, "ERROR"],
      [`${base}#rerun-1`, "SUCCESS"],
    ]);
    expect(await storedIds(connection.id)).toEqual(["21"]);
  }, 60_000);

  it("a run that can't be recorded answers 500; the resend is taken in", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_f`;
    setChannelEventStarter(async () => {
      throw new Error("system database down");
    });
    const body = line(room, 11);
    expect((await deliver(body)).status).toBe(500);
    expect(await runsOf(connection.id)).toEqual([]);

    recording();
    const retry = await deliver(body);
    expect(await retry.json()).toEqual({ received: true });
    await settle(connection.id);
    expect(await runsOf(connection.id)).toHaveLength(1);
    expect(await storedIds(connection.id)).toEqual(["11"]);
  }, 60_000);

  it("before DBOS is up, the request maps, stores and offers the line itself", async () => {
    const { connection, deliver } = await setup();
    const room = `room_${run}_g`;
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
