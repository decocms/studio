/**
 * The Jira channel's bulk reads, durable (`channel-sync.ts` does the work):
 *
 * - the backfill: one workflow per board and window, a step per page of
 *   issues, keyed by the conversation, the window and the hour it was asked
 *   for, so a double click joins the run going. One backfill per site runs
 *   at a time (a queue partitioned by integration).
 * - the reconciliation sweep, every five minutes: each board's issues
 *   updated since its cursor. It covers webhooks Jira dropped or nobody
 *   configured. Same shape as `dbos-jira-trigger-sweep.ts`, which stays a
 *   separate concern: one step per connection that never throws.
 * - the delete sweep, weekly: threads of issues gone from their board.
 *
 * A 429 or 5xx is retried after a durable sleep of what `Retry-After` asked.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import { debounceTurns, placingTurns } from "@/automations/channel-step-turns";
import { CredentialVault } from "@/encryption/credential-vault";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import type { Board } from "./channel-ingest";
import {
  backfillJql,
  readBoards,
  sweepJiraConnection,
  sweepJiraDeletes,
  syncBoardPage,
} from "./channel-sync";
import { jiraRateLimitReason, jiraRetryDelayMs } from "./client";
import {
  type JiraChannelJob,
  type JiraChannelRuntime,
  jiraChannelJob,
  requireJiraChannelRuntime,
} from "./dbos-jira-channel";

export const JIRA_BACKFILL_QUEUE = "jira-channel-backfill";

const SWEEP_CRONTAB = "*/5 * * * *";
/** Sundays, 03:17 UTC: off the hour, away from the other weekly jobs. */
const DELETE_SWEEP_CRONTAB = "17 3 * * 0";

const MAX_ATTEMPTS = 5;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15 * 60 * 1000;

/** 100 issues a page: a board's backfill stops past 100k issues. */
const MAX_BACKFILL_PAGES = 1_000;

/** Pending files the sweep copies per board per tick. */
const PENDING_MEDIA_PER_BOARD = 20;

export interface JiraBackfillArgs {
  integrationId: string;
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

/** A failure folded for a step's output: a 429 or 5xx is retried. */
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
 * never throw. The board's `raw.cursor.backfill` records how far it got;
 * the last page moves `raw.cursor.at` to when the backfill started.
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
    const job = await jiraChannelJob(rt, args.integrationId, opts);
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
        ...(done ? { at: args.startedAt } : {}),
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
      `[jira-channel] backfill of ${args.conversationId} (integration ${args.integrationId}) failed: ${outcome.error}`,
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
    const { result, turns } = await DBOS.runStep(placingTurns(fn), { name });
    await debounceTurns(turns);
    return result;
  },
  sleep: (ms) => DBOS.sleep(ms),
};

async function jiraBackfillWorkflowFn(args: JiraBackfillArgs): Promise<void> {
  await runJiraBackfill(requireJiraChannelRuntime(), args, dbosIO, {
    avatars: true,
  });
}

/** The backfill's workflow id: a second ask in the same hour joins the first. */
function jiraBackfillWorkflowId(
  args: JiraBackfillArgs & { connectionId: string },
  now: Date,
): string {
  const hour = now.toISOString().slice(0, 13);
  return `jira-backfill:${args.connectionId}:${args.conversationId}:${args.days}d:${hour}`;
}

let registeredBackfill: typeof jiraBackfillWorkflowFn | null = null;

/**
 * Start a board's backfill, or join the one asked for in the same hour.
 * Called from a tool, never from a step. Returns the workflow id.
 */
export async function enqueueJiraBackfill(
  args: JiraBackfillArgs & { connectionId: string },
): Promise<string> {
  if (!registeredBackfill) {
    throw new Error("[jira-channel] backfill workflow is not registered");
  }
  const workflowID = jiraBackfillWorkflowId(args, new Date());
  await DBOS.startWorkflow(registeredBackfill, {
    workflowID,
    queueName: JIRA_BACKFILL_QUEUE,
    enqueueOptions: { queuePartitionKey: args.integrationId },
  })({
    integrationId: args.integrationId,
    conversationId: args.conversationId,
    days: args.days,
  });
  return workflowID;
}

/** One connection's sweep, folded to a result — the step body never throws. */
export async function sweepJiraChannel(
  rt: JiraChannelRuntime,
  integrationId: string,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<{ integrationId: string; written: number; error?: string }> {
  let job: JiraChannelJob | { skipped: string };
  try {
    job = await jiraChannelJob(rt, integrationId, opts);
  } catch (err) {
    return { integrationId, written: 0, error: message(err) };
  }
  if ("skipped" in job) return { integrationId, written: 0 };
  const { channels, deps, target } = job;
  try {
    const result = await sweepJiraConnection({ ...deps, channels }, target, {
      sprintFieldId: await sprintFieldOf(job),
      copyPending: async (board) => {
        if (!deps.copyMedia) return;
        const ids = await channels.listPendingMediaMessages(
          target.organizationId,
          target.connectionId,
          board.conversationId,
          PENDING_MEDIA_PER_BOARD,
        );
        if (ids.length) await deps.copyMedia(board.conversationId, ids);
      },
    });
    if (result.errors.length) {
      await channels.recordSourceError(
        target.connectionId,
        result.errors.join("; "),
      );
      return {
        integrationId,
        written: result.written,
        error: result.errors.join("; "),
      };
    }
    await channels.recordSourceSync(
      target.connectionId,
      result.cursorAt ? { at: result.cursorAt, id: null } : null,
    );
    return { integrationId, written: result.written };
  } catch (err) {
    const error = failed(err);
    const text = "error" in error ? error.error : message(err);
    await channels.recordSourceError(target.connectionId, text).catch(() => {});
    return { integrationId, written: 0, error: text };
  }
}

/** One connection's delete sweep — the step body never throws. */
async function sweepJiraChannelDeletes(
  rt: JiraChannelRuntime,
  integrationId: string,
): Promise<{ integrationId: string; removed: number; error?: string }> {
  try {
    const job = await jiraChannelJob(rt, integrationId, { media: false });
    if ("skipped" in job) return { integrationId, removed: 0 };
    const result = await sweepJiraDeletes(
      { ...job.deps, channels: job.channels },
      job.target,
    );
    return {
      integrationId,
      removed: result.removed,
      ...(result.errors.length ? { error: result.errors.join("; ") } : {}),
    };
  } catch (err) {
    return { integrationId, removed: 0, error: message(err) };
  }
}

function storage(rt: JiraChannelRuntime): JiraIntegrationStorage {
  return new JiraIntegrationStorage(
    rt.db,
    new CredentialVault(rt.encryptionKey),
  );
}

async function jiraChannelSweepWorkflowFn(
  _scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const rt = requireJiraChannelRuntime();
  const ids = await DBOS.runStep(() => storage(rt).listChannelIds(), {
    name: "loadJiraChannels",
  });
  const swept = await Promise.all(
    ids.map((id) =>
      DBOS.runStep(
        placingTurns(() => sweepJiraChannel(rt, id, { avatars: true })),
        { name: `sweepJiraChannel:${id}` },
      ),
    ),
  );
  // After every step, in order: a replay starts them the same way.
  await debounceTurns(swept.flatMap((s) => s.turns));
  for (const { result } of swept) {
    if (result.error) {
      console.warn(
        `[jira-channel] sweep of integration ${result.integrationId}: ${result.error}`,
      );
    }
  }
}

async function jiraChannelDeleteSweepWorkflowFn(
  _scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const rt = requireJiraChannelRuntime();
  const ids = await DBOS.runStep(() => storage(rt).listChannelIds(), {
    name: "loadJiraChannels",
  });
  for (const id of ids) {
    const result = await DBOS.runStep(() => sweepJiraChannelDeletes(rt, id), {
      name: `sweepJiraChannelDeletes:${id}`,
    });
    if (result.error) {
      console.warn(
        `[jira-channel] delete sweep of integration ${id}: ${result.error}`,
      );
    } else if (result.removed > 0) {
      console.log(
        `[jira-channel] delete sweep of integration ${id} removed ${result.removed} issue thread(s)`,
      );
    }
  }
}

let registeredSweeps = false;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflows. Changing a STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerJiraChannelSyncWorkflows(): void {
  if (registeredBackfill || registeredSweeps) return;
  registeredBackfill = DBOS.registerWorkflow(jiraBackfillWorkflowFn, {
    name: "jiraChannelBackfillWorkflow",
  });
  const sweep = DBOS.registerWorkflow(jiraChannelSweepWorkflowFn, {
    name: "jiraChannelSweepWorkflow",
  });
  DBOS.registerScheduled(sweep, {
    name: "jiraChannelSweepWorkflow",
    crontab: SWEEP_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
  const deletes = DBOS.registerWorkflow(jiraChannelDeleteSweepWorkflowFn, {
    name: "jiraChannelDeleteSweepWorkflow",
  });
  DBOS.registerScheduled(deletes, {
    name: "jiraChannelDeleteSweepWorkflow",
    crontab: DELETE_SWEEP_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
  registeredSweeps = true;
}
