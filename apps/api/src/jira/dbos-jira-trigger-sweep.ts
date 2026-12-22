/**
 * The two durable halves of the Jira trigger.
 *
 * The settle wait: a status change the webhook reports is acted on only once
 * the card has stayed put for the settle window (`settle.ts`). A durable sleep, so a
 * pod restarting mid-wait resumes it instead of dropping the move; keyed by the
 * changelog entry, so a redelivered webhook joins the wait already running.
 *
 * The safety net: every five minutes, ask each integration whose connection
 * has a board selected which issues of those boards changed status recently,
 * and settle each one's latest move. A webhook the
 * tenant never configured, or one Jira dropped, costs latency instead of a
 * missed fire; the per-transition claim makes the overlap free. Same shape as
 * `dbos-archive-sweep.ts`: one pod per tick, the work list read inside a step,
 * one step per integration that never throws.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import type { Kysely } from "kysely";
import { CredentialVault } from "@/encryption/credential-vault";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import type { Database } from "@/storage/types";
import { buildOrgContext } from "@/tools/task-board/org-context";
import { JiraClient } from "./client";
import { settleWindowMs } from "./settle";
import { type TriggerOutcome, triggerRunForSettledMove } from "./trigger";
import {
  type IssueTransition,
  parseWebhookTransition,
} from "./webhook-transition";

/** Every five minutes. */
const SWEEP_CRONTAB = "*/5 * * * *";

/** Three ticks and a margin, so one skipped tick (a deploy, a pod restart)
 *  is covered by the next instead of losing its transitions. Without a
 *  webhook this sweep is the only trigger. The per-transition claim dedupes
 *  the overlap. */
const LOOKBACK_MINUTES = 20;

/** Pages of 100 issues per board per tick. Past this the tenant has a
 *  problem this sweep should not paper over. */
const MAX_PAGES = 5;

/** Past the settle window, so a card that just stopped moving reads as
 *  settled when Jira's clock runs a little behind ours. */
const CLOCK_SKEW_MS = 5_000;

export interface JiraTriggerSweepRuntime {
  db: Kysely<Database>;
  encryptionKey: string;
}

let runtime: JiraTriggerSweepRuntime | null = null;

export function setJiraTriggerSweepRuntime(rt: JiraTriggerSweepRuntime): void {
  runtime = rt;
}

function requireRuntime(): JiraTriggerSweepRuntime {
  if (!runtime) {
    throw new Error(
      "[jira-trigger] runtime not initialized — setJiraTriggerSweepRuntime() must run before the workflow fires",
    );
  }
  return runtime;
}

function storage(): JiraIntegrationStorage {
  const rt = requireRuntime();
  return new JiraIntegrationStorage(
    rt.db,
    new CredentialVault(rt.encryptionKey),
  );
}

/** One integration, folded to a result — the step body must never throw. */
async function sweepOneIntegration(
  integrationId: string,
): Promise<{ integrationId: string; fired: number; error?: string }> {
  try {
    const integration = await storage().getById(integrationId);
    if (!integration?.connectionId) return { integrationId, fired: 0 };
    const boardIds = await storage().selectedBoardIds(
      integration.organizationId,
      integration.connectionId,
    );
    if (boardIds.length === 0) return { integrationId, fired: 0 };
    const ctx = await buildOrgContext(
      requireRuntime().db,
      integration.organizationId,
    );
    if (!ctx) return { integrationId, fired: 0 };
    const triggers = await ctx.storage.automations.listIssueTransitionTriggers(
      integration.organizationId,
      { connectionId: integration.connectionId, activeOnly: true },
    );
    if (triggers.length === 0) return { integrationId, fired: 0 };

    const client = new JiraClient(
      integration.siteUrl,
      integration.email,
      integration.apiToken,
    );
    let fired = 0;
    // An issue on two of the boards is settled once.
    const seen = new Set<string>();
    for (const boardId of boardIds) {
      const scope = await client.getBoardScopeJql(boardId);
      const jql = `(${scope}) AND status CHANGED AFTER "-${LOOKBACK_MINUTES}m"`;
      let nextPageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await client.searchIssues({ jql, nextPageToken });
        for (const issue of result.issues) {
          if (seen.has(issue.id)) continue;
          seen.add(issue.id);
          // Only the latest move can still start anything; one younger than
          // the window is the webhook's wait's to decide, or the next tick's.
          const outcome = await triggerRunForSettledMove(ctx, integration, {
            issueId: issue.id,
            now: Date.now(),
          });
          if (outcome === "fired") fired++;
        }
        nextPageToken = result.nextPageToken ?? undefined;
        if (!nextPageToken) break;
      }
    }
    return { integrationId, fired };
  } catch (err) {
    return {
      integrationId,
      fired: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function jiraTriggerSweepWorkflowFn(
  _scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const ids = await DBOS.runStep(() => storage().listWithBoardsIds(), {
    name: "loadJiraIntegrations",
  });
  if (ids.length === 0) return;
  const results = await Promise.all(
    ids.map((id) =>
      DBOS.runStep(() => sweepOneIntegration(id), {
        name: `sweepJira:${id}`,
      }),
    ),
  );
  for (const result of results) {
    if (result.error) {
      console.warn(
        `[jira-trigger] integration ${result.integrationId} failed: ${result.error}`,
      );
    } else if (result.fired > 0) {
      console.log(
        `[jira-trigger] integration ${result.integrationId} fired ${result.fired} automation(s) the webhook missed`,
      );
    }
  }
}

/** Settle one move the webhook reported — the step body must never throw. */
async function settleReportedMove(
  integrationId: string,
  transition: IssueTransition,
): Promise<TriggerOutcome | "error"> {
  try {
    const integration = await storage().getById(integrationId);
    if (!integration) return "disabled";
    const ctx = await buildOrgContext(
      requireRuntime().db,
      integration.organizationId,
    );
    if (!ctx) return "disabled";
    const outcome = await triggerRunForSettledMove(ctx, integration, {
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
    console.error(
      `[jira-trigger] settling ${transition.issueKey} failed`,
      err instanceof Error ? err.message : err,
    );
    return "error";
  }
}

async function jiraSettleWorkflowFn(
  integrationId: string,
  transition: IssueTransition,
): Promise<void> {
  await DBOS.sleep(settleWindowMs() + CLOCK_SKEW_MS);
  await DBOS.runStep(() => settleReportedMove(integrationId, transition), {
    name: "settleJiraMove",
  });
}

let registeredSettle: typeof jiraSettleWorkflowFn | null = null;

/**
 * Wait for the move the webhook reported to settle, then trigger on it. Called
 * from a request handler or a workflow's body, never from a step, where DBOS
 * rejects starting a workflow; the sweep settles its moves in place instead.
 */
async function enqueueJiraSettle(
  integrationId: string,
  transition: IssueTransition,
): Promise<void> {
  if (!registeredSettle) {
    throw new Error("[jira-trigger] settle workflow is not registered");
  }
  await DBOS.startWorkflow(registeredSettle, {
    workflowID: `jira-settle:${integrationId}:${transition.changelogId}`,
  })(integrationId, transition);
}

/**
 * The move a Jira delivery reports, with the integration behind its channel
 * connection, when the move may be answered: a status change, a board
 * selected on the connection, and an active `issue_transitioned` trigger
 * on it (any status's: the card may settle somewhere else). Null otherwise.
 */
async function deliveredMove(
  connectionId: string,
  body: string,
): Promise<{ integrationId: string; transition: IssueTransition } | null> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  const transition = parseWebhookTransition(payload);
  if (!transition) return null;
  const { db } = requireRuntime();
  const connection = await new ChannelWebhookStorage(db).connection(
    connectionId,
  );
  if (!connection) return null;
  const integration = await storage().getByConnection(
    connection.organizationId,
    connectionId,
  );
  if (!integration) return null;
  const boardIds = await storage().selectedBoardIds(
    integration.organizationId,
    connectionId,
  );
  if (boardIds.length === 0) return null;
  const triggers = await createAutomationsStorage(
    db,
  ).listIssueTransitionTriggers(integration.organizationId, {
    connectionId,
    activeOnly: true,
  });
  return triggers.length > 0
    ? { integrationId: integration.id, transition }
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
 * and the wait's id is the move's (`jira-settle:<integration>:<changelog>`),
 * so a run started again or a redelivery's run finds the wait already
 * there.
 */
export async function settleDeliveredTransition(
  connectionId: string,
  body: string,
): Promise<void> {
  const move = await DBOS.runStep(() => deliveredMove(connectionId, body), {
    name: "jiraTransition",
    retriesAllowed: true,
    maxAttempts: 3,
    intervalSeconds: 1,
    backoffRate: 2,
  });
  if (move) await enqueueJiraSettle(move.integrationId, move.transition);
}

let registeredWorkflow: typeof jiraTriggerSweepWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerJiraTriggerSweepWorkflow(): void {
  if (registeredWorkflow) return;
  registeredSettle = DBOS.registerWorkflow(jiraSettleWorkflowFn, {
    name: "jiraSettleWorkflow",
  });
  registeredWorkflow = DBOS.registerWorkflow(jiraTriggerSweepWorkflowFn, {
    name: "jiraTriggerSweepWorkflow",
  });
  DBOS.registerScheduled(registeredWorkflow, {
    name: "jiraTriggerSweepWorkflow",
    crontab: SWEEP_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
