/**
 * The worker's ingest route, `channelEventWorkflow`, the segment debounce and
 * `channelSegmentTurnWorkflow` against real Postgres and a real DBOS
 * executor. A turn's context can't be built here (no model credentials), so
 * each turn reads its segment's pending messages and drops them as
 * unreadable: which messages a turn took shows in the turn id it notices
 * (`turnMessageId` of the last one) and in what is left undelivered.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Hono } from "hono";
import { sql } from "kysely";
import { createChannelEventsRoutes } from "@/api/routes/channels-events";
import { authOrganizationApi } from "@/auth";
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
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import {
  type ProvisionChannelAccountInput,
  provisionChannelAccount,
} from "@/tools/channel-accounts/provision";
import { allowedMessages } from "@/tools/channels/policy-gate";
import { FILE_WAIT_MS } from "./channel-files";
import { STUDIO_PACK_AGENTS } from "@/tools/virtual/studio-pack";
import { offerIngestedMessages } from "./channel-message";
import {
  registerChannelEventWorkflow,
  stopChannelEventRetries,
  setChannelEventRuntime,
  setChannelEventStarter,
  startChannelEvent,
} from "./channel-event-workflow";
import {
  type ChannelMessageDeps,
  channelMessageEventKey,
  dispatchChannelMessages,
  type SegmentDebounce,
  setChannelMessageDispatcher,
  turnMessageId,
} from "./channel-message";
import {
  cancelStaleSegmentWorkflows,
  debounceSegmentTurn,
  registerChannelSegmentTurnWorkflow,
  setChannelSegmentTurnRuntime,
  sweepChannelSegments,
} from "./channel-segment-turn";
import { debounceTurns, placingTurns } from "./channel-step-turns";
import { channelMessageFiles, setAutomationRuntime } from "./dbos-workflow";

const ORG = "org_1";
/** Long enough that a batch's workflow ends well inside it. */
const QUIET_MS = 3_000;

/** A step that places a turn, as the hub forwarder's and Jira's do: it
 *  records the turn, and its workflow debounces it. */
const debounceFromStep = DBOS.registerWorkflow(
  async (call: SegmentDebounce) => {
    const { turns } = await DBOS.runStep(
      placingTurns(() => debounceSegmentTurn(call)),
      { name: "debounceFromStep" },
    );
    await debounceTurns(turns);
  },
  { name: "testDebounceFromStep" },
);

/** The previous version's pump, as the queue it ran on sees it: running
 *  until released. */
let releaseOldPump = () => {};
const oldPump = DBOS.registerWorkflow(
  async () => {
    await new Promise<void>((r) => {
      releaseOldPump = r;
    });
  },
  { name: "channelSegmentPumpWorkflow" },
);

/** An automation's plain run, as far as the files of its message. */
const plainRun = DBOS.registerWorkflow(channelMessageFiles, {
  name: "testPlainRunFiles",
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

/** Nothing placed in these tests is too old to take. */
const LONG_AGO = new Date(0);

describe("channel ingest through channelEventWorkflow (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let dispatch: ChannelMessageDeps;
  /** Turn ids each turn dropped, by segment. */
  const turns = new Map<string, string[]>();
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
    // The previous version's queue, where its pumps ran.
    await DBOS.registerQueue("channel-segments", {
      partitionQueue: true,
      concurrency: 1,
    });

    setChannelEventRuntime({ db: database.db });
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: async () => null,
      droppedForTest: (segmentId, turnId) => {
        turns.set(segmentId, [...(turns.get(segmentId) ?? []), turnId]);
      },
    });
    dispatch = {
      automations,
      segments,
      debounceTurn: debounceSegmentTurn,
      // No plain trigger here: nothing to enqueue.
      fire: async () => {},
      markOffered: (messages) => channels.markOffered(messages),
      policy: (messages) => allowedMessages({ channels }, messages),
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
    releaseOldPump();
    setChannelEventStarter(null);
    setChannelMessageDispatcher(null);
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    // It waits for the runs that the tests left, each inside a wait of its own.
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  }, 60_000);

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
      type: "channel_trigger",
      connection_id: connection.id,
      event_type: "message",
      params: JSON.stringify({
        conversation: true,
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
    return { connection, automation, post };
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
        workflowName: "channelSegmentTurnWorkflow",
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
    const runs = await runsOf(connection.id);
    expect(runs).toHaveLength(3);
    // Enqueued on the queue the worker pods run, not run where it came,
    // in the connection's own partition.
    for (const run of runs) {
      expect(run.queueName).toBe(CHANNEL_EVENTS_QUEUE);
      expect(run.queuePartitionKey).toBe(connection.id);
    }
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
    // 1s + 2s + 4s of waits before it stores.
    setChannelEventRuntime({ db: failing(() => failures++ < 3) });
    try {
      await ingest(connection.id, post, batch("m-1"));
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(failures).toBeGreaterThan(3);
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

  it("a store failing in a way no retry passes (a bug) ends the run at once", async () => {
    const { connection, post } = await setup();
    let tries = 0;
    setChannelEventRuntime({
      db: database.db.withPlugin({
        transformQuery: () => {
          tries++;
          throw new TypeError("cannot read properties of undefined");
        },
        transformResult: async (args) => args.result,
      }),
    });
    const started = Date.now();
    try {
      expect((await post(batch("m-1"))).status).toBe(200);
      const [run] = await runsOf(connection.id);
      await expect(
        DBOS.retrieveWorkflow(run!.workflowID).getResult(),
      ).rejects.toThrow("cannot read properties");
      expect((await DBOS.getWorkflowStatus(run!.workflowID))?.status).toBe(
        "ERROR",
      );
    } finally {
      setChannelEventRuntime({ db: database.db });
    }
    expect(tries).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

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

  it("a lost connection that surfaces only as the rollback's error, with no code, is tried again", async () => {
    const { connection, post } = await setup();
    let failures = 0;
    setChannelEventRuntime({
      db: database.db.withPlugin({
        transformQuery: (args) => {
          if (failures < 2) {
            failures++;
            throw new Error(
              "Client has encountered a connection error and is not queryable",
            );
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
    expect(failures).toBe(2);
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
  }, 60_000);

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
    // And offered: its turn is placed.
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
  }, 60_000);

  it("a shutdown stops a run retrying its store at its next wait, left PENDING for the hand-off, which a live pod finishes", async () => {
    const { connection, post } = await setup();
    let tries = 0;
    setChannelEventRuntime({
      db: failing(() => {
        tries++;
        return true;
      }),
    });
    let id: string;
    try {
      expect((await post(batch("m-1"))).status).toBe(200);
      await until(async () => tries > 0);
      stopChannelEventRetries();
      const left = tries;
      // Still trying, it would have tried again by now (1s, then 2s).
      await new Promise((r) => setTimeout(r, 5_000));
      expect(tries).toBe(left);
      const [run] = await runsOf(connection.id);
      id = run!.workflowID;
      expect((await DBOS.getWorkflowStatus(id))?.status).toBe("PENDING");
    } finally {
      setChannelEventRuntime({ db: database.db });
      // This process is the live pod now.
      stopChannelEventRetries(false);
    }
    // What the hand-off does (`resumeWorkflows`), for a live executor.
    await (await DBOS.resumeWorkflow(id)).getResult();
    expect(await storedIds(connection.id)).toEqual(["m-1"]);
  }, 60_000);

  it("three messages within the quiet period are one turn with all three; one after it is a second turn", async () => {
    const { connection, post } = await setup();
    for (const id of ["m-1", "m-2", "m-3"]) {
      await ingest(connection.id, post, batch(id));
    }
    const segment = await segmentOf(connection.id);
    const firstTurn = turnMessageId(segment.segment_key, "m-3");
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([firstTurn]);
    expect(await segments.undelivered(segment.id, 50)).toEqual([]);

    // After the burst went to its turn (in production, while the gate runs
    // it): a turn of its own, not lost.
    await ingest(connection.id, post, batch("m-4"));
    await until(async () => (turns.get(segment.id)?.length ?? 0) > 1);
    expect(turns.get(segment.id)).toEqual([
      firstTurn,
      turnMessageId(segment.segment_key, "m-4"),
    ]);
    expect(await segments.undelivered(segment.id, 50)).toEqual([]);

    // Nothing more runs: one turn run per burst.
    await new Promise((r) => setTimeout(r, QUIET_MS + 2_000));
    expect(await turnRuns(segment.id)).toHaveLength(2);
    expect(turns.get(segment.id)).toHaveLength(2);
  }, 60_000);

  it("a debounce from a request and one from a DBOS step share the segment's debouncer", async () => {
    const { connection, post } = await setup();
    await ingest(connection.id, post, batch("m-1"));
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    turns.delete(segment.id);

    // Placed as ingestion would, then debounced from both kinds of caller.
    const call: SegmentDebounce = {
      organizationId: ORG,
      segmentId: segment.id,
      firstMessageId: "m-2",
      debounce: { quiet_ms: QUIET_MS, max_wait_ms: 20_000 },
    };
    await ingest(connection.id, post, batch("m-2"));
    await debounceSegmentTurn(call);
    await (await DBOS.startWorkflow(debounceFromStep)(call)).getResult();
    await until(async () => turns.get(segment.id)?.length);
    await new Promise((r) => setTimeout(r, QUIET_MS + 2_000));
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-2"),
    ]);
  }, 60_000);

  /** A message stored and placed as a process that died before its
   *  debounce would leave it. */
  async function placedOnly(connectionId: string, id: string) {
    const { inserted } = await channels.ingest(ORG, connectionId, [
      JSON.parse(batch(id)).events[0],
    ]);
    await dispatchChannelMessages(
      {
        automations,
        segments,
        debounceTurn: async () => {},
        // No plain trigger here: nothing to enqueue.
        fire: async () => {},
      },
      ORG,
      "whatsapp",
      inserted,
    );
  }

  it("the sweep debounces messages placed with no debounce, a hand-over's too", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    const segment = await segmentOf(connection.id);
    expect(
      (await segments.undelivered(segment.id, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);
    // Taken as a hand-over: the sweep debounces it with what that carried.
    await segments.markHandedOver(
      channelMessageEventKey({
        connectionId: connection.id,
        conversationId: "group-1",
        externalId: "m-1",
      }),
      {
        triggerId: "trigger-x",
        pump: {
          organizationId: ORG,
          segmentId: segment.id,
          firstMessageId: "m-1",
        },
      },
    );

    await sweepChannelSegments();
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
    expect(await segments.undelivered(segment.id, 50)).toEqual([]);
  }, 60_000);

  it("a debouncer that outlived its deadline is cancelled, and the segment debounces again", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    const segment = await segmentOf(connection.id);
    // A debouncer that won't end soon, made to look 20 minutes old (as one
    // whose process died, or of a version no process runs).
    await debounceSegmentTurn({
      organizationId: ORG,
      segmentId: segment.id,
      firstMessageId: "m-1",
      debounce: { quiet_ms: 60_000, max_wait_ms: 120_000 },
    });
    const [debouncer] = await until(async () => {
      const open = (
        await DBOS.listWorkflows({
          workflowName: "_dbos_debouncer_workflow",
          status: ["ENQUEUED", "PENDING"],
          loadInput: true,
        })
      ).filter((w) => JSON.stringify(w.input ?? []).includes(segment.id));
      return open.length ? open : null;
    });
    await sql`UPDATE dbos.workflow_status
      SET created_at = created_at - 20 * 60 * 1000
      WHERE workflow_uuid = ${debouncer!.workflowID}`.execute(database.db);

    await cancelStaleSegmentWorkflows();
    expect((await DBOS.getWorkflowStatus(debouncer!.workflowID))?.status).toBe(
      "CANCELLED",
    );
    await debounceSegmentTurn({
      organizationId: ORG,
      segmentId: segment.id,
      firstMessageId: "m-1",
      debounce: { quiet_ms: 500, max_wait_ms: 5_000 },
    });
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
  }, 60_000);

  it("a take marks its messages delivered at once: what reads the undelivered ones (the previous version's pump) finds none", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    await placedOnly(connection.id, "m-2");
    const segment = await segmentOf(connection.id);
    const taken = await segments.take(segment.id, 50, LONG_AGO);
    expect(await segments.undelivered(segment.id, 50)).toEqual([]);
    const range = taken?.through
      ? { after: taken.after, through: taken.through }
      : undefined;
    expect(
      (await segments.undelivered(segment.id, 50, undefined, range)).map(
        (m) => m.id,
      ),
    ).toEqual(["m-1", "m-2"]);
    // Turns of a segment run one at a time: one taking again finds the
    // take unfinished (its turn stopped) and takes the same messages.
    expect(await segments.take(segment.id, 50, LONG_AGO)).toEqual({
      ...taken!,
      more: false,
    });
    await segments.finishTake(segment.id, taken!.through!);
    expect((await segments.take(segment.id, 50, LONG_AGO))?.through).toBeNull();
  });

  it("a take passes over messages placed longer ago than the trigger's max_age_s", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    await placedOnly(connection.id, "m-2");
    const segment = await segmentOf(connection.id);
    await sql`UPDATE channel_segment_messages
      SET created_at = now() - interval '2 hours'
      WHERE segment_id = ${segment.id} AND message_id = 'm-1'`.execute(
      database.db,
    );
    const staleBefore = new Date(Date.now() - 45 * 60_000);
    const taken = await segments.take(segment.id, 50, staleBefore);
    expect(taken?.after?.id).toBe("m-1");
    expect(taken?.through?.id).toBe("m-2");

    // All of it stale: nothing to deliver, and passed over.
    await placedOnly(connection.id, "m-3");
    await segments.finishTake(segment.id, taken!.through!);
    await sql`UPDATE channel_segment_messages
      SET created_at = now() - interval '2 hours'
      WHERE segment_id = ${segment.id} AND message_id = 'm-3'`.execute(
      database.db,
    );
    expect((await segments.take(segment.id, 50, staleBefore))?.through).toBe(
      null,
    );
    expect(await segments.undelivered(segment.id, 50)).toEqual([]);
  });

  it("the sweep offers a message stored but never offered, once its offer is past", async () => {
    const { connection } = await setup();
    await channels.ingest(ORG, connection.id, [
      JSON.parse(batch("m-1")).events[0],
    ]);
    await sql`UPDATE channels.messages SET updated_at = now() - interval '10 minutes'
      WHERE connection_id = ${connection.id}`.execute(database.db);
    await sweepChannelSegments();
    const segment = await segmentOf(connection.id);
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
    const row = await database.db
      .selectFrom("channels.messages")
      .select("offered_at")
      .where("connection_id", "=", connection.id)
      .executeTakeFirstOrThrow();
    expect(row.offered_at).not.toBeNull();
  }, 60_000);

  // Author ids as the worker sends them; the phone is on the person row.
  const ANA = "00000000-0000-4000-8000-000000000001";
  const BIA = "00000000-0000-4000-8000-000000000002";
  const person = (id: string, phone: string) => ({
    type: "person.upsert" as const,
    person: { id, phone },
  });

  /** Which of a connection's messages were decided, and which were placed
   *  in a segment. */
  const outcomeOf = async (connectionId: string) => {
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["external_id", "offered_at"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();
    const placed = await database.db
      .selectFrom("channel_segment_messages as m")
      .innerJoin("channel_segments as s", "s.id", "m.segment_id")
      .select("m.message_id")
      .where("s.connection_id", "=", connectionId)
      .execute();
    return {
      offered: rows.filter((r) => r.offered_at).map((r) => r.external_id),
      placed: placed.map((p) => p.message_id),
    };
  };

  it("a worker's batch is stored whole, and only what the stored policy lets through is offered", async () => {
    const { connection, post } = await setup();
    await channels.setConnectionPolicy(ORG, connection.id, {
      allow: { phones: ["15550000001"], scope: "author" },
    });
    await ingest(
      connection.id,
      post,
      JSON.stringify({
        events: [
          person(ANA, "15550000001"),
          person(BIA, "15550000002"),
          ...JSON.parse(batch("m-1", { author_id: ANA })).events,
          ...JSON.parse(batch("m-2", { author_id: BIA })).events,
        ],
      }),
    );
    expect((await storedIds(connection.id)).sort()).toEqual(["m-1", "m-2"]);
    expect(await outcomeOf(connection.id)).toEqual({
      offered: ["m-1", "m-2"],
      placed: ["m-1"],
    });
  }, 30_000);

  it("a hand-over the policy refuses is answered so the worker stays silent, a resend and one Studio took before included", async () => {
    const { connection, post } = await setup();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    try {
      // Taken before the policy; the worker never heard so.
      await placedOnly(connection.id, "m-0");
      const segment = await segmentOf(connection.id);
      await segments.markHandedOver(
        channelMessageEventKey({
          connectionId: connection.id,
          conversationId: "group-1",
          externalId: "m-0",
        }),
        {
          triggerId: "trigger-x",
          pump: {
            organizationId: ORG,
            segmentId: segment.id,
            firstMessageId: "m-0",
          },
        },
      );
      await channels.setConnectionPolicy(ORG, connection.id, {
        block: { phones: ["15550000002"] },
      });
      await channels.ingest(ORG, connection.id, [person(BIA, "15550000002")]);
      for (const id of ["m-0", "m-1", "m-1"]) {
        const res = await post(
          batch(id, { handed_over: true, author_id: BIA }),
        );
        expect(res.status).toBe(200);
        // The deployed worker answers it itself on 0, or with no count.
        expect(await res.json()).toEqual({
          accepted: 1,
          handed: 1,
          policy_refused: 1,
        });
      }
      expect((await outcomeOf(connection.id)).placed).toEqual(["m-0"]);
    } finally {
      delete process.env[DM_SOURCE_CONNECTION_ENV];
    }
  }, 60_000);

  it("a first direct message is judged by the conversation's phone, with no person stored", async () => {
    const { connection, post } = await setup();
    await channels.setConnectionPolicy(ORG, connection.id, {
      allow: { phones: ["15550000001"] },
    });
    for (const [id, author_id, phone] of [
      ["m-1", ANA, "15550000001"],
      ["m-2", BIA, "15550000002"],
    ] as const) {
      const conversation_id = `${phone}@s.whatsapp.net`;
      await ingest(
        connection.id,
        post,
        batch(id, { author_id, conversation_id }),
      );
    }
    expect(await outcomeOf(connection.id)).toEqual({
      offered: ["m-1", "m-2"],
      placed: ["m-1"],
    });
  }, 60_000);

  it("the sweep offers only what the policy lets through, and decides the rest", async () => {
    const { connection } = await setup();
    await channels.setConnectionPolicy(ORG, connection.id, {
      block: { phones: ["15550000002"] },
    });
    await channels.ingest(ORG, connection.id, [
      person(ANA, "15550000001"),
      person(BIA, "15550000002"),
      JSON.parse(batch("m-1", { author_id: ANA })).events[0],
      JSON.parse(batch("m-2", { author_id: BIA })).events[0],
      JSON.parse(
        batch("m-3", { author_id: "00000000-0000-4000-8000-000000000003" }),
      ).events[0],
    ]);
    await sql`UPDATE channels.messages SET updated_at = now() - interval '10 minutes'
      WHERE connection_id = ${connection.id}`.execute(database.db);
    await sweepChannelSegments();
    // The sweep runs on after it is started.
    await until(
      async () => (await outcomeOf(connection.id)).offered.length === 3,
    );
    expect(await outcomeOf(connection.id)).toEqual({
      offered: ["m-1", "m-2", "m-3"],
      placed: ["m-1"],
    });
  }, 60_000);

  it("a turn waits while the previous version's pump of its segment runs", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    const segment = await segmentOf(connection.id);
    const pump = await DBOS.startWorkflow(oldPump, {
      queueName: "channel-segments",
      enqueueOptions: { queuePartitionKey: segment.id },
    })();
    await until(
      async () =>
        (await DBOS.getWorkflowStatus(pump.workflowID))?.status === "PENDING",
    );
    await debounceSegmentTurn({
      organizationId: ORG,
      segmentId: segment.id,
      firstMessageId: "m-1",
      debounce: { quiet_ms: 200, max_wait_ms: 1_000 },
    });
    await new Promise((r) => setTimeout(r, 6_000));
    expect(turns.get(segment.id)).toBeUndefined();
    expect(
      (await segments.undelivered(segment.id, 50)).map((m) => m.id),
    ).toEqual(["m-1"]);

    releaseOldPump();
    await until(async () => turns.get(segment.id)?.length, 30_000);
    expect(turns.get(segment.id)).toEqual([
      turnMessageId(segment.segment_key, "m-1"),
    ]);
  }, 60_000);

  it("a turn stopped after its take loses nothing: the next one, or the sweep's, takes it again", async () => {
    const { connection } = await setup();
    await placedOnly(connection.id, "m-1");
    const segment = await segmentOf(connection.id);
    const turnId = turnMessageId(segment.segment_key, "m-1");

    // Handed off (or recovered) after its take: the turn that runs next
    // takes the same messages.
    expect((await segments.take(segment.id, 50, LONG_AGO))?.through?.id).toBe(
      "m-1",
    );
    await debounceSegmentTurn({
      organizationId: ORG,
      segmentId: segment.id,
      firstMessageId: "m-1",
      debounce: { quiet_ms: 200, max_wait_ms: 1_000 },
    });
    await until(async () => turns.get(segment.id)?.length);
    expect(turns.get(segment.id)).toEqual([turnId]);

    // Cancelled after its take, nothing else coming: the sweep finds the
    // take that never finished.
    await placedOnly(connection.id, "m-2");
    expect((await segments.take(segment.id, 50, LONG_AGO))?.through?.id).toBe(
      "m-2",
    );
    await sql`UPDATE channel_segments SET taken_at = now() - interval '20 minutes'
      WHERE id = ${segment.id}`.execute(database.db);
    await sweepChannelSegments();
    await until(async () => (turns.get(segment.id)?.length ?? 0) > 1);
    expect(turns.get(segment.id)).toEqual([
      turnId,
      turnMessageId(segment.segment_key, "m-2"),
    ]);
    // The turn's last step, after the one that notes its id here.
    await until(
      async () =>
        (
          await database.db
            .selectFrom("channel_segments")
            .select("taken_at")
            .where("id", "=", segment.id)
            .executeTakeFirstOrThrow()
        ).taken_at === null,
    );
  }, 60_000);

  describe("a message whose file is on its way", () => {
    let mayRead = true;
    const live = () => ({ observed_at: new Date().toISOString() });
    const photoPath = (id: string) =>
      `channels/media/whatsapp/group-1/${id}/photo.jpg`;
    /** A message with a photo: as its source first tells of it, before the
     *  file is sent, and (with its `path`) after. */
    const photo = (id: string, path?: string) =>
      batch(id, {
        ...live(),
        attachments: [
          { name: "photo.jpg", type: "image/jpeg", ...(path ? { path } : {}) },
        ],
      });
    const photoArrives = async (
      { connection, post }: Awaited<ReturnType<typeof setup>>,
      id: string,
    ) => {
      const path = photoPath(id);
      await channelOrgFs(database.db, ORG).write("home", path, "a photo", {
        actor: "source",
      });
      await ingest(connection.id, post, photo(id, path));
    };
    /** How many times the segment's turns went to take their messages. */
    const takes = async (segmentId: string) => {
      const steps = await Promise.all(
        (await turnRuns(segmentId)).map((r) =>
          DBOS.listWorkflowSteps(r.workflowID),
        ),
      );
      return steps.flat().filter((s) => s?.name === "takeSegmentTurn").length;
    };
    /** A plain run on `id`, waiting `waitMs` at most, and its text. */
    const runOn = async (
      { connection, automation }: Awaited<ReturnType<typeof setup>>,
      id: string,
      waitMs?: number,
    ) => {
      const run = await DBOS.startWorkflow(plainRun)(automation, {
        connectionId: connection.id,
        conversationId: "group-1",
        id,
        replyTo: null,
        ...(waitMs ? { filesUntil: Date.now() + waitMs } : {}),
      });
      return {
        status: async () => (await run.getStatus())?.status,
        text: async () =>
          (await run.getResult())
            .map((p) => (p.type === "text" ? p.text : ""))
            .join("\n"),
      };
    };

    beforeAll(() => {
      setAutomationRuntime({
        storage: automations,
        channels,
        studioContextFactory: async () =>
          ({
            db: database.db,
            access: { can: async () => mayRead },
            storage: { channels },
          }) as unknown as StudioContext,
      });
    });

    afterAll(async () => {
      // Where the dev object storage behind `channelOrgFs` wrote the files.
      await rm(`./data/assets/${ORG}`, { recursive: true, force: true });
    });

    it("holds the turn until it comes, and what is said meanwhile goes in that turn", async () => {
      const chat = await setup();
      await ingest(chat.connection.id, chat.post, photo("p-1"));
      const segment = await segmentOf(chat.connection.id);
      await until(async () => (await takes(segment.id)) > 1);
      await ingest(chat.connection.id, chat.post, batch("m-2"));
      expect(turns.get(segment.id)).toBeUndefined();

      await photoArrives(chat, "p-1");
      await until(async () => turns.get(segment.id)?.length);
      expect(turns.get(segment.id)).toEqual([
        turnMessageId(segment.segment_key, "m-2"),
      ]);
      expect(await segments.undelivered(segment.id, 50)).toEqual([]);
    }, 60_000);

    it("holds the turn no longer than its limit when it never comes", async () => {
      const { connection, post } = await setup();
      await ingest(connection.id, post, photo("p-2"));
      const segment = await segmentOf(connection.id);
      await until(async () => (await takes(segment.id)) > 1);
      expect(turns.get(segment.id)).toBeUndefined();
      await sql`UPDATE channel_segment_messages
        SET created_at = created_at - ${FILE_WAIT_MS} * interval '1 millisecond'
        WHERE segment_id = ${segment.id}`.execute(database.db);
      await until(async () => turns.get(segment.id)?.length);
      expect(turns.get(segment.id)).toEqual([
        turnMessageId(segment.segment_key, "p-2"),
      ]);
    }, 60_000);

    it("doesn't hold a turn whose messages have none", async () => {
      const { connection, post } = await setup();
      await ingest(connection.id, post, batch("m-1", live()));
      const segment = await segmentOf(connection.id);
      await until(async () => turns.get(segment.id)?.length);
      expect(await takes(segment.id)).toBe(1);
    }, 60_000);

    it("a shutdown stops the wait, the turn left PENDING for the hand-off, and a live pod goes on with it", async () => {
      const chat = await setup();
      await ingest(chat.connection.id, chat.post, photo("p-3"));
      const segment = await segmentOf(chat.connection.id);
      await until(async () => (await takes(segment.id)) > 1);
      let id: string;
      try {
        stopChannelEventRetries();
        await new Promise((r) => setTimeout(r, 3_000));
        const left = await takes(segment.id);
        // Still waiting, it would have looked again by now.
        await new Promise((r) => setTimeout(r, 5_000));
        expect(await takes(segment.id)).toBe(left);
        const [run] = await turnRuns(segment.id);
        expect(run?.status).toBe("PENDING");
        id = run!.workflowID;
      } finally {
        stopChannelEventRetries(false);
      }
      await photoArrives(chat, "p-3");
      await DBOS.resumeWorkflow(id);
      await until(async () => turns.get(segment.id)?.length);
      expect(turns.get(segment.id)).toEqual([
        turnMessageId(segment.segment_key, "p-3"),
      ]);
    }, 60_000);

    it("holds a plain run until it comes, and the run's text says where it is", async () => {
      const chat = await setup({ conversation: false });
      await ingest(chat.connection.id, chat.post, photo("p-4"));
      const run = await runOn(chat, "p-4", FILE_WAIT_MS);
      await new Promise((r) => setTimeout(r, 3_000));
      expect(await run.status()).toBe("PENDING");
      await photoArrives(chat, "p-4");
      expect(await run.text()).toContain(
        `"path": "/app/org/home/${photoPath("p-4")}"`,
      );
    }, 60_000);

    it("a plain run goes on at its limit, and its text says which file didn't come", async () => {
      const chat = await setup({ conversation: false });
      await ingest(chat.connection.id, chat.post, photo("p-5"));
      const run = await runOn(chat, "p-5", 1_000);
      expect(await run.text()).toContain(
        "The file of message p-5 did not arrive.",
      );
    }, 60_000);

    it("tells nothing to a plain run whose creator may not read messages, or of a conversation not its own", async () => {
      const chat = await setup({ conversation: false });
      await ingest(chat.connection.id, chat.post, photo("p-6"));
      await photoArrives(chat, "p-6");
      expect(await (await runOn(chat, "p-6")).text()).toContain("p-6");
      mayRead = false;
      try {
        expect(await (await runOn(chat, "p-6")).text()).toBe("");
      } finally {
        mayRead = true;
      }
      const other = { ...chat, connection: { ...chat.connection, id: "none" } };
      expect(await (await runOn(other, "p-6")).text()).toBe("");
    }, 60_000);
  });

  it("a recent DM from a phone with no account provisions it before the offer, once, if the policy lets it through; a provision that fails is tried again, or given up, and the batch is offered", async () => {
    const { connection, post } = await setup();
    const other = await setup();
    process.env[DM_SOURCE_CONNECTION_ENV] = connection.id;
    const phone = "15550000001";
    const provisioned: ProvisionChannelAccountInput[] = [];
    /** What each next call throws, in order; past it, it provisions. */
    const failures: Error[] = [];
    setChannelEventRuntime({
      db: database.db,
      provisionAccount: async (input) => {
        provisioned.push(input);
        const failure = failures.shift();
        if (failure) throw failure;
        return provisionChannelAccount(
          { db: database.db, authApi: authOrganizationApi },
          input,
        );
      },
    });
    const body = (...events: unknown[]) => JSON.stringify({ events });
    const ana = {
      type: "person.upsert",
      person: { id: "person-ana", name: "Ana Souza" },
    };
    const message = (id: string, extra: Record<string, unknown> = {}) => ({
      type: "message.upsert",
      message: {
        id,
        conversation_id: `${phone}@s.whatsapp.net`,
        ts: new Date().toISOString(),
        text: `message ${id}`,
        author_id: "person-ana",
        addressed: true,
        ...extra,
      },
    });
    try {
      // No Dex here: given up at once, and the batch is offered all the same.
      await ingest(
        connection.id,
        post,
        body(
          ana,
          message("m-1"),
          message("g-1", { conversation_id: "group-1", author_id: "u-1" }),
        ),
      );
      expect(provisioned).toHaveLength(1);
      expect((await outcomeOf(connection.id)).placed).toContain("g-1");

      // A failure that passes is tried again, before the offer.
      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES ('user_dex', 'dex@deco.bot', true, 'Dex', ${now}, ${now})
      `.execute(database.db);
      failures.push(new Error("connection reset"));
      await ingest(connection.id, post, body(ana, message("m-2")));
      expect(provisioned.slice(1)).toEqual([
        { channel: "whatsapp", accountId: phone, accountName: "Ana Souza" },
        { channel: "whatsapp", accountId: phone, accountName: "Ana Souza" },
      ]);
      // The org made in the step has its built-in agents.
      const { organization_id: org } = await database.db
        .selectFrom("channel_accounts")
        .select("organization_id")
        .where("account_id", "=", phone)
        .executeTakeFirstOrThrow();
      const agents = await database.db
        .selectFrom("connections")
        .select("id")
        .where("organization_id", "=", org)
        .execute();
      expect(agents.map((a) => a.id)).toEqual(
        expect.arrayContaining(STUDIO_PACK_AGENTS.map((a) => a.getId(org))),
      );

      // Mapped now: its next message provisions nothing, and neither does
      // the number's own message, a group's, a chat with no phone, an old
      // DM (a backfill's), or a DM on another connection.
      await ingest(connection.id, post, body(message("m-3")));
      await ingest(
        connection.id,
        post,
        body(
          message("m-4", {
            conversation_id: "15550000002@s.whatsapp.net",
            addressed: false,
          }),
          message("m-5", { conversation_id: "group-1" }),
          message("m-6", { conversation_id: "123456789012345@lid" }),
          message("m-7", {
            conversation_id: "15550000003@s.whatsapp.net",
            ts: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
          }),
        ),
      );
      await ingest(
        other.connection.id,
        other.post,
        body(message("m-8", { conversation_id: "15550000004@s.whatsapp.net" })),
      );
      expect(provisioned).toHaveLength(3);

      // Under a policy, only the phone it lets through is provisioned.
      await channels.setConnectionPolicy(ORG, connection.id, {
        allow: { phones: ["15550000006"] },
      });
      await ingest(
        connection.id,
        post,
        body(
          message("m-9", { conversation_id: "15550000005@s.whatsapp.net" }),
          message("m-10", { conversation_id: "15550000006@s.whatsapp.net" }),
        ),
      );
      expect(provisioned.slice(3).map((p) => p.accountId)).toEqual([
        "15550000006",
      ]);
    } finally {
      setChannelEventRuntime({ db: database.db });
      delete process.env[DM_SOURCE_CONNECTION_ENV];
    }
  }, 60_000);
});
