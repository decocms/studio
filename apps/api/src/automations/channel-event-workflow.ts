/**
 * `channelEvent`: one delivery of channel events, durable from the moment
 * the route answers. The route checks who sent it (a worker's `chit_` token
 * today; a provider's signature later) and starts this workflow with the
 * body as it came. Every step is idempotent, so a resend is simply another
 * run. Everything else runs here, in steps DBOS retries and recovers:
 *
 *   1. `normalize`: the body into the generic events, by `source` (`ingest`,
 *      a worker's batch, is generic already; a provider's native payload is
 *      translated here, so a translation that fails loses nothing).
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

/** Where the body came from, which says how to read it. */
export type ChannelEventSource = "ingest";

export interface ChannelEventInput {
  source: ChannelEventSource;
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
const OFFER_ROUNDS = 5;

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

/** The body into the generic events, by source. */
function normalizeChannelEvent(input: ChannelEventInput): Normalized {
  switch (input.source) {
    case "ingest": {
      let body: unknown;
      try {
        body = JSON.parse(input.body);
      } catch {
        return {
          refused: "invalid",
          issues: [{ path: [], message: "Not JSON" }],
        };
      }
      const parsed = ChannelEventsBodySchema.safeParse(body);
      if (!parsed.success) {
        return {
          refused: "invalid",
          issues: parsed.error.issues.map((i) => ({
            path: i.path.filter(
              (p): p is string | number => typeof p !== "symbol",
            ),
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
  }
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

const RETRIED = {
  retriesAllowed: true,
  maxAttempts: 8,
  intervalSeconds: 2,
  backoffRate: 2,
} as const;

async function channelEventWorkflowFn(input: ChannelEventInput): Promise<void> {
  const normalized = await DBOS.runStep(
    async () => normalizeChannelEvent(input),
    { name: "normalize" },
  );
  if (!("ok" in normalized)) {
    console.warn(
      `[channels] connection ${input.connectionId}: a ${input.source} delivery was refused: ${normalized.issues[0]?.message ?? ""}`,
    );
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, normalized);
    return;
  }
  let stored: Stored;
  try {
    stored = await store(input.connectionId, normalized.events);
  } catch (err) {
    // Not stored, so Studio won't answer it: the worker does.
    if (normalized.handsOver) {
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
      ...RETRIED,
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
 * down, a deadlock, a timeout): it was answered 200, so the worker won't
 * send it again. Backs off from 2s, doubling, to at most a minute between
 * tries, for up to `STORE_GIVE_UP_MS` of waits in all. Ends the run in an
 * error, logged with the run's id (whose input is the body), on a failure
 * no retry passes (`neverStores`) or once that time is spent.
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
      if (neverStores(err) || waited + wait > STORE_GIVE_UP_MS) {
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
      await DBOS.sleep(wait);
      waited += wait;
    }
  }
}

/**
 * The wait before a store's or an offer's next try: 2s, doubling, at most
 * 30s, so a run sleeping when its process shuts down wakes inside the grace
 * period and stops (`pauseChannelEvents`).
 */
const backoff = (attempt: number) =>
  exponentialBackoffWithJitter(30_000, 2_000, attempt, 2, 0);
/**
 * How long a store keeps trying: an hour of waits. A trigger judges
 * `max_age_s` against when the request came (`receivedAt`), so a message
 * stored late is still news where it would have been; its default is 5
 * minutes, so after a longer outage most triggers take it as old anyway.
 * What the rest of the wait saves is the conversation's data, which the hub
 * forwarder also copies every tick. Only a trigger with a `max_age_s` over
 * an hour loses a turn to a longer outage.
 */
const STORE_GIVE_UP_MS = 60 * 60_000;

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
        ...RETRIED,
        maxAttempts: 3,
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
    await DBOS.sleep(backoff(round));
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

/**
 * On the way out, before `DBOS.shutdown()`, which waits for every running
 * workflow: cancel this process's running runs, so each stops at its next
 * step, or when its sleep ends (`backoff`: at most 30s), inside the grace
 * period. Returns them, for a live process to resume from their last step
 * (`resumeWorkflows`).
 */
export async function pauseChannelEvents(
  executorId: string,
): Promise<string[]> {
  const running = await DBOS.listWorkflows({
    workflowName: "channelEventWorkflow",
    status: "PENDING",
    executorId,
    loadInput: false,
    loadOutput: false,
  });
  const ids = running.map((w) => w.workflowID);
  for (const id of ids) await DBOS.cancelWorkflow(id);
  return ids;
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
