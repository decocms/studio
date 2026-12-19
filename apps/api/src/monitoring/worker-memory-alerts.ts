/**
 * What a worker memory alert says, and the org's thresholds for the memory
 * rules. The sweep that opens the alert lives in `dbos-memory-monitor.ts`.
 */

import {
  WORKER_MEMORY_ALERT_SOURCE,
  WORKER_MEMORY_DEFAULT_THRESHOLDS,
  type WorkerMemoryRule,
  WORKER_MEMORY_RULES,
  type WorkerMemoryThresholds,
} from "@decocms/shared/alerts";
import type { AlertStorage } from "@/storage/alerts";

/** One site's judged hour: its overflow count and the requests it served. */
export interface MemoryVerdict {
  /** The clock hour (0–23) in the org's timezone, for the title. */
  hour: number;
  overflows: number;
  requests: number;
}

const pad = (n: number) => String(n).padStart(2, "0");
const round = (n: number) => Math.round(n).toLocaleString("en-US");

export function memoryAlertTitle(
  rule: WorkerMemoryRule,
  site: string,
  v: MemoryVerdict,
): string {
  const kind = rule === "memory_overflow_critical" ? "critical" : "";
  return `${round(v.overflows)} ${kind} memory overflows on ${site} since ${pad(v.hour)}:00`.replace(
    "  ",
    " ",
  );
}

export function memoryAlertBody(v: MemoryVerdict): string {
  return `${round(v.overflows)} memory overflows between ${pad(v.hour)}:00 and ${pad((v.hour + 1) % 24)}:00, over ${round(v.requests)} requests.`;
}

/**
 * The Monitor on the local day of the judged hour. Without the day the link
 * opens on today, where an alert from the small hours is gone by morning.
 */
export function memoryAlertLink(
  orgSlug: string,
  hourStart: Date,
  timezone: string,
): string {
  // en-CA formats as YYYY-MM-DD, the Monitor's `date`.
  const date = hourStart.toLocaleDateString("en-CA", { timeZone: timezone });
  return `/${encodeURIComponent(orgSlug)}/monitoring?${new URLSearchParams({ date })}`;
}

/** The org's thresholds for the memory rules, the defaults for any it never set. */
export async function loadWorkerMemoryThresholds(
  alerts: AlertStorage,
  organizationId: string,
): Promise<WorkerMemoryThresholds> {
  const own = new Map(
    (
      await alerts.listRuleSettings(organizationId, WORKER_MEMORY_ALERT_SOURCE)
    ).map((s) => [s.rule, s]),
  );
  return Object.fromEntries(
    WORKER_MEMORY_RULES.map((rule) => {
      const set = own.get(rule);
      return [
        rule,
        set
          ? { threshold: set.threshold, minVolume: set.minVolume }
          : WORKER_MEMORY_DEFAULT_THRESHOLDS[rule],
      ];
    }),
  ) as WorkerMemoryThresholds;
}
