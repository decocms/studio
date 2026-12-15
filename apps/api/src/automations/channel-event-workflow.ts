/**
 * `channelEvent`: one delivery of channel events, durable from the moment
 * the route answers. The route checks who sent it and the body, enqueues
 * this workflow on the worker pods' `channel-events` queue with the body as
 * it came, and answers. Every step is idempotent, so a resend is simply
 * another run:
 *
 *   1. `store`: the events into the connection (`storeChannelEvents`); it
 *      returns the messages never offered (`offered_at`) and hand-overs.
 *      Tried again while it fails in a way that passes (`store`).
 *   2. `offer`: those to the `channel_message` triggers, each claim and
 *      placement in one transaction, then each segment's pump started, as
 *      the in-place ingestion does (`offerIngestedMessages`); marked
 *      offered once every trigger decided them. Failures are offered again
 *      after a durable sleep; a claimed message isn't placed twice.
 *   3. `tidy`: people's pictures and the folders of deleted messages, also
 *      after an offer that never settles.
 *
 * A batch that hands a founder's DM over sets `handed` (`HandedAnswer`)
 * right after each offer, for the route to answer the worker with.
 */

import { DBOS, Error as DBOSError } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { CHANNEL_EVENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import {
  type BatchFiles,
  ChannelEventsBodySchema,
  handsOver,
  storeChannelEvents,
  tidyChannelFiles,
} from "@/tools/channels/ingest-events";
import type { InsertedMessage } from "@/storage/channels";
import {
  channelMessageDispatch,
  offerIngestedMessages,
} from "./channel-message";

export interface ChannelEventInput {
  connectionId: string;
  /** The request body, as it came. */
  body: string;
  /** When the request came (ms): each trigger judges `max_age_s` against
   *  it, however late the batch is stored or offered. */
  receivedAt: number;
}

/** The event the route waits on for a hand-over's answer. */
const HANDED_EVENT = "handed";

export type HandedAnswer =
  /** Taken by this many of Dex's DM automations; null when not settled
   *  (the source sends it again). */
  | { handed: number | null }
  | { refused: "blocked" | "gone" }
  | {
      refused: "invalid";
      issues: { path: (string | number)[]; message: string }[];
    };

export interface ChannelEventRuntime {
  db: Kysely<Database>;
}

let runtime: ChannelEventRuntime | null = null;

/** Wire deps for the workflow body (app boot, before `DBOS.launch()`). */
export function setChannelEventRuntime(rt: ChannelEventRuntime): void {
  runtime = rt;
}

function requireRuntime(): ChannelEventRuntime {
  if (!runtime) throw new Error("The channelEvent workflow is not wired");
  return runtime;
}

type Stored =
  | {
      ok: true;
      organizationId: string;
      source: string;
      messages: InsertedMessage[];
      files: BatchFiles;
      handsOver: boolean;
    }
  | Exclude<HandedAnswer, { handed: number | null }>;

async function storeStep(
  connectionId: string,
  raw: unknown[],
): Promise<Stored> {
  const { db } = requireRuntime();
  const channels = new ChannelsStorage(db);
  const connection = await channels.connectionById(connectionId);
  if (!connection) return { refused: "gone" };
  const { events } = ChannelEventsBodySchema.parse({ events: raw });
  const batch = await storeChannelEvents(
    { db, channels, orgFs: channelOrgFs(db, connection.organizationId) },
    connection,
    events,
  );
  if (!batch.ok) {
    return batch.blocked
      ? { refused: "blocked" }
      : { refused: "invalid", issues: batch.issues };
  }
  return {
    ok: true,
    organizationId: connection.organizationId,
    source: connection.source,
    messages: batch.stored.inserted,
    files: batch.files,
    handsOver: batch.handsOver,
  };
}

type Offered = { handed: number | null; failed: boolean };

async function offerStep(
  stored: Extract<Stored, { ok: true }>,
  receivedAt: number,
): Promise<Offered> {
  const deps = channelMessageDispatch();
  if (!deps) return { handed: 0, failed: false };
  return offerIngestedMessages(
    deps,
    stored.organizationId,
    stored.source,
    stored.messages,
    receivedAt,
  );
}

async function tidyStep(connectionId: string, files: BatchFiles) {
  const { db } = requireRuntime();
  const channels = new ChannelsStorage(db);
  const connection = await channels.connectionById(connectionId);
  if (!connection) return;
  await tidyChannelFiles(
    { channels, orgFs: channelOrgFs(db, connection.organizationId) },
    connectionId,
    files,
  );
}

async function channelEventWorkflowFn(input: ChannelEventInput): Promise<void> {
  // The route checked the body before it enqueued it.
  const { events } = JSON.parse(input.body) as { events: unknown[] };
  let stored: Stored;
  try {
    stored = await store(input.connectionId, events);
  } catch (err) {
    // It can never be stored, so Studio never answers it: the worker does.
    // Not after a failure that passes: a 503 and the worker's resend.
    if (handsOver(input.connectionId, events) && !passes(err)) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: 0 });
    }
    throw err;
  }
  if (!("ok" in stored)) {
    console.warn(
      `[channels] connection ${input.connectionId}: a batch was refused (${stored.refused}); workflow ${DBOS.workflowID}`,
      "issues" in stored ? stored.issues : "",
    );
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, stored);
    return;
  }

  try {
    if (stored.messages.length > 0) await offer(stored, input.receivedAt);
    // Nothing of it left to offer: none of it is taken now.
    else if (stored.handsOver) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: 0 });
    }
  } catch (err) {
    // Left for a live pod (`leaveIfStopping`) or cancelled: nothing more here.
    if (err instanceof DBOSError.DBOSWorkflowCancelledError) throw err;
    await tidy(input.connectionId, stored.files);
    throw err;
  }
  await tidy(input.connectionId, stored.files);
}

async function tidy(connectionId: string, files: BatchFiles) {
  try {
    await DBOS.runStep(() => tidyStep(connectionId, files), {
      name: "tidy",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 1,
      backoffRate: 2,
    });
  } catch (err) {
    // The messages are stored; the next batch tidies again.
    console.error(
      `[channels] connection ${connectionId}: files not tidied`,
      err,
    );
  }
}

/**
 * Store the batch, again while it fails in a way that passes (`passes`),
 * for up to `RETRY_FOR_MS` of waits. Ends the run in an error, logged with
 * the run's id (whose input is the body), on any other failure (a bug, or
 * rows Postgres refuses) or once that time is spent.
 */
async function store(connectionId: string, events: unknown[]): Promise<Stored> {
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await DBOS.runStep(() => storeStep(connectionId, events), {
        name: "store",
      });
    } catch (err) {
      const wait = backoff(attempt - 1);
      if (!passes(err) || waited + wait > RETRY_FOR_MS) {
        console.error(
          `[channels] connection ${connectionId}: a batch was not stored and is dropped (${passes(err) ? `still failing after ${attempt} tries` : "a failure no retry passes"}); its body is the input of workflow ${DBOS.workflowID}`,
          err,
        );
        throw err;
      }
      console.warn(
        `[channels] connection ${connectionId}: storing a batch failed (try ${attempt}); trying again`,
        err,
      );
      await pause(wait);
      waited += wait;
    }
  }
}

/** The wait before a store's or an offer's next try: 1s, doubling, at most
 *  10s, so a run notices a shutdown soon (`leaveIfStopping`). */
const backoff = (attempt: number) =>
  exponentialBackoffWithJitter(10_000, 1_000, attempt, 2, 0);
/**
 * How long a store or an offer keeps trying: 2h15m of waits, longer than
 * the worker's own retries before (8 tries over about 2h07m). The batch is
 * durable as the run's input from the moment the worker got its 200, and
 * the hub forwarder copies messages but not files, pictures or deletes, so
 * this is their only retry. A trigger judges `max_age_s` against when the
 * request came (`receivedAt`), so a message stored late is still news
 * where it would have been.
 */
const RETRY_FOR_MS = 135 * 60_000;

let stopping = false;

/**
 * The process is shutting down (`markShuttingDown`). `DBOS.shutdown()` waits
 * for every running workflow (dbos-sdk 4.21.6: `DBOSExecutor.destroy` →
 * `awaitRunningWorkflows`) and a `DBOS.sleep` doesn't wake for it, so a run
 * retrying would hold shutdown for up to an hour. Instead, at its next wait,
 * it leaves (`leaveIfStopping`).
 */
export function stopChannelEventRetries(stop = true): void {
  stopping = stop;
}

/**
 * Leave the run as it is, PENDING on this executor: DBOS records nothing
 * for a run that throws its own `DBOSWorkflowCancelledError`. The shutdown's
 * hand-off re-enqueues it for a live pod, which replays it from its last
 * step (`handOffInFlightWorkflows`, index.ts).
 */
function leaveIfStopping(): void {
  if (stopping)
    throw new DBOSError.DBOSWorkflowCancelledError(DBOS.workflowID ?? "");
}

async function pause(ms: number): Promise<void> {
  leaveIfStopping();
  await DBOS.sleep(ms);
  leaveIfStopping();
}

/** SQLSTATEs a retry can pass: a lost connection (class 08), a rolled-back
 *  transaction (40: deadlock, serialization), the server short of resources
 *  (53) or restarting (57P01-57P03), a statement or lock timeout (57014,
 *  55P03), and a unique violation a concurrent store of the same rows
 *  raises (23505). */
const PASSING_SQLSTATE = /^(08|40|53|57P0[123]$|57014$|55P03$|23505$)/;
/** Node's codes for a connection that failed or went away. */
const PASSING_NET = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);
/** pg's own, without a code: the pool's wait for a client, a dropped one. */
const PASSING_MESSAGE =
  /timeout exceeded when trying to connect|Connection terminated|terminating connection/i;

/**
 * Whether a store's failure is one a retry passes: only those known to be
 * transient. Anything else (a bug such as a TypeError, rows Postgres
 * refuses, a body that doesn't parse) fails the run at once.
 */
export function passes(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = "code" in err ? err.code : undefined;
  if (typeof code === "string") {
    return PASSING_NET.has(code) || PASSING_SQLSTATE.test(code);
  }
  return PASSING_MESSAGE.test(err.message);
}

/** Offer the stored messages and start their segments' pumps, again while
 *  some of it fails, for up to `RETRY_FOR_MS` of waits. A hand-over's
 *  answer is set after each offer: null while one is not settled (a
 *  failure on it, in this round, leaves it so), never "none took it" beside
 *  a take a later round makes. Throws when it doesn't settle, so the run
 *  ends in an error, its messages left unoffered for the next batch or
 *  resend that carries them. */
async function offer(
  stored: Extract<Stored, { ok: true }>,
  receivedAt: number,
): Promise<void> {
  let waited = 0;
  for (let round = 1; ; round++) {
    let offered: Offered;
    try {
      offered = await DBOS.runStep(() => offerStep(stored, receivedAt), {
        name: "offer",
      });
    } catch (err) {
      console.error("[automations] channel_message offer failed", err);
      offered = { handed: null, failed: true };
    }
    if (stored.handsOver) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, {
        handed: offered.handed,
      });
    }
    if (!offered.failed) return;
    const wait = backoff(round - 1);
    if (waited + wait > RETRY_FOR_MS) {
      throw new Error(
        `The offer of ${stored.messages.length} channel messages is unsettled after ${round} rounds`,
      );
    }
    await pause(wait);
    waited += wait;
  }
}

let registered: typeof channelEventWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelEventWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelEventWorkflowFn, {
    name: "channelEventWorkflow",
  });
}

/**
 * Enqueue the workflow for one request, on the queue the worker pods run
 * (`RUN_QUEUES`, index.ts), under a fresh id; returns the id once DBOS has
 * recorded it. A resend is another run: every step is idempotent (the store's
 * upserts, an offer of only the messages never offered, a hand-over's claim
 * answering again as it did), so it applies what the first one didn't and
 * answers a hand-over as the first one would.
 */
export async function startChannelEvent(
  input: ChannelEventInput,
): Promise<string> {
  if (!registered)
    throw new Error("The channelEvent workflow is not registered");
  const handle = await DBOS.startWorkflow(registered, {
    queueName: CHANNEL_EVENTS_QUEUE,
    // One connection's runs, waiting out its failures, hold only its slots.
    enqueueOptions: { queuePartitionKey: input.connectionId },
  })(input);
  return handle.workflowID;
}

/** A hand-over's answer, or null when none came within `timeoutMs`. */
export async function handedAnswer(
  workflowID: string,
  timeoutMs: number,
): Promise<HandedAnswer | null> {
  return DBOS.getEvent<HandedAnswer>(
    workflowID,
    HANDED_EVENT,
    timeoutMs / 1000,
  );
}

export type ChannelEventStarter = typeof startChannelEvent;

let starter: ChannelEventStarter | null = null;

/** Set once DBOS is up (`initDbos`). Unset (scripts and tests that never
 *  launch DBOS), the route ingests in the request. */
export function setChannelEventStarter(start: ChannelEventStarter | null) {
  starter = start;
}

export function channelEventStarter(): ChannelEventStarter | null {
  return starter;
}
