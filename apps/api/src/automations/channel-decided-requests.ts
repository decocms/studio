/**
 * A channel conversation goes on by itself once someone decides, on its
 * page, the permission request whose link its run sent. Sending the link
 * keeps the conversation on the request (`tools/channels/connect-links.ts`).
 * Deciding it starts one `channelNoticeWorkflow`, which tells the segment's
 * thread, as a turn of its own (`deliverNotice`). It runs on the segments'
 * queue, partitioned by segment, so it never overlaps a turn.
 *
 * A decision tapped in the chat (`permission-requests/grant-tap.ts`) starts
 * none: the tap is a message there, and its own turn answers it.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import type {
  PermissionRequestStorage,
  PermissionRequestView,
} from "@/storage/permission-requests";
import { decidedNotice } from "@/tools/channels/connect-links";
import { deliverNotice } from "./channel-segment-turn";

/** A text of Studio's for a segment's thread. `id` names it. */
interface ChannelNotice {
  segmentId: string;
  id: string;
  text: string;
}

async function channelNoticeWorkflowFn(notice: ChannelNotice): Promise<void> {
  const outcome = await DBOS.runStep(
    () => deliverNotice(notice.segmentId, notice.id, async () => notice.text),
    {
      name: "deliverNotice",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 5,
    },
  );
  if ("skipped" in outcome) {
    console.log(
      `[automations] channel segment ${notice.segmentId} not told of ${notice.id}: ${outcome.skipped}`,
    );
  }
}

let registered: typeof channelNoticeWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelNoticeWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelNoticeWorkflowFn, {
    name: "channelNoticeWorkflow",
  });
}

/** Resume the conversation the decided request's link was sent to, if any. */
export async function resumeDecidedRequest(
  requests: Pick<PermissionRequestStorage, "conversationSegment">,
  organizationId: string,
  request: PermissionRequestView,
): Promise<void> {
  if (!registered) {
    throw new Error("The channel notice workflow is not registered");
  }
  const segmentId = await requests.conversationSegment(
    organizationId,
    request.id,
  );
  if (!segmentId) return;
  await DBOS.startWorkflow(registered, {
    workflowID: `channel-request-decided:${request.id}`,
    queueName: CHANNEL_SEGMENTS_QUEUE,
    enqueueOptions: { queuePartitionKey: segmentId },
  })({
    segmentId,
    id: `decided:${request.id}`,
    text: decidedNotice(request),
  });
}
