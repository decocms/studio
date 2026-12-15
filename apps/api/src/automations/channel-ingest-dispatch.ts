/**
 * The durable dispatch of an ingested batch to the org's `channel_message`
 * triggers (`dispatchIngestedMessages`, `channel-message.ts`). Ingestion
 * records it here before it answers, so a failure while offering the
 * messages is retried instead of lost: a retry of the batch would store
 * nothing new and dispatch nothing.
 *
 * One workflow per batch (`ingestDispatchWorkflowId`), on an unpartitioned
 * queue: offering the messages is one step and starting the pumps they were
 * placed in is another, each retried. A hand-over is not dispatched here:
 * its answer (`handed`) is due in the ingest response.
 */

import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import { CHANNEL_INGEST_DISPATCH_QUEUE } from "@/dispatch-queue/queue-names";
import {
  type IngestDispatchInput,
  ingestDispatchWorkflowId,
  offerIngestedBatch,
  startIngestedPumps,
} from "./channel-message";

const RETRIES = {
  retriesAllowed: true,
  maxAttempts: 5,
  intervalSeconds: 2,
  backoffRate: 2,
} as const;

async function channelIngestDispatchWorkflowFn(
  input: IngestDispatchInput,
): Promise<void> {
  const pumps = await DBOS.runStep(() => offerIngestedBatch(input), {
    name: "offerChannelMessages",
    ...RETRIES,
  });
  if (pumps.length === 0) return;
  await DBOS.runStep(() => startIngestedPumps(pumps), {
    name: "startSegmentPumps",
    ...RETRIES,
  });
}

const WORKFLOW_NAME = "channelIngestDispatchWorkflow";
let registered: typeof channelIngestDispatchWorkflowFn | null = null;

/**
 * Record a batch's dispatch (`ChannelMessageDeps.durable`). Ingestion runs in
 * request handlers and inside DBOS steps (Jira, the hub forwarder), where the
 * in-process API refuses, so there the queue row is written through a client,
 * as `startChannelSegmentPump` does.
 */
export function channelIngestDispatcher(
  systemDatabaseUrl: string,
): (input: IngestDispatchInput) => Promise<void> {
  return async (input) => {
    if (!registered) {
      throw new Error("The channel ingest dispatch is not registered");
    }
    const workflowID = ingestDispatchWorkflowId(input);
    if (!DBOS.isWithinWorkflow()) {
      await DBOS.startWorkflow(registered, {
        workflowID,
        queueName: CHANNEL_INGEST_DISPATCH_QUEUE,
      })(input);
      return;
    }
    const client = await DBOSClient.create({
      systemDatabaseUrl,
      systemDatabaseSchemaName: "dbos",
      systemDatabasePoolSize: 1,
    });
    try {
      await client.enqueue<typeof channelIngestDispatchWorkflowFn>(
        {
          workflowName: WORKFLOW_NAME,
          queueName: CHANNEL_INGEST_DISPATCH_QUEUE,
          workflowID,
        },
        input,
      );
    } finally {
      await client.destroy();
    }
  };
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelIngestDispatchWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelIngestDispatchWorkflowFn, {
    name: WORKFLOW_NAME,
  });
}
