/**
 * One-off cron triggers: an automation that runs once, at a date and time.
 *
 * Stored as an ordinary cron trigger, so the DBOS schedule, the reconciler
 * and `next_run_at` all work unchanged. The expression pins minute, hour,
 * day and month in UTC, and `params.run_at` marks it as one-off: the fire
 * removes the trigger and its schedule (`dbos-workflow.ts`,
 * updateTriggerTimingStep) instead of letting it come back next year.
 */

/** The `params` key that makes a cron trigger run once. */
export const ONE_OFF_PARAM = "run_at";

/** How far ahead a one-off may be set: the expression repeats yearly. */
export const ONE_OFF_MAX_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

/** The cron expression (UTC) that fires at `runAt`'s minute. */
export function oneOffCron(runAt: Date): string {
  return [
    runAt.getUTCMinutes(),
    runAt.getUTCHours(),
    runAt.getUTCDate(),
    runAt.getUTCMonth() + 1,
    "*",
  ].join(" ");
}

/**
 * The minute a one-off runs at, from the caller's `run_at` (ISO 8601 with
 * a time zone), or why it can't: unparseable, not ahead of `now`, or more
 * than a year ahead.
 */
export function parseOneOffRunAt(
  value: string,
  now: Date,
): { runAt: Date } | { error: string } {
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) {
    return {
      error: "run_at needs a time zone, e.g. 2026-12-24T09:00:00-03:00",
    };
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return { error: `run_at is not a date: ${value}` };
  }
  const runAt = new Date(parsed);
  runAt.setUTCSeconds(0, 0);
  if (runAt.getTime() <= now.getTime()) {
    return { error: "run_at must be in the future" };
  }
  if (runAt.getTime() - now.getTime() > ONE_OFF_MAX_AHEAD_MS) {
    return { error: "run_at can be at most a year ahead" };
  }
  return { runAt };
}

/** Whether a trigger's stored `params` (a JSON string) mark it one-off. */
export function isOneOffTrigger(params: string | null | undefined): boolean {
  if (!params) return false;
  try {
    const parsed = JSON.parse(params) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>)[ONE_OFF_PARAM] === "string"
    );
  } catch {
    return false;
  }
}
