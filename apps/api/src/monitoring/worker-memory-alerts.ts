/**
 * The org's thresholds for the worker memory rules. The alert's title and body
 * and the sweep that opens it live with the memory monitor (a later PR); this
 * is the piece the rule tool reads to list and set the thresholds.
 */

import {
  WORKER_MEMORY_ALERT_SOURCE,
  WORKER_MEMORY_DEFAULT_THRESHOLDS,
  WORKER_MEMORY_RULES,
  type WorkerMemoryThresholds,
} from "@decocms/shared/alerts";
import type { AlertStorage } from "@/storage/alerts";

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
