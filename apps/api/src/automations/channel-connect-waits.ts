/**
 * A channel conversation goes on by itself once someone authorizes the
 * connect link its run sent. Sending the link stores a wait
 * (`tools/channels/connect-links.ts`), and `announceConnected` resumes it:
 * one `channelConnectedWorkflow` per wait delivers a notice to the segment's
 * thread, as a turn of its own (`deliverNotice`). It runs on the segments'
 * queue, partitioned by segment, so it never overlaps a turn. The workflow
 * is named by the wait, so an authorization announced again starts nothing.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { StudioContext } from "@/core/studio-context";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import type { ChannelsStorage } from "@/storage/channels";
import {
  connectedNotice,
  repositoryName,
} from "@/tools/channels/connect-links";
import type { Connected } from "@/tools/channels/provider";
import { deliverNotice } from "./channel-segment-turn";

interface ConnectedNotice extends Connected {
  waitId: string;
  segmentId: string;
}

/** The name of what was connected; null when it has none to show. */
async function connectedName(
  ctx: StudioContext,
  { organizationId, connectionId, app, name }: Connected,
): Promise<string | null> {
  if (app === "repository") return repositoryName(name);
  const connection = await ctx.storage.connections
    .findById(connectionId, organizationId)
    // The notice then has only its id.
    .catch(() => null);
  return connection?.title ?? null;
}

async function channelConnectedWorkflowFn(
  notice: ConnectedNotice,
): Promise<void> {
  const outcome = await DBOS.runStep(
    () =>
      deliverNotice(
        notice.segmentId,
        `connected:${notice.waitId}`,
        async (ctx) =>
          connectedNotice(
            notice.connectionId,
            await connectedName(ctx, notice),
          ),
      ),
    {
      name: "deliverConnectedNotice",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 5,
    },
  );
  if ("skipped" in outcome) {
    console.log(
      `[automations] channel segment ${notice.segmentId} not told of its connection: ${outcome.skipped}`,
    );
  }
}

let registered: typeof channelConnectedWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelConnectedWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelConnectedWorkflowFn, {
    name: "channelConnectedWorkflow",
  });
}

/**
 * Resume every conversation that waits for what was just connected. Returns
 * whether there was any, those already resumed included. One whose workflow
 * can't be started is logged and keeps waiting, for the next announcement.
 */
export async function resumeConnectWaits(
  channels: Pick<ChannelsStorage, "connectWaits" | "markConnectWaitResumed">,
  connected: Connected,
): Promise<boolean> {
  if (!registered) {
    throw new Error("The channel connected workflow is not registered");
  }
  const waits = await channels.connectWaits({
    organizationId: connected.organizationId,
    connectionId: connected.connectionId,
    next:
      connected.app === "wordpress-selfhosted"
        ? "wordpress"
        : connected.app === "repository"
          ? "repository"
          : null,
  });
  for (const wait of waits) {
    if (wait.resumed) continue;
    try {
      await DBOS.startWorkflow(registered, {
        workflowID: `channel-connected:${wait.id}`,
        queueName: CHANNEL_SEGMENTS_QUEUE,
        enqueueOptions: { queuePartitionKey: wait.segmentId },
      })({ ...connected, waitId: wait.id, segmentId: wait.segmentId });
      await channels.markConnectWaitResumed(wait.id);
    } catch (err) {
      console.error(
        `[automations] channel segment ${wait.segmentId}: resuming it after a connection failed`,
        err,
      );
    }
  }
  return waits.length > 0;
}
