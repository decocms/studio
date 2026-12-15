/**
 * The worker's ingest route, `channelEventWorkflow` and the segment pump it
 * starts, against real Postgres and a real DBOS executor. A turn's context
 * can't be built here (no model credentials), so each pump reads its
 * segment's pending messages and drops them as unreadable: which messages a
 * turn took shows in the turn id it notices (`turnMessageId` of the last
 * one).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Hono } from "hono";
import { sql } from "kysely";
import { createChannelEventsRoutes } from "@/api/routes/channels-events";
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
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelsStorage } from "@/storage/channels";
import { DM_SOURCE_CONNECTION_ENV } from "@/tools/channel-accounts/dm-channel";
import { offerIngestedMessages } from "./channel-message";
import {
  PAUSED_STALE_MS,
  pauseChannelEvents,
  registerChannelEventWorkflow,
  resumeChannelEvents,
  setChannelEventRuntime,
  setChannelEventStarter,
  startChannelEvent,
} from "./channel-event-workflow";
import {
  type ChannelMessageDeps,
  setChannelMessageDispatcher,
  turnMessageId,
} from "./channel-message";
import {
  registerChannelSegmentPumpWorkflow,
  setChannelSegmentPumpRuntime,
  startChannelSegmentPump,
} from "./channel-segment-pump";

const ORG = "org_1";
/** Long enough that a batch's workflow ends well inside it. */
const QUIET_MS = 3_000;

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

describe("channel ingest through channelEventWorkflow (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let dispatch: ChannelMessageDeps;
  /** Turn ids each turn noticed it dropped, by segment. */
  const turns = new Map<string, string[]>();
  /** Where a dropped turn's notice went (`dm`), by segment. */
  const told = new Map<string, unknown>();
  const run = crypto.randomUUID().slice(0, 8);
  let n = 0;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    segments = new ChannelSegmentsStorage(database.db);

    registerChannelEventWorkflow();
    registerChannelSegmentPumpWorkflow();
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
    await DBOS.registerQueue(CHANNEL_EVENTS_QUEUE);

    setChannelEventRuntime({ db: database.db });
    setChannelSegmentPumpRuntime({
      segments,
      automations,
      studioContextFactory: async () => null,
      systemDatabaseUrl: databaseUrl,
      noticeDropped: async (segmentId, turnId, taken) => {
        turns.set(segmentId, [...(turns.get(segmentId) ?? []), turnId]);
        if (taken) told.set(segmentId, taken);
      },
    });
    dispatch = {
      automations,
      segments,
      startPump: startChannelSegmentPump,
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
    setChannelEventStarter(startChannelEvent);
  });

  afterAll(async () => {
    setChannelEventStarter(null);
    setChannelMessageDispatcher(null);
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  });

  /** A connection, a trigger on it alone, and its events route. */
  async function setup(trigger: Record<string, unknown> = {}) {
    const created = await channels.createConnection({
      organizationId: ORG,
      source: "whatsapp",
      externalId: `+55${run}${++n}`,
    });
    if (!created) throw new Error("connection not created");
    const connection = created.connection;
    const automation = await automations.create({
      organization_id: ORG,
      name: "On channel messages",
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
        debounce: { quiet_ms: QUIET_MS, max_wait_ms: 20_000 },
        ...trigger,
      }),
    });
    const ctx = {
      organization: { id: ORG },
      storage: { channels },
      db: database.db,
    } as unknown as StudioContext;
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", ctx);
      await next();
    });
    app.route(`/api/${ORG}`, createChannelEventsRoutes());
    const post = (body: string) =>
      app.request(`/api/${ORG}/channels/connections/${connection.id}/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.token}`,
          "content-type": "application/json",
        },
        body,
      });
    return { connection, post };
  }

  const batch = (id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      events: [
        {
          type: "message.upsert",
          message: {
            id,
            conversation_id: "group-1",
            ts: new Date().toISOString(),
            text: `message ${id}`,
            author_id: "u-1",
            addressed: true,
            ...extra,
          },
        },
      ],
    });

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

  /** Post a batch and wait for the connection's runs to end. */
  async function ingest(
    connectionId: string,
    post: (body: string) => Response | Promise<Response>,
    body: string,
  ) {
    const res = await post(body);
    expect(res.status).toBe(200);
    for (const run of await runsOf(connectionId)) {
      await DBOS.retrieveWorkflow(run.workflowID)
        .getResult()
        .catch(() => undefined);
    }
    return res;
  }

  const storedIds = async (connectionId: string) =>
    (
      await database.db
        .selectFrom("channels.messages")
        .select("external_id")
        .where("connection_id", "=", connectionId)
        .execute()
    ).map((m) => m.external_id);

  const segmentOf = async (connectionId: string) =>
    until(async () =>
      database.db
        .selectFrom("channel_segments")
        .select(["id", "segment_key"])
        .where("connection_id", "=", connectionId)
        .executeTakeFirst(),
    );

  const turnRuns = async (segmentId: string) =>
    (
      await DBOS.listWorkflows({
        workflowName: "channelSegmentPumpWorkflow",
        queueName: CHANNEL_SEGMENTS_QUEUE,
        loadInput: true,
      })
    ).filter(
      (w) =>
        (w.input as [{ segmentId: string }] | undefined)?.[0]?.segmentId ===
        segmentId,
    );

  it("answers 200 at once; a resend is another run, which stores and offers nothing twice", async () => {
    const { connection, post } = await setup();
    const body = batch("m-1");
    const [first, again] = await Promise.all([post(body), post(body)]);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ accepted: 1 });
    expect(again.status).toBe(200);
    await ingest(connection.id, post, body);
    expect(await runsOf(connection.id)).toHaveLength(3);
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    await new Promise((r) => setTimeout(r, QUIET_MS + 2_000));
    expect(await turnRuns(segment.id)).toHaveLength(1);
  }, 60_000);

  it("offers a message stored but never offered, and never one offered already", async () => {
    const { connection, post } = await setup();
    // Stored by a run that stopped before its offer.
    const body = batch("m-1");
    await channels.ingest(ORG, connection.id, [JSON.parse(body).events[0]]);
    await ingest(connection.id, post, body);
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);

    // Offered when it didn't match; an edit that now matches (a mention
    // added) isn't offered again.
    await ingest(connection.id, post, batch("m-2", { addressed: false }));
    await ingest(connection.id, post, batch("m-2"));
    await new Promise((r) => setTimeout(r, QUIET_MS + 2_000));
    expect(turns.get(segment.id)).toHaveLength(1);
    expect(
      await database.db
        .selectFrom("channel_segment_messages")
        .select("message_id")
        .where("message_id", "=", "m-2")
        .where("segment_id", "=", segment.id)
        .execute(),
    ).toEqual([]);
  }, 60_000);

  it("a hand-over waits for its answer; one the workflow refuses answers 400", async () => {
    const { connection, post } = await setup();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    try {
      // No Dex's DM automation here: none takes it.
      const started = Date.now();
      const res = await post(batch("m-1", { handed_over: true }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: 1, handed: 0 });
      expect(Date.now() - started).toBeLessThan(10_000);

      const refused = await post(
        batch("m-2", { handed_over: true, ts: "yesterday" }),
      );
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "Invalid body" });
    } finally {
      delete process.env[DM_SOURCE_CONNECTION_ENV];
    }
  }, 30_000);

  it("a hand-over not settled answers 503, and so does one not decided in 10s; the resend answers it once", async () => {
    const { connection, post } = await setup();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    try {
      // What decides it can't be read: not "none took it".
      setChannelMessageDispatcher({
        ...dispatch,
        segments: Object.assign(Object.create(segments), {
          handedOver: () => Promise.reject(new Error("db hiccup")),
        }) as ChannelSegmentsStorage,
      });
      const unsettled = await post(batch("m-1", { handed_over: true }));
      expect(unsettled.status).toBe(503);
      expect(unsettled.headers.get("retry-after")).toBe("5");
      setChannelMessageDispatcher(dispatch);
      const resent = await post(batch("m-1", { handed_over: true }));
      expect(resent.status).toBe(200);
      expect(await resent.json()).toEqual({ accepted: 1, handed: 0 });

      // Its store failing for longer than the route waits: no answer yet.
      setChannelEventRuntime({
        db: database.db.withPlugin({
          transformQuery: () => {
            throw Object.assign(new Error("connection reset"), {
              code: "ECONNRESET",
            });
          },
          transformResult: async (args) => args.result,
        }),
      });
      try {
        const late = await post(batch("m-2", { handed_over: true }));
        expect(late.status).toBe(503);
      } finally {
        setChannelEventRuntime({ db: database.db });
      }
      // Its run stores it once the database is back.
      for (const r of await runsOf(connection.id)) {
        await DBOS.retrieveWorkflow(r.workflowID).getResult();
      }
      expect((await storedIds(connection.id)).sort()).toEqual(["m-1", "m-2"]);
    } finally {
      setChannelMessageDispatcher(dispatch);
      delete process.env[DM_SOURCE_CONNECTION_ENV];
    }
  }, 90_000);

  it("a resend after a run died runs again and stores it", async () => {
    const { connection, post } = await setup();
    const body = batch("m-1");
    // Its store fails (the database down), and the run is stopped.
    let failed = 0;
    setChannelEventRuntime({
      db: database.db.withPlugin({
        transformQuery: () => {
          failed++;
          throw new Error("database down");
        },
        transformResult: async (args) => args.result,
      }),
    });
    try {
      expect((await post(body)).status).toBe(200);
      await until(async () => failed > 0);
      const [dead] = await runsOf(connection.id);
      await DBOS.cancelWorkflow(dead!.workflowID);
      // Its function stops at the step's next retry (2s), which checks for
      // the cancellation.
      await new Promise((r) => setTimeout(r, 4_000));
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(await storedIds(connection.id)).toEqual([]);

    await ingest(connection.id, post, body);
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
    expect(await runsOf(connection.id)).toHaveLength(2);
  }, 60_000);

  /** The workflow's database, failing while `fails()` says so. */
  const failing = (fails: () => boolean, code = "ECONNRESET") =>
    database.db.withPlugin({
      transformQuery: (args) => {
        if (fails()) {
          throw Object.assign(new Error(`database: ${code}`), { code });
        }
        return args.node;
      },
      transformResult: async (args) => args.result,
    });

  it("a message stored late is judged by when the request came, not by when it was stored", async () => {
    // Taken only while under 3s old; its store takes longer (2s + 4s).
    const { connection, post } = await setup({ max_age_s: 3 });
    let failures = 0;
    setChannelEventRuntime({ db: failing(() => failures++ < 2) });
    try {
      await ingest(connection.id, post, batch("m-1"));
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(failures).toBeGreaterThan(2);
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
  }, 60_000);

  it("marks offered every message no failure left undecided", async () => {
    const { connection } = await setup();
    const { inserted } = await channels.ingest(ORG, connection.id, [
      JSON.parse(batch("good")).events[0],
      JSON.parse(batch("bad")).events[0],
    ]);
    // Its trigger fails on "bad" every time.
    const offered = await offerIngestedMessages(
      {
        ...dispatch,
        transaction: (fn) =>
          database.db.transaction().execute((trx) => {
            const tx = new ChannelSegmentsStorage(trx);
            return fn({
              automations: createAutomationsStorage(trx),
              segments: Object.assign(tx, {
                place: (...a: Parameters<typeof tx.place>) =>
                  a[1].messageId === "bad"
                    ? Promise.reject(new Error("deadlock"))
                    : ChannelSegmentsStorage.prototype.place.apply(tx, a),
              }),
            });
          }),
      },
      ORG,
      "whatsapp",
      inserted,
      Date.now(),
    );
    expect(offered.failed).toBe(true);
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["external_id", "offered_at"])
      .where("connection_id", "=", connection.id)
      .orderBy("external_id")
      .execute();
    expect(rows.map((r) => [r.external_id, r.offered_at !== null])).toEqual([
      ["bad", false],
      ["good", true],
    ]);
  });

  /** A run of `body` on `connectionId` that keeps failing to store, while
   *  the database fails; resolves once it has failed once. */
  const failingRun = async (
    connectionId: string,
    post: (body: string) => Promise<Response> | Response,
    body: string,
  ) => {
    let failures = 0;
    setChannelEventRuntime({
      db: failing(() => {
        failures++;
        return true;
      }),
    });
    expect((await post(body)).status).toBe(200);
    await until(async () => failures > 0);
    const [run] = (await runsOf(connectionId)).filter(
      (w) => w.status === "PENDING",
    );
    return run!.workflowID;
  };

  /** Stopped, as DBOS.shutdown() waits for: at its sleep's end. */
  const stopped = async (id: string) => {
    await expect(DBOS.retrieveWorkflow(id).getResult()).rejects.toThrow();
    expect((await DBOS.getWorkflowStatus(id))?.status).toBe("CANCELLED");
  };

  it("a run paused on the way out stops after its sleep, and resumed for a live pod stores the batch", async () => {
    const { connection, post } = await setup();
    try {
      const id = await failingRun(connection.id, post, batch("m-1"));
      expect(await pauseChannelEvents(database.db, DBOS.executorID)).toEqual([
        id,
      ]);
      await stopped(id);
      setChannelEventRuntime({ db: database.db });
      expect(await resumeChannelEvents(database.db, [id])).toEqual([id]);
      // Once: a second resume (the force-exit's) finds it running.
      expect(await resumeChannelEvents(database.db, [id])).toEqual([]);
      await DBOS.retrieveWorkflow(id).getResult();
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
  }, 60_000);

  it("the sweep resumes a run left paused past any grace period, never one cancelled on purpose", async () => {
    const a = await setup();
    const b = await setup();
    let paused: string;
    let cancelled: string;
    try {
      paused = await failingRun(a.connection.id, a.post, batch("m-1"));
      expect(await pauseChannelEvents(database.db, DBOS.executorID)).toEqual([
        paused,
      ]);
      await stopped(paused);
      cancelled = await failingRun(b.connection.id, b.post, batch("m-2"));
      await DBOS.cancelWorkflow(cancelled);
      await stopped(cancelled);
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    // Paused just now: its pod may still be stopping it.
    expect(await resumeChannelEvents(database.db)).toEqual([]);
    await sql`UPDATE dbos.workflow_status
      SET updated_at = updated_at - ${PAUSED_STALE_MS + 1_000}
      WHERE workflow_uuid IN (${paused}, ${cancelled})`.execute(database.db);
    expect(await resumeChannelEvents(database.db)).toEqual([paused]);
    await DBOS.retrieveWorkflow(paused).getResult();
    expect(await storedIds(a.connection.id)).toEqual(["m-1"]);
    expect((await DBOS.getWorkflowStatus(cancelled))?.status).toBe("CANCELLED");
    expect(await storedIds(b.connection.id)).toEqual([]);
  }, 60_000);

  it("a hand-over whose batch can never be stored is answered 'none took it', so the worker answers", async () => {
    const { connection, post } = await setup();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    setChannelEventRuntime({ db: failing(() => true, "22P02") });
    try {
      const res = await post(batch("m-1", { handed_over: true }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: 1, handed: 0 });
    } finally {
      setChannelEventRuntime({ db: database.db });
      delete process.env[DM_SOURCE_CONNECTION_ENV];
    }
  }, 30_000);

  it("a store that fails for a while is tried again until it stores", async () => {
    const { connection, post } = await setup();
    let failures = 0;
    setChannelEventRuntime({
      db: database.db.withPlugin({
        transformQuery: (args) => {
          if (failures < 3) {
            failures++;
            throw Object.assign(new Error("connection reset"), {
              code: "ECONNRESET",
            });
          }
          return args.node;
        },
        transformResult: async (args) => args.result,
      }),
    });
    try {
      await ingest(connection.id, post, batch("m-1"));
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(failures).toBe(3);
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
    const [run] = await runsOf(connection.id);
    expect((await DBOS.getWorkflowStatus(run!.workflowID))?.status).toBe(
      "SUCCESS",
    );
  }, 60_000);
});
