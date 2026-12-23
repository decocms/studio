/**
 * The settle wait: a status change the webhook reports is acted on only once
 * the card has stayed put for the settle window (`settle.ts`). A durable sleep, so a
 * pod restarting mid-wait resumes it instead of dropping the move; keyed by the
 * changelog entry, so a redelivered webhook joins the wait already running.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { retryStep } from "@/automations/channel-event-workflow";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import type { ChannelTarget } from "@/tools/channels/provider";
import { buildOrgContext } from "@/tools/task-board/org-context";
import {
  jiraConnections,
  jiraRefusalOrThrow,
  requireJiraChannelRuntime,
} from "./dbos-jira-channel";
import { settleWindowMs } from "./settle";
import { type TriggerOutcome, triggerRunForSettledMove } from "./trigger";
import {
  type IssueTransition,
  parseWebhookTransition,
} from "./webhook-transition";

/** Past the settle window, so a card that just stopped moving reads as
 *  settled when Jira's clock runs a little behind ours. */
const CLOCK_SKEW_MS = 5_000;

/** Settle one move the webhook reported. Throws a failure that may pass. */
async function settleReportedMove(
  { organizationId, connectionId }: ChannelTarget,
  transition: IssueTransition,
): Promise<TriggerOutcome | "error"> {
  try {
    const rt = requireJiraChannelRuntime();
    const connection = await jiraConnections(rt).getByConnection(
      organizationId,
      connectionId,
    );
    if (!connection) return "disabled";
    const ctx = await buildOrgContext(rt.db, organizationId);
    if (!ctx) return "disabled";
    const outcome = await triggerRunForSettledMove(ctx, connection, {
      issueId: transition.issueId,
      changelogId: transition.changelogId,
    });
    if (outcome === "fired") {
      console.log(
        `[jira-trigger] fired an automation for ${transition.issueKey} after it settled`,
      );
    } else if (outcome === "returned") {
      console.log(
        `[jira-trigger] ${transition.issueKey} went back where it was before settling in "${transition.toStatus}"; no fire`,
      );
    }
    return outcome;
  } catch (err) {
    const refusal = jiraRefusalOrThrow(err);
    console.error(
      `[jira-trigger] settling ${transition.issueKey} failed`,
      refusal,
    );
    return "error";
  }
}

async function jiraSettleWorkflowFn(
  target: ChannelTarget,
  transition: IssueTransition,
): Promise<void> {
  // Not `pause`: a shutdown waits this long for its runs.
  await DBOS.sleep(settleWindowMs() + CLOCK_SKEW_MS);
  await retryStep(
    "settleJiraMove",
    target.connectionId,
    `[jira-trigger] settling ${transition.issueKey}`,
    () => settleReportedMove(target, transition),
  );
}

let registeredSettle: typeof jiraSettleWorkflowFn | null = null;

/**
 * Wait for the move the webhook reported to settle, then trigger on it. Called
 * from a workflow's body, never from a step, where DBOS rejects starting a
 * workflow.
 */
async function enqueueJiraSettle(
  target: ChannelTarget,
  transition: IssueTransition,
): Promise<void> {
  if (!registeredSettle) {
    throw new Error("[jira-trigger] settle workflow is not registered");
  }
  await DBOS.startWorkflow(registeredSettle, {
    workflowID: `jira-settle:${target.connectionId}:${transition.changelogId}`,
  })(target, transition);
}

/**
 * The move a Jira delivery reports, when it may be answered: a status change,
 * a board selected on the connection, and an active `issue_transitioned` trigger
 * on it (any status's: the card may settle somewhere else). Null otherwise.
 */
async function deliveredMove(
  connectionId: string,
  body: string,
): Promise<{ target: ChannelTarget; transition: IssueTransition } | null> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  const transition = parseWebhookTransition(payload);
  if (!transition) return null;
  const rt = requireJiraChannelRuntime();
  const connection = await new ChannelWebhookStorage(rt.db).connection(
    connectionId,
  );
  if (!connection) return null;
  const { organizationId } = connection;
  const boardIds = await jiraConnections(rt).selectedBoardIds(
    organizationId,
    connectionId,
  );
  if (boardIds.length === 0) return null;
  const triggers = await createAutomationsStorage(
    rt.db,
  ).listIssueTransitionTriggers(organizationId, {
    connectionId,
    activeOnly: true,
  });
  return triggers.length > 0
    ? { target: { organizationId, connectionId }, transition }
    : null;
}

/**
 * The status change a Jira webhook delivery reports, from the body of its
 * `channelEvent` run (`channelEventWorkflow`, before `parse`): a step reads
 * whether it is one the connection's `issue_transitioned` triggers may
 * answer, and
 * the run starts its settle wait, which fires at most one rule for the move
 * once the card rests (`settleReportedMove`). Nothing else is fired.
 *
 * Idempotent on retries: DBOS records the step and the start once per run,
 * and the wait's id is the move's (`jira-settle:<connection>:<changelog>`),
 * so a run started again or a redelivery's run finds the wait already
 * there.
 */
export async function settleDeliveredTransition(
  connectionId: string,
  body: string,
): Promise<void> {
  const move = await retryStep(
    "jiraTransition",
    connectionId,
    `[jira-trigger] connection ${connectionId}: reading a status change`,
    () => deliveredMove(connectionId, body),
  );
  if (move) await enqueueJiraSettle(move.target, move.transition);
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerJiraSettleWorkflow(): void {
  if (registeredSettle) return;
  registeredSettle = DBOS.registerWorkflow(jiraSettleWorkflowFn, {
    name: "jiraSettleWorkflow",
  });
}
