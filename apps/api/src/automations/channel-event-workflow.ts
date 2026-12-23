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
 *      ask the source (deco.chat's room title, Jira's issue) and post there
 *      (deco.chat's welcome on an install, idempotent by `client_id`). Such
 *      a run's id is the delivery's (`startNativeChannelEvent`), so a
 *      redelivery finds it instead of starting another. Before it, a Jira
 *      delivery's status change starts its `issue_transitioned` settle wait
 *      (`jiraTransition`), which fires at most one trigger once the issue
 *      rests, on the issue, one run at a time per issue (`jira/trigger.ts`).
 *   1. `store`: the events into the connection (`storeChannelEvents`); it
 *      returns the messages never offered (`offered_at`) and hand-overs.
 *      Tried again while it fails in a way that passes (`store`). A native
 *      delivery's events keep `restore` (`NativeChannelEventsSchema`).
 *   2. `policy`: the connections' policies (`gateChannelMessages`) keep
 *      the messages they refuse from the offer, and mark them offered; a
 *      provider may post here too (deco.chat's welcome and notice,
 *      idempotent by `client_id`). The step records the indexes it lets
 *      through. A refused hand-over is answered so that the source's agent
 *      stays silent too (`handOverAnswer`). Tried 3 times; a policy that
 *      can't be read leaves the batch unoffered, for the sweep, and a
 *      hand-over unsettled.
 *   3. `provision`, for a batch on the number's own connection
 *      (`CHANNELS_PROVISION_DM_CONNECTION_ID`) with a recent DM from a
 *      phone the policy lets through: one with no account gets its user and
 *      org (`provisionDmFounders`), so the offer finds Dex's DM automation
 *      there. Tried again for a while; then the batch is offered all the
 *      same.
 *   4. `offer`: those to the org's message triggers, each claim and
 *      placement in one transaction (`offerIngestedMessages`): a
 *      conversation trigger places each in its segment, any other enqueues
 *      one plain run per message; marked offered once every trigger
 *      decided them. The step records the turns
 *      it placed (`placingTurns`), and the run debounces each segment's turn
 *      in a workflow of its own (`debounceSegmentTurn`). Failures are
 *      offered again after a durable sleep; a claimed message isn't placed
 *      twice.
 *   5. `tidy`: people's pictures and the folders of deleted messages, also
 *      after an offer that never settles.
 *   6. `afterStore`, for a native delivery only: what its provider fetches
 *      once the events are stored (`afterWebhookStored`: Jira's attachment
 *      files and people's pictures).
 *
 * A batch that hands a founder's DM over sets `handed` (`HandedAnswer`)
 * right after each offer, for the route to answer the worker with.
 */

import { DBOS, Error as DBOSError } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { DBOS_WORKFLOW_VERSION } from "@/dbos/workflow-version";
import {
  CHANNEL_EVENTS_QUEUE,
  CHANNEL_EVENTS_SERIAL_QUEUE,
} from "@/dispatch-queue/queue-names";
import { createHash } from "node:crypto";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import type { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { isOrgBlocked } from "@/core/org-notice-gate";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";
import {
  dmFoundersOf,
  provisionDmFounders,
  provisionNeverPasses,
} from "@/tools/channel-accounts/dm-provision";
import type {
  ProvisionChannelAccountInput,
  ProvisionedChannelAccount,
} from "@/tools/channel-accounts/provision";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import { gateChannelMessages } from "@/tools/channels/policy-gate";
import { webhookScope } from "@/tools/channels/native/webhook";
import {
  type BatchFiles,
  ChannelEventsBodySchema,
  NativeChannelEventsSchema,
  handsOver,
  storeChannelEvents,
  tidyChannelFiles,
} from "@/tools/channels/ingest-events";
import type { InsertedMessage } from "@/storage/channels";
import {
  channelMessageDispatch,
  handOverAnswer,
  type HandOverAnswer,
  offerIngestedMessages,
  refusedHandOvers,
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
  /** A native source's verified delivery, which `parse` maps to events.
   *  `serial` names the item at the source it is about (`webhookSerial`):
   *  such runs go one at a time per item (`CHANNEL_EVENTS_SERIAL_QUEUE`). */
  native?: { source: string; serial?: string };
}

/** The queue and partition a run goes on: a native delivery about one item
 *  waits for the item's run before it, any other for a slot of its
 *  connection's. */
function queueOf(input: ChannelEventInput) {
  return input.native?.serial
    ? {
        queueName: CHANNEL_EVENTS_SERIAL_QUEUE,
        enqueueOptions: {
          queuePartitionKey: `${input.connectionId}:${input.native.serial}`,
        },
      }
    : {
        queueName: CHANNEL_EVENTS_QUEUE,
        // One connection's runs, waiting out its failures, hold only its slots.
        enqueueOptions: { queuePartitionKey: input.connectionId },
      };
}

/** The event the route waits on for a hand-over's answer. */
const HANDED_EVENT = "handed";

export type HandedAnswer =
  | HandOverAnswer
  | { refused: "blocked" | "gone" }
  | {
      refused: "invalid";
      issues: { path: (string | number)[]; message: string }[];
    };

export interface ChannelEventRuntime {
  db: Kysely<Database>;
  /** The connections' credentials, for a native delivery's `parse`. */
  credentials?: Pick<ChannelCredentialStorage, "get" | "set" | "delete">;
  /** Gives a phone with no account its user and org
   *  (`provisionChannelAccount`), for the `provision` step. Unset, nothing
   *  is provisioned. */
  provisionAccount?: (
    input: ProvisionChannelAccountInput,
  ) => Promise<ProvisionedChannelAccount>;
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
  | Exclude<HandedAnswer, HandOverAnswer>;

async function storeStep(
  connectionId: string,
  raw: unknown[],
  native: boolean,
): Promise<Stored> {
  const { db } = requireRuntime();
  const channels = new ChannelsStorage(db);
  const connection = await channels.connectionById(connectionId);
  if (!connection) return { refused: "gone" };
  const { events } = (
    native ? NativeChannelEventsSchema : ChannelEventsBodySchema
  ).parse({ events: raw });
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
  // Blocked since the request: nothing is posted nor read at the source.
  if (await isOrgBlocked(deps.db, target.organizationId)) return null;
  const credential = await deps.credentials.get(
    target.organizationId,
    target.connectionId,
  );
  // The request verified the delivery against one: without it now, the
  // allowlist it holds can't be applied. A provider whose webhook
  // credential is kept elsewhere (`webhookCredential`) checks its own:
  // Jira maps nothing once the site's integration is gone.
  if (!credential && !provider.webhookCredential) return null;
  const events = await provider.handleWebhook(JSON.parse(body), {
    ctx: webhookScope(
      { channels: new ChannelsStorage(deps.db), credentials: deps.credentials },
      target,
    ),
    target,
    credential,
  });
  if (events.length === 0) return null;
  const json = (JSON.parse(JSON.stringify({ events })) as { events: unknown[] })
    .events;
  const checked = NativeChannelEventsSchema.safeParse({ events: json });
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
 * `parse`: a native delivery's events, tried again while it fails (a
 * database error; a call to the source never fails it, each is bounded and
 * logged) for up to `RETRY_FOR_MS` of waits, as `store` is: the route
 * answered the source already, so the run is the delivery's only retry.
 * Ends the run in an error on a failure no retry passes (`neverStores`) or
 * once that time is spent. Whatever the provider posts carries an id
 * derived from the delivery, so a try again posts nothing twice.
 */
async function parse(
  input: ChannelEventInput & { native: { source: string; serial?: string } },
): Promise<unknown[] | null> {
  const { db, credentials } = requireRuntime();
  if (!credentials) throw new Error("The channelEvent workflow is not wired");
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await DBOS.runStep(
        () =>
          nativeDeliveryEvents(
            { db, credentials },
            input.connectionId,
            input.native.source,
            input.body,
          ),
        { name: "parse" },
      );
    } catch (err) {
      const wait = backoff(attempt - 1);
      if (neverStores(err) || waited + wait > RETRY_FOR_MS) {
        console.error(
          `[channels] connection ${input.connectionId}: a delivery was not parsed and is dropped (${neverStores(err) ? "a failure no retry passes" : `still failing after ${attempt} tries`}); it is the input of workflow ${DBOS.workflowID}`,
          err,
        );
        throw err;
      }
      console.warn(
        `[channels] connection ${input.connectionId}: parsing a delivery failed (try ${attempt}); trying again`,
        err,
      );
      await pause(wait);
      waited += wait;
    }
  }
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

/**
 * The indexes of the stored messages the connections' policies let through
 * (`gateChannelMessages`); null when a policy couldn't be read in 3 tries
 * (logged): the batch stays unoffered.
 */
async function policy(
  connectionId: string,
  stored: Extract<Stored, { ok: true }>,
): Promise<number[] | null> {
  try {
    return await DBOS.runStep(
      () => {
        const { db, credentials } = requireRuntime();
        return gateChannelMessages(
          { channels: new ChannelsStorage(db), credentials },
          stored.messages,
        );
      },
      {
        name: "policy",
        retriesAllowed: true,
        maxAttempts: 3,
        intervalSeconds: 1,
        backoffRate: 2,
      },
    );
  } catch (err) {
    console.error(
      `[channels] connection ${connectionId}: the policy of ${stored.messages.length} stored messages was not applied; they stay unoffered (workflow ${DBOS.workflowID})`,
      err,
    );
    return null;
  }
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

/** A native delivery's provider, once its events are stored
 *  (`afterWebhookStored`). Never throws. */
async function afterStoreStep(
  connectionId: string,
  source: string,
  raw: unknown[],
): Promise<void> {
  try {
    const { nativeProviderOf } = await import("@/tools/channels/native");
    const after = nativeProviderOf(source)?.afterWebhookStored;
    if (!after) return;
    const { db } = requireRuntime();
    const connection = await new ChannelsStorage(db).connectionById(
      connectionId,
    );
    if (!connection) return;
    const { events } = NativeChannelEventsSchema.parse({ events: raw });
    await after(
      { organizationId: connection.organizationId, connectionId },
      events,
    );
  } catch (err) {
    console.error(
      `[channels] connection ${connectionId}: ${source}'s work after the store failed`,
      err,
    );
  }
}

async function channelEventWorkflowFn(input: ChannelEventInput): Promise<void> {
  let events: unknown[];
  if (input.native) {
    // Jira's status change starts its `issue_transitioned` settle wait
    // here, before `parse`: a re-read that fails doesn't cost the
    // automation.
    if (input.native.source === "jira") await jiraTransition(input);
    const parsed = await parse({ ...input, native: input.native });
    if (!parsed) return;
    events = parsed;
  } else {
    // The route checked the body before it enqueued it.
    ({ events } = JSON.parse(input.body) as { events: unknown[] });
  }
  let stored: Stored;
  try {
    stored = await store(input.connectionId, events, !!input.native);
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

  const allowed =
    stored.messages.length > 0 ? await policy(input.connectionId, stored) : [];
  if (allowed === null) {
    // Left unoffered for the sweep; the source sends a hand-over again.
    if (stored.handsOver) {
      await DBOS.setEvent<HandedAnswer>(HANDED_EVENT, { handed: null });
    }
  } else {
    const messages = allowed.flatMap((i) => stored.messages[i] ?? []);
    const refused = refusedHandOvers(stored.messages, messages);
    if (messages.length > 0) {
      const passed = { ...stored, messages };
      await provision(input, passed);
      await offer(passed, input.receivedAt, refused);
    } else if (stored.handsOver) {
      // Nothing of it left to offer: none of it is taken now.
      await DBOS.setEvent<HandedAnswer>(
        HANDED_EVENT,
        handOverAnswer(0, refused),
      );
    }
  }
  await tidy(input.connectionId, stored.files);
  if (input.native) {
    const { source } = input.native;
    await DBOS.runStep(
      () => afterStoreStep(input.connectionId, source, events),
      { name: "afterStore" },
    );
  }
}

/** A Jira delivery's status change (`settleDeliveredTransition`); a
 *  failure is logged and the run goes on to its events. */
async function jiraTransition(input: ChannelEventInput): Promise<void> {
  try {
    const { settleDeliveredTransition } = await import(
      "@/jira/dbos-jira-trigger-sweep"
    );
    await settleDeliveredTransition(input.connectionId, input.body);
  } catch (err) {
    console.error(
      `[jira-trigger] connection ${input.connectionId}: a status change was not settled (workflow ${DBOS.workflowID})`,
      err,
    );
  }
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
async function store(
  connectionId: string,
  events: unknown[],
  native: boolean,
): Promise<Stored> {
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await DBOS.runStep(() => storeStep(connectionId, events, native), {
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

/** How long `provision` keeps trying: past it, the batch is offered
 *  without the org, and the founder's next DM tries again. */
const PROVISION_RETRY_FOR_MS = 10 * 60_000;

/**
 * `provision`: the founders whose DM to the number the policy let through
 * get an org before the offer. Runs only for a batch on the number's
 * connection with a recent DM from a phone (`dmFoundersOf`), which the input
 * and the recorded outputs of `store` and `policy` decide, so a replay runs
 * the same steps. Tried again while it fails, as `store` is, for up to
 * `PROVISION_RETRY_FOR_MS` of waits, or not at all on a failure no retry
 * passes; then logged, and the offer goes on without it.
 */
async function provision(
  input: ChannelEventInput,
  passed: Extract<Stored, { ok: true }>,
): Promise<void> {
  const { db, provisionAccount } = requireRuntime();
  if (input.connectionId !== dmSourceConnectionId() || !provisionAccount) {
    return;
  }
  const founders = dmFoundersOf(
    passed.source,
    passed.messages,
    input.receivedAt,
  );
  if (founders.length === 0) return;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      await DBOS.runStep(
        () =>
          provisionDmFounders({ db, provision: provisionAccount }, founders),
        { name: "provision" },
      );
      return;
    } catch (err) {
      const wait = backoff(attempt - 1);
      if (provisionNeverPasses(err) || waited + wait > PROVISION_RETRY_FOR_MS) {
        console.error(
          `[channels] connection ${input.connectionId}: a founder's DM was not provisioned (${provisionNeverPasses(err) ? "a failure no retry passes" : `still failing after ${attempt} tries`}); it is offered without an org (workflow ${DBOS.workflowID})`,
          err,
        );
        return;
      }
      console.warn(
        `[channels] connection ${input.connectionId}: provisioning a founder failed (try ${attempt}); trying again`,
        err,
      );
      await pause(wait);
      waited += wait;
    }
  }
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
  /** Hand-overs of the batch its policy refused, for the answer. */
  refused: number,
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
      await DBOS.setEvent<HandedAnswer>(
        HANDED_EVENT,
        handOverAnswer(offered.handed, refused),
      );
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
    ...queueOf(input),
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

/** A run that ended without doing its delivery: the next id may run it. */
const ENDED_UNDONE = new Set([
  "ERROR",
  "MAX_RECOVERY_ATTEMPTS_EXCEEDED",
  "CANCELLED",
]);

/**
 * The id a native delivery's next run takes: its base id (`nativeRunId`),
 * else the first `#rerun-N` (up to `NATIVE_RERUNS`; `#` is in no delivery
 * key) past runs that ended undone. Null when a run of the delivery is
 * queued, running or done, or every id is spent. `replacing` is a run
 * about to be cancelled, passed over.
 */
async function nextNativeRunId(
  base: string,
  replacing?: string,
): Promise<string | null> {
  for (let rerun = 0; rerun <= NATIVE_RERUNS; rerun++) {
    const workflowID = rerun === 0 ? base : `${base}#rerun-${rerun}`;
    if (workflowID === replacing) continue;
    const status = (await DBOS.getWorkflowStatus(workflowID))?.status;
    if (!status) return workflowID;
    if (!ENDED_UNDONE.has(status)) return null;
  }
  console.error(
    `[channels] a native delivery ended undone in ${NATIVE_RERUNS + 1} runs and is not run again (${base})`,
  );
  return null;
}

/**
 * Start a native delivery's run under an id derived from the delivery
 * (`nativeRunId`), with `start` (`startChannelEvent`). DBOS starts nothing
 * for an id it already has (dbos-sdk 4.21.6, `initWorkflowStatus`: the
 * existing row is left as it is and its handle returned, whatever its
 * status), so a redelivery, or two at once, joins the delivery's run.
 *
 * A run that ended in an error (or was cancelled) would then hold the id
 * for good, and a resend would never be taken in: it gets the next id
 * (`nextNativeRunId`), so each run that ended undone lets one more start,
 * and concurrent resends still share it. `duplicate` when a run of the
 * delivery was there already.
 */
export async function startNativeChannelEvent(
  input: ChannelEventInput & { native: { source: string; serial?: string } },
  deliveryKey: string,
  start: ChannelEventStarter,
): Promise<{ workflowID: string; duplicate: boolean }> {
  const base = nativeRunId(input.connectionId, deliveryKey);
  const workflowID = await nextNativeRunId(base);
  if (!workflowID) return { workflowID: base, duplicate: true };
  await start(input, workflowID);
  return { workflowID, duplicate: false };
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
    // A native delivery's run is started again under its delivery's next
    // id, so a resend still finds it.
    const nativeID = input.native
      ? await nextNativeRunId(
          workflowID.split("#")[0] ?? workflowID,
          workflowID,
        )
      : undefined;
    if (nativeID !== null) {
      await DBOS.startWorkflow(registered, {
        ...(nativeID ? { workflowID: nativeID } : {}),
        ...queueOf(input),
      })(input);
    }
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
