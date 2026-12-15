/**
 * `channelEvent`: one delivery of channel events, durable from the moment
 * the route answers. The route checks who sent it (a worker's `chit_` token
 * today; a provider's signature later) and starts this workflow with the
 * body as it came. Every step is idempotent, so a resend is simply another
 * run. Everything else runs here, in steps DBOS retries and recovers:
 *
 *   1. `normalize`: the body, a worker's batch, parsed into the generic
 *      events.
 *   2. `store`: the events into the connection (`storeChannelEvents`); it
 *      returns the messages never offered (`offered_at`) and hand-overs.
 *      Tried again while it fails in a way that passes (`store`).
 *   3. `offer`: those to the `channel_message` triggers, each claim and
 *      placement in one transaction, then each segment's pump started, as
 *      the in-place ingestion does (`offerIngestedMessages`); marked
 *      offered once every trigger decided them. Failures are offered again
 *      after a durable sleep; a claimed message isn't placed twice.
 *   4. `tidy`: people's pictures and the folders of deleted messages.
 *
 * A batch that hands a founder's DM over sets `handed` (`HandedAnswer`)
 * right after each offer, for the route to answer the worker with.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { Kysely } from "kysely";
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

/** Rounds of the offer while some of it fails. */
const OFFER_ROUNDS = 3;

/** A first-time message as a workflow step records it: its date as an ISO
 *  string, which every serializer keeps. */
type RecordedMessage = Omit<InsertedMessage, "ts"> & { ts: string };

const recordMessages = (messages: InsertedMessage[]) =>
  messages.map((m): RecordedMessage => ({ ...m, ts: m.ts.toISOString() }));

const readMessages = (messages: RecordedMessage[]) =>
  messages.map((m): InsertedMessage => ({ ...m, ts: new Date(m.ts) }));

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

type Normalized =
  | { ok: true; events: unknown[]; handsOver: boolean }
  | Extract<HandedAnswer, { refused: "invalid" }>;

/** The body into the generic events. */
function normalizeChannelEvent(input: ChannelEventInput): Normalized {
  let body: unknown;
  try {
    body = JSON.parse(input.body);
  } catch {
    return { refused: "invalid", issues: [{ path: [], message: "Not JSON" }] };
  }
  const parsed = ChannelEventsBodySchema.safeParse(body);
  if (!parsed.success) {
    return {
      refused: "invalid",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.filter((p): p is string | number => typeof p !== "symbol"),
        message: i.message,
      })),
    };
  }
  // As posted: `store` parses them again, into what it writes.
  const { events } = body as { events: unknown[] };
  return {
    ok: true,
    events,
    handsOver: handsOver(input.connectionId, events),
  };
}

type Stored =
  | {
      ok: true;
      organizationId: string;
      source: string;
      messages: RecordedMessage[];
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
    messages: recordMessages(batch.stored.inserted),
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
    readMessages(stored.messages),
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
  const normalized = await DBOS.runStep(
    async () => normalizeChannelEvent(input),
    { name: "normalize" },
  );
  if (!("ok" in normalized)) {
    console.warn(
      `[channels] connection ${input.connectionId}: a delivery was refused: ${normalized.issues[0]?.message ?? ""}`,
    );
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, normalized);
    return;
  }
  let stored: Stored;
  try {
    stored = await store(input.connectionId, normalized.events);
  } catch (err) {
    // It can never be stored, so Studio never answers it: the worker does.
    // Not after a failure that passes: a 503 and the worker's resend.
    if (normalized.handsOver && neverStores(err)) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: 0 });
    }
    throw err;
  }
  if (!("ok" in stored)) {
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, stored);
    return;
  }

  if (stored.messages.length > 0) await offer(stored, input.receivedAt);
  // Nothing of it left to offer: none of it is taken now.
  else if (stored.handsOver) {
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: 0 });
  }

  try {
    await DBOS.runStep(() => tidyStep(input.connectionId, stored.files), {
      name: "tidy",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 1,
      backoffRate: 2,
    });
  } catch (err) {
    // The messages are stored and offered; the next batch tidies again.
    console.error(
      `[channels] connection ${input.connectionId}: files not tidied`,
      err,
    );
  }
}

/**
 * Store the batch, again while it fails in a way that passes (the database
 * down, a deadlock, a timeout): `STORE_TRIES` tries, 1s + 2s + 4s of waits.
 * Ends the run in an error, logged with the run's id (whose input is the
 * body), on a failure no retry passes (`neverStores`) or after the last try.
 */
async function store(connectionId: string, events: unknown[]): Promise<Stored> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await DBOS.runStep(() => storeStep(connectionId, events), {
        name: "store",
      });
    } catch (err) {
      if (neverStores(err) || attempt >= STORE_TRIES) {
        console.error(
          `[channels] connection ${connectionId}: a batch was not stored and is dropped (${neverStores(err) ? "it can't be" : `still failing after ${attempt} tries`}); its body is the input of workflow ${DBOS.workflowID}`,
          err,
        );
        throw err;
      }
      console.warn(
        `[channels] connection ${connectionId}: storing a batch failed (try ${attempt}); trying again`,
        err,
      );
      await DBOS.sleep(backoff(attempt - 1));
    }
  }
}

/**
 * The wait before a store's or an offer's next try: 1s, doubling. A run's
 * waits add up to at most 13s (store 1+2+4, offer 1+2, tidy 1+2), so
 * `DBOS.shutdown()`, which waits for every running workflow, ends well
 * inside the shutdown grace period.
 */
const backoff = (attempt: number) =>
  exponentialBackoffWithJitter(4_000, 1_000, attempt, 2, 0);
/**
 * A store's tries. One that gives up leaves the messages to the hub
 * forwarder, which copies the same conversations every minute and offers
 * what was never offered (`forwardConnection` → `dispatchIngestedMessages`;
 * `offered_at` is null), each judged against `max_age_s` when it copies.
 * A hand-over isn't answered then: the worker gets a 503 and sends it
 * again.
 */
const STORE_TRIES = 4;

/**
 * A failure no retry of the same batch passes: the events don't parse
 * (`ZodError`), or Postgres refuses the rows themselves: a data exception
 * (SQLSTATE class 22) or a constraint (23, but a unique violation, which a
 * concurrent store of the same rows can raise), or the query is wrong (42).
 * Everything else (connections, deadlocks, timeouts, locks) passes.
 */
export function neverStores(err: unknown): boolean {
  if (!(err instanceof Object)) return false;
  if ("name" in err && err.name === "ZodError") return true;
  const code = "code" in err ? err.code : undefined;
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return false;
  return (
    code.startsWith("22") ||
    code.startsWith("42") ||
    (code.startsWith("23") && code !== "23505")
  );
}

/** Offer the stored messages and start their segments' pumps, again while
 *  some of it fails. A hand-over's answer is set after each offer: null
 *  while one is not settled (a failure on it, in this round, leaves it
 *  so), never "none took it" beside a take a later round makes. Throws
 *  when it doesn't settle, so the run ends in an error, its messages left
 *  unoffered for the next batch or resend that carries them. */
async function offer(
  stored: Extract<Stored, { ok: true }>,
  receivedAt: number,
): Promise<void> {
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
    if (round >= OFFER_ROUNDS) {
      throw new Error(
        `The offer of ${stored.messages.length} channel messages is unsettled after ${round} rounds`,
      );
    }
    await DBOS.sleep(backoff(round - 1));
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
 * Start the workflow for one request; returns its id once DBOS has recorded
 * it. A resend is another run: every step is idempotent (the store's
 * upserts, an offer of only the messages never offered, a hand-over's claim
 * answering again as it did), so it applies what the first one didn't and
 * answers a hand-over as the first one would.
 */
export async function startChannelEvent(
  input: ChannelEventInput,
): Promise<string> {
  if (!registered)
    throw new Error("The channelEvent workflow is not registered");
  const handle = await DBOS.startWorkflow(registered)(input);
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
