/** Waits of workflows that must not hold a shutdown. */

import { DBOS, Error as DBOSError } from "@dbos-inc/dbos-sdk";

let stopping = false;
/** Ends each wait in `pause`. */
const waiting = new Set<() => void>();

/**
 * The process is shutting down (`markShuttingDown`). `DBOS.shutdown()` waits
 * for every running workflow (dbos-sdk 4.21.6: `DBOSExecutor.destroy` →
 * `awaitRunningWorkflows`) and a `DBOS.sleep` doesn't wake for it, so a run
 * retrying would hold shutdown for up to an hour. Instead its wait ends, and
 * it leaves (`leaveIfStopping`).
 */
export function stopPausedRuns(stop = true): void {
  stopping = stop;
  if (stop) for (const wake of waiting) wake();
}

/**
 * Leave the run as it is, PENDING on this executor: DBOS records nothing
 * for a run that throws its own `DBOSWorkflowCancelledError`. The shutdown's
 * hand-off re-enqueues it for a live pod, which replays it from its last
 * step (`handOffInFlightWorkflows`, index.ts).
 */
export function leaveIfStopping(): void {
  if (stopping)
    throw new DBOSError.DBOSWorkflowCancelledError(DBOS.workflowID ?? "");
}

export async function pause(ms: number): Promise<void> {
  leaveIfStopping();
  const stopped = Promise.withResolvers<void>();
  waiting.add(stopped.resolve);
  await Promise.race([DBOS.sleep(ms), stopped.promise]).finally(() =>
    waiting.delete(stopped.resolve),
  );
  leaveIfStopping();
}
