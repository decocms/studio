/**
 * A turn of Dex's DM automation whose run failed for a passing reason (its
 * sandbox went away, a stall, capacity: `isTransientRunFailure`) runs again,
 * the same turn, until it is answered. Dex replies through its tools; Studio
 * never sends the founder a text of its own.
 *
 * One workflow per turn (`dmTurnRetryWorkflowId`): the failure of the turn's
 * first run and of each re-run start it once. It waits out a backoff,
 * dispatches the turn's original gate request again on the thread gate, and
 * reads how that run ended. It stops when the turn is answered, when the
 * thread went on to a newer turn (whose run answers the chat), or after
 * `DM_TURN_MAX_ATTEMPTS` re-runs. A failure that would happen again (credits,
 * a rejected plan, a cancel, an agent error) is not run again. Whatever stops
 * it unanswered is logged for the team at error level
 * (`[channels] dm turn unanswered`); the founder is told nothing.
 */

import { DBOS, DBOSClient, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { dexUserId } from "@/auth/bot-role";
import { listWorkflowsByIdPrefix } from "@/dbos/workflow-id-prefix";
import { DM_TURN_RETRIES_QUEUE } from "@/dispatch-queue/queue-names";
import {
  enqueueThreadRun,
  type ThreadGateContext,
} from "@/dispatch-queue/thread-gate-workflow";
import { TaskBoardStorage } from "@/storage/task-board";
import type { Database } from "@/storage/types";
import { isTransientRunFailure } from "@/tools/task-board/transient-failure";
import { dexDmChat } from "./dm-channel";

interface DmTurnFailure {
  kind: string | null;
  errorText?: string | null;
}

export interface DmTurnRetryInput {
  organizationId: string;
  threadId: string;
  /** The turn's `chmsg-…` id: the message its gate dispatched. */
  turnId: string;
  /** How its run failed, when the thread doesn't say: a run that failed
   *  before it started. Read from the thread otherwise. */
  failure?: DmTurnFailure;
}

/** Re-runs of one turn, at most. */
export const DM_TURN_MAX_ATTEMPTS = 6;

interface DmTurnBackoff {
  baseMs: number;
  capMs: number;
}

/** 30 s, doubling to 15 min: about half an hour over all re-runs, less with
 *  jitter, so a sandbox or a provider has time to come back. */
const BACKOFF: DmTurnBackoff = { baseMs: 30_000, capMs: 15 * 60_000 };

/** The longest a re-run is waited for. */
const RUN_WAIT_S = 2 * 60 * 60;

type DmTurnRetryStop =
  | "not_transient"
  | "exhausted"
  | "cancelled"
  | "run_timeout";

/** Whether the turn runs again after `attempts` re-runs, the last ending in
 *  `failure`, and how long to wait first. */
export function nextDmTurnRetry(
  failure: DmTurnFailure,
  attempts: number,
  backoff: DmTurnBackoff = BACKOFF,
): { waitMs: number } | { stop: DmTurnRetryStop } {
  if (!isTransientRunFailure(failure)) return { stop: "not_transient" };
  if (attempts >= DM_TURN_MAX_ATTEMPTS) return { stop: "exhausted" };
  return {
    waitMs: exponentialBackoffWithJitter(
      backoff.capMs,
      backoff.baseMs,
      attempts,
      2,
      0.5,
    ),
  };
}

export const dmTurnRetryWorkflowId = (threadId: string, turnId: string) =>
  `dm-turn-retry:${threadId}:${turnId}`;

/** The gate `deliverToThread` started for the turn. */
const turnGateId = (threadId: string, turnId: string) =>
  `thread-run:${threadId}:${turnId}`;

/** A re-run's gate: on the thread's gate queue, under the turn's own id. */
const rerunGateId = (threadId: string, turnId: string, attempt: number) =>
  `${turnGateId(threadId, turnId)}:retry-${attempt}`;

interface DmTurnRetryRuntime {
  db: Kysely<Database>;
  /** Where a workflow is enqueued from inside a DBOS step. */
  systemDatabaseUrl: string;
  /** Tests only: the waits between re-runs. */
  backoff?: DmTurnBackoff;
  /** Tests only: what stands in for the thread gate. */
  rerun?: (ctx: ThreadGateContext, workflowID: string) => Promise<unknown>;
}

let runtime: DmTurnRetryRuntime | null = null;

/** Set at boot. Unset (scripts and tests that never boot the app), no turn
 *  is run again. */
export function setDmTurnRetryRuntime(rt: DmTurnRetryRuntime): void {
  runtime = rt;
}

function requireRuntime(): DmTurnRetryRuntime {
  if (!runtime) throw new Error("The DM turn retry runtime is not set");
  return runtime;
}

/** How the thread's last run failed; null when the thread isn't failed (the
 *  turn was answered, or a newer run is working). */
async function threadFailure(
  input: DmTurnRetryInput,
): Promise<DmTurnFailure | null> {
  return new TaskBoardStorage(requireRuntime().db).failedRunInfo(
    input.threadId,
    input.organizationId,
  );
}

/**
 * The gate request to run the turn again with, or null when it isn't to run
 * again: the thread is no longer Dex's DM, the turn's gate is gone, or the
 * thread has a newer turn, whose run answers the chat.
 */
async function turnToRerun(
  input: DmTurnRetryInput,
): Promise<ThreadGateContext | null> {
  const { db } = requireRuntime();
  const dexId = await dexUserId(db);
  if (!dexId || !(await dexDmChat(db, dexId, input.threadId))) return null;
  const gateId = turnGateId(input.threadId, input.turnId);
  const [gate] = await DBOS.listWorkflows({
    workflowIDs: [gateId],
    loadInput: true,
    loadOutput: false,
  });
  const ctx = gate?.input?.[0] as ThreadGateContext | undefined;
  if (!gate || !ctx?.request) return null;
  // A newer founder turn's gate; the worker's own runs on the thread (an
  // event, a replay) don't answer the founder.
  const newerTurns = `thread-run:${input.threadId}:chmsg-`;
  const since = await listWorkflowsByIdPrefix(newerTurns, {
    startTime: new Date(gate.createdAt).toISOString(),
    loadInput: false,
    loadOutput: false,
  });
  const newer = since.some(
    (w) =>
      w.workflowID !== gateId &&
      !w.workflowID.startsWith(`${gateId}:retry-`) &&
      w.createdAt > gate.createdAt,
  );
  if (newer) {
    console.log(
      `[channels] dm turn ${input.turnId} not run again: its thread ${input.threadId} went on to a newer turn`,
    );
    return null;
  }
  // The gate mints the re-run's own fence.
  const { runFenceToken: _fence, ...request } = ctx.request;
  return { ...ctx, request };
}

/** For the team: the founder is told nothing. */
function reportUnanswered(
  input: DmTurnRetryInput,
  reason: DmTurnRetryStop,
  attempts: number,
  failure: DmTurnFailure,
): void {
  console.error("[channels] dm turn unanswered", {
    organizationId: input.organizationId,
    threadId: input.threadId,
    turnId: input.turnId,
    reason,
    attempts,
    failureKind: failure.kind,
  });
}

async function dmTurnRetryWorkflowFn(input: DmTurnRetryInput): Promise<void> {
  let failure: DmTurnFailure | null =
    input.failure ??
    (await DBOS.runStep(() => threadFailure(input), {
      name: "dmTurnFailure",
    }));
  for (let attempts = 0; failure; attempts++) {
    const last: DmTurnFailure = failure;
    const stop = (reason: DmTurnRetryStop) =>
      DBOS.runStep(
        async () => reportUnanswered(input, reason, attempts, last),
        {
          name: "dmTurnUnanswered",
        },
      );
    const next = nextDmTurnRetry(last, attempts, runtime?.backoff);
    if ("stop" in next) return stop(next.stop);
    await DBOS.sleep(next.waitMs);
    const ctx = await DBOS.runStep(() => turnToRerun(input), {
      name: "dmTurnToRerun",
    });
    if (!ctx) return;
    const gateId = rerunGateId(input.threadId, input.turnId, attempts + 1);
    const rerun = runtime?.rerun ?? enqueueRerun;
    await rerun(ctx, gateId);
    try {
      const ended = await DBOS.getResult(gateId, {
        timeoutSeconds: RUN_WAIT_S,
      });
      if (ended === null) return stop("run_timeout");
      failure = await DBOS.runStep(() => threadFailure(input), {
        name: "dmTurnRerunEnded",
      });
    } catch (err) {
      if (err instanceof DBOSErrors.DBOSAwaitedWorkflowCancelledError) {
        return stop("cancelled");
      }
      // The re-run failed before it started (`trackMessageFailed`).
      failure = {
        kind: "error",
        errorText: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

function enqueueRerun(ctx: ThreadGateContext, workflowID: string) {
  return enqueueThreadRun(ctx, { workflowID });
}

const WORKFLOW_NAME = "dmTurnRetryWorkflow";
let registered: typeof dmTurnRetryWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerDmTurnRetryWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(dmTurnRetryWorkflowFn, {
    name: WORKFLOW_NAME,
  });
}

/**
 * Run a failed turn of Dex's DM automation again, once per turn whoever asks
 * (`dmTurnRetryWorkflowId`). Asked from a run's terminal hook, inside a DBOS
 * step, where the in-process API refuses to start a workflow: the queue row
 * is written through a client there.
 */
export async function retryDmTurn(input: DmTurnRetryInput): Promise<void> {
  const rt = runtime;
  if (!rt || !registered) return;
  const workflowID = dmTurnRetryWorkflowId(input.threadId, input.turnId);
  if (!DBOS.isWithinWorkflow()) {
    await DBOS.startWorkflow(registered, {
      workflowID,
      queueName: DM_TURN_RETRIES_QUEUE,
    })(input);
    return;
  }
  const client = await DBOSClient.create({
    systemDatabaseUrl: rt.systemDatabaseUrl,
    systemDatabaseSchemaName: "dbos",
    systemDatabasePoolSize: 1,
  });
  try {
    await client.enqueue<typeof dmTurnRetryWorkflowFn>(
      {
        workflowName: WORKFLOW_NAME,
        queueName: DM_TURN_RETRIES_QUEUE,
        workflowID,
      },
      input,
    );
  } finally {
    await client.destroy();
  }
}
