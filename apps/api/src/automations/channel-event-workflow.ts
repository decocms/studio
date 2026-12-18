/**
 * `channelEvent`: one delivery of channel events, durable from the moment
 * the route answers. The route checks who sent it and the body, enqueues
 * this workflow on the worker pods' `channel-events` queue with the body as
 * it came, and answers. Every step is idempotent, so a resend is simply
 * another run:
 *
 *   0. `parse`, for a native source's delivery only (the native webhook
 *      route, `channels-native-webhook.ts`, which checked its signature):
 *      its provider maps the body to events (`handleWebhook`), which may
 *      ask the source (deco.chat's allowlist and room title) and post there
 *      (its welcome and refusal notice, idempotent by `client_id`). Such a
 *      run's id is the delivery's (`startNativeChannelEvent`), so a
 *      redelivery finds it instead of starting another.
 *   1. `store`: the events into the connection (`storeChannelEvents`); it
 *      returns the messages never offered (`offered_at`) and hand-overs.
 *      Tried again while it fails in a way that passes (`store`).
 *   2. `offer`: those to the `channel_message` triggers, each claim and
 *      placement in one transaction (`offerIngestedMessages`); marked
 *      offered once every trigger decided them. The step records the turns
 *      it placed (`placingTurns`), and the run debounces each segment's turn
 *      in a workflow of its own (`debounceSegmentTurn`). Failures are
 *      offered again after a durable sleep; a claimed message isn't placed
 *      twice.
 *   3. `tidy`: people's pictures and the folders of deleted messages, also
 *      after an offer that never settles.
 *
 * A batch that hands a founder's DM over sets `handed` (`HandedAnswer`)
 * right after each offer, for the route to answer the worker with.
 */

import { DBOS, Error as DBOSError } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { DBOS_WORKFLOW_VERSION } from "@/dbos/workflow-version";
import { CHANNEL_EVENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { createHash } from "node:crypto";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import type { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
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
  type SegmentDebounce,
} from "./channel-message";
import { debounceSegmentTurn } from "./channel-segment-turn";
import { placingTurns } from "./channel-step-turns";

export interface ChannelEventInput {
  connectionId: string;
  /** The request body, as it came: a worker's batch (`{ events }`), or a
   *  native source's delivery (`native`). */
  body: string;
  /** When the request came (ms): each trigger judges `max_age_s` against
   *  it, however late the batch is stored or offered. */
  receivedAt: number;
  /** A native source's verified delivery, which `parse` maps to events. */
  native?: { source: string };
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
  /** The connections' credentials, for a native delivery's `parse`. */
  credentials?: Pick<ChannelCredentialStorage, "get" | "set" | "delete">;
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

/**
 * A native delivery's events, as `handleWebhook` maps it, in their JSON
 * form (what the store's schema parses); null when there is nothing to
 * store: a connection gone, archived or of another source, events that
 * aren't a batch the store takes (logged), or none at all.
 *
 * `handleWebhook` gets the connection's org (`target`) and two storage
 * ports, never a request context: no caller, no access control, no tools.
 */
export async function nativeDeliveryEvents(
  deps: {
    db: Kysely<Database>;
    credentials: Pick<ChannelCredentialStorage, "get" | "set" | "delete">;
  },
  connectionId: string,
  source: string,
  body: string,
): Promise<unknown[] | null> {
  const connection = await new ChannelWebhookStorage(deps.db).connection(
    connectionId,
  );
  // Imported here: the providers import much of the app, Jira's this
  // workflow's own neighbours.
  const { nativeProviderOf } = await import("@/tools/channels/native");
  const provider = nativeProviderOf(source);
  if (
    !connection ||
    connection.source !== source ||
    isOrgArchived(connection.organization) ||
    !provider?.handleWebhook
  ) {
    return null;
  }
  const target = {
    organizationId: connection.organizationId,
    connectionId: connection.id,
  };
  const credential = await deps.credentials.get(
    target.organizationId,
    target.connectionId,
  );
  const events = await provider.handleWebhook(JSON.parse(body), {
    ctx: {
      storage: {
        channels: new ChannelsStorage(deps.db),
        channelCredentials: deps.credentials,
      },
    },
    target,
    credential,
  });
  if (events.length === 0) return null;
  const json = (JSON.parse(JSON.stringify({ events })) as { events: unknown[] })
    .events;
  const checked = ChannelEventsBodySchema.safeParse({ events: json });
  if (!checked.success) {
    console.error(
      JSON.stringify({
        event: "channels_native_webhook_refused",
        source,
        connection_id: connectionId,
        issues: checked.error.issues.map(({ path, message }) => ({
          path,
          message,
        })),
      }),
    );
    return null;
  }
  return json;
}

/**
 * `parse`: a native delivery's events, tried again on a failure (a
 * database error; a call to the source never fails it, each is bounded and
 * logged), 3 times over about 6s. Whatever the provider posts carries an
 * id derived from the delivery, so a retry posts nothing twice.
 */
async function parse(
  input: ChannelEventInput & { native: { source: string } },
): Promise<unknown[] | null> {
  const { db, credentials } = requireRuntime();
  if (!credentials) throw new Error("The channelEvent workflow is not wired");
  return DBOS.runStep(
    () =>
      nativeDeliveryEvents(
        { db, credentials },
        input.connectionId,
        input.native.source,
        input.body,
      ),
    {
      name: "parse",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 2,
      backoffRate: 2,
    },
  );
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
  let events: unknown[];
  if (input.native) {
    const parsed = await parse({ ...input, native: input.native });
    if (!parsed) return;
    events = parsed;
  } else {
    // The route checked the body before it enqueued it.
    ({ events } = JSON.parse(input.body) as { events: unknown[] });
  }
  let stored: Stored;
  try {
    stored = await store(input.connectionId, events);
  } catch (err) {
    // It can never be stored, so Studio never answers it: the worker does.
    // Not after a failure that passes: a 503 and the worker's resend.
    if (handsOver(input.connectionId, events) && neverStores(err)) {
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

  if (stored.messages.length > 0) await offer(stored, input.receivedAt);
  // Nothing of it left to offer: none of it is taken now.
  else if (stored.handsOver) {
    await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: 0 });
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
 * Store the batch, again while it fails, for up to `RETRY_FOR_MS` of
 * waits. Ends the run in an error, logged with the run's id (whose input
 * is the body), on a failure no retry passes (`neverStores`) or once that
 * time is spent.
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
      if (neverStores(err) || waited + wait > RETRY_FOR_MS) {
        console.error(
          `[channels] connection ${connectionId}: a batch was not stored and is dropped (${neverStores(err) ? "a failure no retry passes" : `still failing after ${attempt} tries`}); its body is the input of workflow ${DBOS.workflowID}`,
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
 * How long a store keeps trying: 2h15m of waits, longer than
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

/**
 * A failure no retry of the same batch passes: a bug (`TypeError`,
 * `ReferenceError`, `SyntaxError`), events that don't parse (`ZodError`),
 * or rows Postgres refuses: a data exception (SQLSTATE class 22), a
 * constraint (23, but a unique violation, which a concurrent store of the
 * same rows can raise), or a wrong query (42). Anything else is tried
 * again, as the worker tried everything again before: a lost connection
 * may surface only as the rollback's own error, with no code.
 */
export function neverStores(err: unknown): boolean {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof SyntaxError
  ) {
    return true;
  }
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

/** Rounds of an offer while some of it fails (1s + 2s of waits). An offer
 *  failure may be a trigger that always throws on a message, so it isn't
 *  waited out like a store's. */
const OFFER_ROUNDS = 3;

/** Offer the stored messages and debounce their segments' turns, again
 *  while some of it fails, for `OFFER_ROUNDS`. A hand-over's answer is set
 *  after each offer, before any debounce: null while one is not settled (a
 *  failure on it, in this round, leaves it so), never "none took it" beside
 *  a take a later round makes. Every round's turns are debounced: one
 *  placed in a later round joins (or reopens) its segment's debouncer. One
 *  whose debounce fails stays placed, for the sweep
 *  (`channelSegmentSweepWorkflow`). One still unsettled after the last round is logged and left
 *  unoffered, for the next batch, resend or hub copy that carries it; a
 *  hand-over's answer stays null, so the worker gets a 503 and resends. */
async function offer(
  stored: Extract<Stored, { ok: true }>,
  receivedAt: number,
): Promise<void> {
  for (let round = 1; ; round++) {
    let offered: Offered;
    let turns: SegmentDebounce[];
    try {
      ({ result: offered, turns } = await DBOS.runStep(
        placingTurns(() => offerStep(stored, receivedAt)),
        { name: "offer" },
      ));
    } catch (err) {
      console.error("[automations] channel_message offer failed", err);
      offered = { handed: null, failed: true };
      turns = [];
    }
    if (stored.handsOver) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, {
        handed: offered.handed,
      });
    }
    for (const turn of turns) {
      try {
        await debounceSegmentTurn(turn);
      } catch (err) {
        console.error(
          `[automations] channel segment ${turn.segmentId} turn not debounced; the sweep debounces it`,
          err,
        );
      }
    }
    if (!offered.failed) return;
    if (round >= OFFER_ROUNDS) {
      console.error(
        `[automations] channel_message: the offer of ${stored.messages.length} channel messages is unsettled after ${round} rounds; what it left undecided stays unoffered (workflow ${DBOS.workflowID})`,
      );
      return;
    }
    await pause(backoff(round - 1));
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
  workflowID?: string,
): Promise<string> {
  if (!registered)
    throw new Error("The channelEvent workflow is not registered");
  const handle = await DBOS.startWorkflow(registered, {
    ...(workflowID ? { workflowID } : {}),
    queueName: CHANNEL_EVENTS_QUEUE,
    // One connection's runs, waiting out its failures, hold only its slots.
    enqueueOptions: { queuePartitionKey: input.connectionId },
  })(input);
  return handle.workflowID;
}

/** How many times a native delivery whose runs failed is run again. */
const NATIVE_RERUNS = 5;

/** The id of a native delivery's run: the connection's and the delivery's. */
export function nativeRunId(connectionId: string, deliveryKey: string): string {
  const id = `native:${connectionId}:${deliveryKey}`;
  return id.length <= 200
    ? id
    : `native:${createHash("sha256").update(id).digest("hex")}`;
}

/**
 * Start a native delivery's run under an id derived from the delivery
 * (`nativeRunId`), with `start` (`startChannelEvent`). DBOS starts nothing
 * for an id it already has (dbos-sdk 4.21.6, `initWorkflowStatus`: the
 * existing row is left as it is and its handle returned, whatever its
 * status), so a redelivery, or two at once, joins the delivery's run.
 *
 * A run that ended in an error would then hold the id for good, and the
 * source's resend would never be taken in: the resend gets the next id
 * (`…:rerun-1`, up to `NATIVE_RERUNS`), so each failed run lets one more
 * run start, and concurrent resends still share it. A cancelled run (the
 * sweep restarted it under another id, or someone stopped it) counts as
 * taken. `duplicate` when the delivery's run was there already.
 */
export async function startNativeChannelEvent(
  input: ChannelEventInput & { native: { source: string } },
  deliveryKey: string,
  start: ChannelEventStarter,
): Promise<{ workflowID: string; duplicate: boolean }> {
  const base = nativeRunId(input.connectionId, deliveryKey);
  for (let rerun = 0; rerun <= NATIVE_RERUNS; rerun++) {
    const workflowID = rerun === 0 ? base : `${base}:rerun-${rerun}`;
    const status = (await DBOS.getWorkflowStatus(workflowID))?.status;
    if (status === "ERROR" || status === "MAX_RECOVERY_ATTEMPTS_EXCEEDED") {
      continue;
    }
    if (status) return { workflowID, duplicate: true };
    await start(input, workflowID);
    return { workflowID, duplicate: false };
  }
  console.error(
    `[channels] connection ${input.connectionId}: a delivery failed ${NATIVE_RERUNS + 1} runs and is not run again (${base})`,
  );
  return { workflowID: base, duplicate: true };
}

/** A run of an earlier version left this long is stranded: a pod of its
 *  version dequeues one in about a second, or runs it for at most the
 *  store's retries. */
const STRANDED_ENQUEUED_MS = 2 * 60_000;
const STRANDED_PENDING_MS = RETRY_FOR_MS + 15 * 60_000;
/** Runs started again per sweep; the rest, the next. */
const STRANDED_LIMIT = 100;

/**
 * Start again, under this version, the runs of an earlier version no pod
 * will run, then cancel them. A pod dequeues only its own version's runs,
 * so in a rollout that changes `DBOS_WORKFLOW_VERSION` a run enqueued by a
 * pod of the old version after the last old worker left (or handed off by
 * it at shutdown) would stay ENQUEUED: its batch was answered 200, and the
 * run's input is its only copy. Every step is idempotent, so a run started
 * again while the old one still runs stores and offers nothing twice; a
 * hand-over's route stopped waiting long ago (503, and the worker resent
 * it). Called from the sweep's workflow body (`channelSegmentSweepWorkflow`).
 */
export async function restartStrandedChannelEvents(): Promise<void> {
  if (!registered) return;
  const stranded = await DBOS.runStep(
    async () => {
      const now = Date.now();
      // Earlier versions only: a later one's runs are a later pod's.
      const earlier = Array.from(
        { length: Math.max(0, Number(DBOS_WORKFLOW_VERSION) - 1) },
        (_, i) => String(i + 1),
      );
      if (earlier.length === 0) return [];
      const runs = await DBOS.listWorkflows({
        workflowName: "channelEventWorkflow",
        queueName: CHANNEL_EVENTS_QUEUE,
        status: ["ENQUEUED", "PENDING"],
        applicationVersion: earlier,
        endTime: new Date(now - STRANDED_ENQUEUED_MS).toISOString(),
        loadInput: true,
        limit: STRANDED_LIMIT,
      });
      return runs
        .filter(
          (w) =>
            w.status === "ENQUEUED" || w.createdAt < now - STRANDED_PENDING_MS,
        )
        .map((w) => ({
          workflowID: w.workflowID,
          input: (w.input as [ChannelEventInput] | undefined)?.[0],
        }));
    },
    { name: "strandedChannelEvents" },
  );
  for (const { workflowID, input } of stranded) {
    if (!input) continue;
    await DBOS.startWorkflow(registered, {
      queueName: CHANNEL_EVENTS_QUEUE,
      enqueueOptions: { queuePartitionKey: input.connectionId },
    })(input);
    await DBOS.runStep(() => DBOS.cancelWorkflow(workflowID), {
      name: "cancelStrandedChannelEvent",
    });
  }
  if (stranded.length > 0) {
    console.warn(
      `[channels] started again ${stranded.length} channel event runs of an earlier version that no pod would run`,
    );
  }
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
