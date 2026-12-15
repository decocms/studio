/**
 * A worker's batch without a hand-over, as one durable workflow: the route
 * (`POST /api/channels/ingest/events`, `channels-events.ts`) checks it and
 * starts this workflow with the batch as it was posted before it answers, so
 * DBOS holds the batch from then on. Its id is the connection's and a hash of
 * the batch: the same batch sent again joins the same workflow.
 *
 * Steps, each retried:
 *   1. `storeChannelEvents`: the batch into `channels.messages`, in one
 *      transaction, recording the messages it stored for the first time.
 *   2. `offerChannelMessages` / `startSegmentPumps` (`dispatchStoredMessages`):
 *      those messages offered to the org's `channel_message` triggers, each
 *      claimed and placed in its segment in one transaction, then the
 *      segments' pumps started. An offer that failed on some message runs
 *      again; what it already claimed is not offered twice.
 *   3. `tidyChannelFiles`: people's pictures noted, the folders of messages
 *      deleted or withheld removed.
 *
 * The hub forwarder and Jira, which ingest inside their own workflows' steps,
 * run step 2 as steps of those workflows (`deferDispatch`).
 */

import { createHash } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import type { Kysely } from "kysely";
import { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import {
  type ChannelIngestDeps,
  ChannelEventsBodySchema,
  checkChannelEvents,
  storeCheckedEvents,
  tidyChannelFiles,
} from "@/tools/channels/ingest-events";
import {
  offerStoredMessages,
  type StoredMessages,
  startSegmentPumps,
  storedMessages,
} from "./channel-message";

export interface ChannelIngestInput {
  organizationId: string;
  connectionId: string;
  source: string;
  /** The batch's events as the worker posted them. */
  events: unknown[];
  /** When the batch arrived (ms). */
  receivedAt: number;
}

export type ChannelIngestStarter = (input: ChannelIngestInput) => Promise<void>;

/** `chingest:<connection>:<hash of the batch>`: the batch sent again joins
 *  its workflow; a changed batch (an edit) is another. */
export function channelIngestWorkflowId(
  input: Pick<ChannelIngestInput, "connectionId" | "events">,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(input.events))
    .digest("hex")
    .slice(0, 32);
  return `chingest:${input.connectionId}:${hash}`;
}

const RETRIES = {
  retriesAllowed: true,
  maxAttempts: 8,
  intervalSeconds: 2,
  backoffRate: 2,
} as const;
/** Offers of one batch before what still fails is given up (logged). */
const OFFER_ATTEMPTS = 5;
const OFFER_RETRY_MS = 5_000;

/**
 * Offer recorded batches to the triggers and start the pumps their messages
 * were placed for, as steps of the calling workflow. An offer that failed on
 * some message runs again after a durable sleep. Never throws: a failure is
 * logged, so the caller's own work goes on.
 */
export async function dispatchStoredMessages(
  batches: StoredMessages[],
  label = "",
): Promise<void> {
  for (const batch of batches) {
    try {
      for (let attempt = 1; ; attempt++) {
        const offered = await DBOS.runStep(() => offerStoredMessages(batch), {
          name: `offerChannelMessages${label}`,
        });
        if (offered.pumps.length > 0) {
          await DBOS.runStep(() => startSegmentPumps(offered.pumps), {
            name: `startSegmentPumps${label}`,
            ...RETRIES,
          });
        }
        if (offered.failures === 0) break;
        if (attempt >= OFFER_ATTEMPTS) {
          console.error(
            `[automations] channel_message offer of ${batch.messages.length} messages still failing after ${attempt} attempts; given up`,
          );
          break;
        }
        await DBOS.sleep(OFFER_RETRY_MS * 2 ** (attempt - 1));
      }
    } catch (err) {
      console.error(
        `[automations] channel_message dispatch of ${batch.messages.length} messages failed`,
        err,
      );
    }
  }
}

export interface ChannelIngestRuntime {
  db: Kysely<Database>;
}

let runtime: ChannelIngestRuntime | null = null;

/** Set at boot, before `DBOS.launch()`: what the workflow's steps use. */
export function setChannelIngestRuntime(rt: ChannelIngestRuntime): void {
  runtime = rt;
}

function ingestDeps(organizationId: string): ChannelIngestDeps {
  if (!runtime) throw new Error("The channel ingest runtime is not set");
  const { db } = runtime;
  return {
    db,
    channels: new ChannelsStorage(db),
    orgFs: channelOrgFs(db, organizationId),
  };
}

type StoreOutcome =
  | { refused: string }
  | {
      stored: StoredMessages | null;
      /** People's pictures to note, by person id. */
      avatars: [string, string][];
      removed: string[];
    };

/** Step 1. The batch is checked again (the org blocked since, a file
 *  uploaded since) and stored; nothing that can fail runs after the store,
 *  so a retry never follows a store that recorded nothing. */
async function storeStep(input: ChannelIngestInput): Promise<StoreOutcome> {
  const parsed = ChannelEventsBodySchema.safeParse({ events: input.events });
  if (!parsed.success) return { refused: "invalid" };
  const connection = {
    organizationId: input.organizationId,
    id: input.connectionId,
    source: input.source,
  };
  const deps = ingestDeps(input.organizationId);
  const checked = await checkChannelEvents(
    deps,
    connection,
    parsed.data.events,
  );
  if (!checked.ok) return { refused: checked.blocked ? "blocked" : "files" };
  const { files } = checked;
  const result = await storeCheckedEvents(deps, connection, files);
  return {
    stored:
      result.inserted.length > 0
        ? storedMessages(
            input.organizationId,
            input.source,
            result.inserted,
            input.receivedAt,
          )
        : null,
    avatars: [...files.avatars],
    removed: files.removed,
  };
}

async function channelIngestWorkflowFn(
  input: ChannelIngestInput,
): Promise<void> {
  const outcome = await DBOS.runStep(() => storeStep(input), {
    name: "storeChannelEvents",
    ...RETRIES,
  });
  if ("refused" in outcome) {
    console.warn(
      `[channels] batch of ${input.events.length} events for connection ${input.connectionId} not stored: ${outcome.refused}`,
    );
    return;
  }
  if (outcome.stored) await dispatchStoredMessages([outcome.stored]);
  if (outcome.avatars.length > 0 || outcome.removed.length > 0) {
    await DBOS.runStep(
      () =>
        tidyChannelFiles(ingestDeps(input.organizationId), input.connectionId, {
          avatars: new Map(outcome.avatars),
          removed: outcome.removed,
        }),
      { name: "tidyChannelFiles", ...RETRIES },
    );
  }
}

const WORKFLOW_NAME = "channelIngestWorkflow";
let registered: typeof channelIngestWorkflowFn | null = null;
let starter: ChannelIngestStarter | null = null;

/** How the route records a batch; null until DBOS is launched (and in
 *  tests and scripts), when the route ingests in the request. */
export function channelIngestStarter(): ChannelIngestStarter | null {
  return starter;
}

/** Set by `initDbos` once DBOS is launched; tests set their own. */
export function setChannelIngestStarter(
  start: ChannelIngestStarter | null,
): void {
  starter = start;
}

/** Start the batch's workflow, or join the one a resend already started.
 *  DBOS has the input stored when this returns. Never from a step. */
export async function startChannelIngestWorkflow(
  input: ChannelIngestInput,
): Promise<void> {
  if (!registered) {
    throw new Error("The channel ingest workflow is not registered");
  }
  await DBOS.startWorkflow(registered, {
    workflowID: channelIngestWorkflowId(input),
  })(input);
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelIngestWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelIngestWorkflowFn, {
    name: WORKFLOW_NAME,
  });
}
