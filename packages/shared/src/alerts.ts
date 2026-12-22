/** Org-scoped SSE event: an alert opened or was acked. `subject` is the alert id. */
export const ALERTS_UPDATED_EVENT = "alerts.updated";

/** The order monitor's alerts: `subject_id` is the store's ingest connection, `rule` an order-monitor rule. */
export const ORDER_MONITOR_ALERT_SOURCE = "order_monitor";

/** Site traffic's alerts: `subject_id` is the Deco Analytics site id. */
export const SITE_TRAFFIC_ALERT_SOURCE = "site_traffic";

export const SITE_TRAFFIC_RULES = ["visitors_drop", "pageviews_drop"] as const;
export type SiteTrafficRule = (typeof SITE_TRAFFIC_RULES)[number];

/** A drop rule's thresholds: alert when the hour brings less than `threshold` % of expected, judged once `minVolume` were expected. */
export type SiteTrafficThresholds = Record<
  SiteTrafficRule,
  { threshold: number; minVolume: number }
>;

export const SITE_TRAFFIC_DEFAULT_THRESHOLDS: SiteTrafficThresholds = {
  visitors_drop: { threshold: 30, minVolume: 100 },
  pageviews_drop: { threshold: 30, minVolume: 300 },
};

/** Worker memory alerts: `subject_id` is the Deco Analytics site id, as traffic's. */
export const WORKER_MEMORY_ALERT_SOURCE = "worker_memory";

export const WORKER_MEMORY_RULES = [
  "memory_overflow",
  "memory_overflow_critical",
] as const;
export type WorkerMemoryRule = (typeof WORKER_MEMORY_RULES)[number];

/**
 * A memory rule's thresholds: alert when the hour brings at least `threshold`
 * memory overflows (`exceededMemory`) on a site, judged once the site served
 * at least `minVolume` requests in that hour — so a near-idle site's handful of
 * overflows never alerts. The threshold is an absolute count, not a share or a
 * multiple of an expected value, since a site has no "expected" overflows.
 */
export type WorkerMemoryThresholds = Record<
  WorkerMemoryRule,
  { threshold: number; minVolume: number }
>;

export const WORKER_MEMORY_DEFAULT_THRESHOLDS: WorkerMemoryThresholds = {
  // Warning: memory starting to kill requests. ~R2 in the proposal.
  memory_overflow: { threshold: 20, minVolume: 1000 },
  // Critical: a site being taken down by memory. ~R1 in the proposal.
  memory_overflow_critical: { threshold: 50, minVolume: 1000 },
};

/**
 * Whether the memory thresholds keep the warning below the critical: at or
 * above it the warning could never fire before the critical does.
 */
export function memoryThresholdsInOrder(
  t: Record<WorkerMemoryRule, number>,
): boolean {
  return t.memory_overflow < t.memory_overflow_critical;
}

/**
 * The memory rules' changes in an order where each save, checked against the
 * other rule's saved threshold, keeps the pair in order: the warning first
 * when its new value is below the saved critical, else the critical first.
 * Other rules keep their place, ahead of the memory ones.
 */
export function memorySaveOrder<C extends { rule: string; threshold: number }>(
  changes: readonly C[],
  saved: Record<WorkerMemoryRule, number>,
): C[] {
  const isMemory = (c: C) =>
    (WORKER_MEMORY_RULES as readonly string[]).includes(c.rule);
  const warning = changes.find((c) => c.rule === "memory_overflow");
  const warningFirst =
    !warning || warning.threshold < saved.memory_overflow_critical;
  const memory = changes
    .filter(isMemory)
    .sort(
      (a, b) =>
        (a.rule === "memory_overflow" ? 0 : 1) -
        (b.rule === "memory_overflow" ? 0 : 1),
    );
  if (!warningFirst) memory.reverse();
  return [...changes.filter((c) => !isMemory(c)), ...memory];
}

export type AlertSeverity = "critical" | "warning";

/**
 * How bad an alert is, by its rule: a rule about money not coming in (orders
 * falling, payments or checkouts failing) is critical; traffic and
 * cancellations are a warning to look at.
 */
export function alertSeverity(rule: string): AlertSeverity {
  switch (rule) {
    case "orders_drop":
    case "card_failures":
    case "checkout_failures":
    case "denied_spike":
    case "memory_overflow_critical":
      return "critical";
    default:
      return "warning";
  }
}
