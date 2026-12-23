/**
 * The backfill of a board, durable (`channel-sync.ts` does the work): one
 * workflow per board and window, a step per page of issues, keyed by the
 * conversation, the window and the hour it was asked for, so a double click
 * joins the run going. One backfill per connection runs at a time.
 *
 * A failure that passes is retried after a durable sleep of what `Retry-After`
 * asked. A shutdown hands the run to a live pod between two pages.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { debounceTurns, placingTurns } from "@/automations/channel-step-turns";
import { leaveIfStopping, pause } from "@/dbos/pause";
import { JIRA_BACKFILL_QUEUE } from "@/dispatch-queue/queue-names";
import type { Board } from "./channel-ingest";
import { backfillJql, readBoards, syncBoardPage } from "./channel-sync";
import { jiraRateLimitReason, jiraRetryDelayMs } from "./client";
import {
  type JiraChannelJob,
  type JiraChannelRuntime,
  jiraChannelJob,
  requireJiraChannelRuntime,
} from "./dbos-jira-channel";

const MAX_ATTEMPTS = 5;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15 * 60 * 1000;

/** 100 issues a page: a board's backfill stops past 100k issues. */
const MAX_BACKFILL_PAGES = 1_000;

export interface JiraBackfillArgs {
  organizationId: string;
  connectionId: string;
  conversationId: string;
  days: number;
}

/** A page's recorded outcome: ids and counts only, never content. */
export type JiraBackfillOutcome =
  | {
      status: "page";
      nextPageToken: string | null;
      issues: number;
      sprintFieldId: string | null;
    }
  | { status: "skipped"; reason: string }
  | { status: "retry"; delayMs: number; error: string }
  | { status: "error"; error: string };

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** A failure folded for a step's output: one that passes is retried. */
function failed(err: unknown): JiraBackfillOutcome {
  const reason = jiraRateLimitReason(err);
  const error = reason
    ? `${message(err)} (rate limit: ${reason})`
    : message(err);
  const delayMs = jiraRetryDelayMs(err);
  return delayMs === null
    ? { status: "error", error }
    : { status: "retry", delayMs, error };
}

/** The sprint field's id, or null when it can't be read: the thread lacks it. */
async function sprintFieldOf(job: JiraChannelJob): Promise<string | null> {
  try {
    return await job.client.sprintFieldId();
  } catch (err) {
    if (jiraRetryDelayMs(err) !== null) throw err;
    return null;
  }
}

function boardOf(boards: Board[], conversationId: string): Board | null {
  return boards.find((b) => b.conversationId === conversationId) ?? null;
}

/**
 * One page of a board's backfill, folded to an outcome — the step body must
 * never throw. The board's `raw.cursor.backfill` records how far it got.
 */
async function runJiraBackfillPage(
  rt: JiraChannelRuntime,
  args: JiraBackfillArgs & {
    startedAt: string;
    nextPageToken: string | null;
    issues: number;
    /** Undefined until the first page reads it. */
    sprintFieldId?: string | null;
  },
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraBackfillOutcome> {
  try {
    const job = await jiraChannelJob(rt, args, opts);
    if ("skipped" in job) return { status: "skipped", reason: job.skipped };
    const deps = { ...job.deps, channels: job.channels };
    const { boards, errors } = await readBoards(deps, job.target, new Date());
    const board = boardOf(boards, args.conversationId);
    if (!board) {
      const broken = errors.find((e) =>
        e.startsWith(`${args.conversationId}:`),
      );
      return broken
        ? { status: "error", error: broken }
        : { status: "skipped", reason: "board not selected" };
    }
    const sprintFieldId =
      args.sprintFieldId === undefined
        ? await sprintFieldOf(job)
        : args.sprintFieldId;
    const page = await syncBoardPage(deps, job.target, board, {
      jql: backfillJql(board.scopeJql, args.days),
      nextPageToken: args.nextPageToken ?? undefined,
      sprintFieldId,
    });
    const issues = args.issues + page.read;
    const done = page.nextPageToken === null;
    await job.channels.mergeConversationCursor(
      job.target.organizationId,
      job.target.connectionId,
      args.conversationId,
      {
        backfill: {
          days: args.days,
          startedAt: args.startedAt,
          finishedAt: done ? new Date().toISOString() : null,
          issues,
        },
      },
    );
    return {
      status: "page",
      nextPageToken: page.nextPageToken,
      issues,
      sprintFieldId,
    };
  } catch (err) {
    return failed(err);
  }
}

/** How a workflow runs its steps and sleeps: DBOS's, or a test's. */
export interface JiraSyncIO {
  runStep<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(ms: number): Promise<void>;
}

/** A board's whole backfill, page after page; returns the last outcome. */
export async function runJiraBackfill(
  rt: JiraChannelRuntime,
  args: JiraBackfillArgs,
  io: JiraSyncIO,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraBackfillOutcome> {
  const startedAt = await io.runStep("jiraBackfillStart", async () =>
    new Date().toISOString(),
  );
  let state: {
    nextPageToken: string | null;
    issues: number;
    sprintFieldId?: string | null;
  } = { nextPageToken: null, issues: 0 };
  let attempt = 0;
  let outcome: JiraBackfillOutcome = { status: "skipped", reason: "no page" };
  for (let page = 0; page < MAX_BACKFILL_PAGES; ) {
    outcome = await io.runStep("jiraBackfillPage", () =>
      runJiraBackfillPage(rt, { ...args, startedAt, ...state }, opts),
    );
    if (outcome.status === "retry" && ++attempt < MAX_ATTEMPTS) {
      const backoff = MIN_RETRY_MS * 2 ** (attempt - 1);
      await io.sleep(
        Math.min(Math.max(outcome.delayMs, backoff), MAX_RETRY_MS),
      );
      continue;
    }
    if (outcome.status !== "page") break;
    attempt = 0;
    page++;
    state = {
      nextPageToken: outcome.nextPageToken,
      issues: outcome.issues,
      sprintFieldId: outcome.sprintFieldId,
    };
    if (outcome.nextPageToken === null) return outcome;
  }
  if (outcome.status === "retry" || outcome.status === "error") {
    console.warn(
      `[jira-channel] backfill of ${args.conversationId} (connection ${args.connectionId}) failed: ${outcome.error}`,
    );
  } else if (outcome.status === "page") {
    console.warn(
      `[jira-channel] backfill of ${args.conversationId} stopped after ${MAX_BACKFILL_PAGES} pages`,
    );
  }
  return outcome;
}

const dbosIO: JiraSyncIO = {
  runStep: async (name, fn) => {
    leaveIfStopping();
    const { result, turns } = await DBOS.runStep(placingTurns(fn), { name });
    await debounceTurns(turns);
    return result;
  },
  sleep: pause,
};

async function jiraBackfillWorkflowFn(args: JiraBackfillArgs): Promise<void> {
  await runJiraBackfill(requireJiraChannelRuntime(), args, dbosIO, {
    avatars: true,
  });
}

/** The backfill's workflow id: a second ask in the same hour joins the first. */
function jiraBackfillWorkflowId(args: JiraBackfillArgs, now: Date): string {
  const hour = now.toISOString().slice(0, 13);
  return `jira-backfill:${args.connectionId}:${args.conversationId}:${args.days}d:${hour}`;
}

let registeredBackfill: typeof jiraBackfillWorkflowFn | null = null;

/**
 * Start a board's backfill, or join the one asked for in the same hour.
 * Called from a tool, never from a step. Returns the workflow id.
 */
export async function enqueueJiraBackfill(
  args: JiraBackfillArgs,
): Promise<string> {
  if (!registeredBackfill) {
    throw new Error("[jira-channel] backfill workflow is not registered");
  }
  const workflowID = jiraBackfillWorkflowId(args, new Date());
  await DBOS.startWorkflow(registeredBackfill, {
    workflowID,
    queueName: JIRA_BACKFILL_QUEUE,
    enqueueOptions: { queuePartitionKey: args.connectionId },
  })(args);
  return workflowID;
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflows. Changing a STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerJiraBackfillWorkflow(): void {
  if (registeredBackfill) return;
  registeredBackfill = DBOS.registerWorkflow(jiraBackfillWorkflowFn, {
    name: "jiraChannelBackfillWorkflow",
  });
}
