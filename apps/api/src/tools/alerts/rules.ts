import { z } from "zod";
import {
  ORDER_MONITOR_ALERT_SOURCE,
  memoryThresholdsInOrder,
  SITE_TRAFFIC_ALERT_SOURCE,
  SITE_TRAFFIC_DEFAULT_THRESHOLDS,
  SITE_TRAFFIC_RULES,
  WORKER_MEMORY_ALERT_SOURCE,
  WORKER_MEMORY_DEFAULT_THRESHOLDS,
  WORKER_MEMORY_RULES,
  type WorkerMemoryRule,
} from "@decocms/shared/alerts";
import {
  ORDER_MONITOR_DEFAULT_THRESHOLDS,
  ORDER_MONITOR_RULES,
} from "@decocms/shared/order-monitor";
import { defineTool } from "@/core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "@/core/studio-context";
import { loadThresholds } from "@/monitoring/order-alerts";
import { loadTrafficThresholds } from "@/monitoring/traffic-alerts";
import { loadWorkerMemoryThresholds } from "@/monitoring/worker-memory-alerts";
import { getSettings } from "@/settings";

const RULES = [
  ...ORDER_MONITOR_RULES,
  ...SITE_TRAFFIC_RULES,
  ...WORKER_MEMORY_RULES,
] as const;
type AlertRuleName = (typeof RULES)[number];
const isTraffic = (rule: AlertRuleName) =>
  (SITE_TRAFFIC_RULES as readonly string[]).includes(rule);
/** Memory rules whose threshold is an absolute overflow count, not a share or a multiple. */
const isCount = (rule: AlertRuleName) =>
  (WORKER_MEMORY_RULES as readonly string[]).includes(rule);
/** Rules whose threshold is a share of expected; spikes are multiples of it, counts absolute. */
const isDrop = (rule: AlertRuleName) =>
  rule === "orders_drop" || rule === "card_failures" || isTraffic(rule);

function sourceOf(rule: AlertRuleName): string {
  if (isTraffic(rule)) return SITE_TRAFFIC_ALERT_SOURCE;
  if (isCount(rule)) return WORKER_MEMORY_ALERT_SOURCE;
  return ORDER_MONITOR_ALERT_SOURCE;
}

/**
 * The memory rules alert only once the memory sweep runs: listed with the
 * flag off, a rule would read as watched while nothing ever fires.
 */
const memoryRulesShown = () => getSettings().workerMemoryMonitorEnabled;

/**
 * Null when saving `threshold` on a memory rule keeps the warning below the
 * critical, judged against the other rule's saved (or default) threshold;
 * else why not.
 */
export function memoryOrderError(
  rule: WorkerMemoryRule,
  threshold: number,
  saved: Record<WorkerMemoryRule, { threshold: number }>,
): string | null {
  const next = {
    memory_overflow: saved.memory_overflow.threshold,
    memory_overflow_critical: saved.memory_overflow_critical.threshold,
    [rule]: threshold,
  };
  return memoryThresholdsInOrder(next)
    ? null
    : `memory_overflow's threshold (${next.memory_overflow}) must stay below memory_overflow_critical's (${next.memory_overflow_critical})`;
}

const ThresholdSchema = z.object({
  threshold: z.number(),
  minVolume: z.number(),
});

export const ALERT_RULES_LIST = defineTool({
  name: "ALERT_RULES_LIST",
  description:
    "List the alert rules and the thresholds the organization alerts at. orders_drop: alerts when an hour brings less than `threshold` % of the expected orders, once at least `minVolume` orders were expected. cancel_spike / denied_spike: alerts at `threshold` times the expected cancellations or payment denials in an hour, and at least `minVolume` of them. checkout_failures: the same, for orders the store's VTEX left incomplete (checkouts that failed at creation or never finished). card_failures: alerts when, of the customers who paid by card in 45 minutes, less than `threshold` % had an order not declined (canceled within 15 minutes), once at least `minVolume` customers tried; VTEX stores only. visitors_drop / pageviews_drop: alerts when a site's hour brings less than `threshold` % of its expected visitors or pageviews, once at least `minVolume` were expected. memory_overflow / memory_overflow_critical: alerts when a site's hour brings at least `threshold` Worker memory overflows (`exceededMemory`), judged once the site served at least `minVolume` requests; here `threshold` is an absolute count, not a share or a multiple. The memory rules are listed only while the deployment's memory monitor is on.",
  annotations: {
    title: "List Alert Rules",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  outputSchema: z.object({
    rules: z.array(
      ThresholdSchema.extend({
        source: z.string(),
        rule: z.enum(RULES),
        defaults: ThresholdSchema,
      }),
    ),
  }),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const org = requireOrganization(ctx);
    const showMemory = memoryRulesShown();
    const [orders, traffic, memory] = await Promise.all([
      loadThresholds(ctx.storage.alerts, org.id),
      loadTrafficThresholds(ctx.storage.alerts, org.id),
      showMemory
        ? loadWorkerMemoryThresholds(ctx.storage.alerts, org.id)
        : null,
    ]);
    return {
      rules: [
        ...ORDER_MONITOR_RULES.map((rule) => ({
          source: ORDER_MONITOR_ALERT_SOURCE,
          rule,
          ...orders[rule],
          defaults: ORDER_MONITOR_DEFAULT_THRESHOLDS[rule],
        })),
        ...SITE_TRAFFIC_RULES.map((rule) => ({
          source: SITE_TRAFFIC_ALERT_SOURCE,
          rule,
          ...traffic[rule],
          defaults: SITE_TRAFFIC_DEFAULT_THRESHOLDS[rule],
        })),
        ...(memory
          ? WORKER_MEMORY_RULES.map((rule) => ({
              source: WORKER_MEMORY_ALERT_SOURCE,
              rule,
              ...memory[rule],
              defaults: WORKER_MEMORY_DEFAULT_THRESHOLDS[rule],
            }))
          : []),
      ],
    };
  },
});

export const ALERT_RULE_UPDATE = defineTool({
  name: "ALERT_RULE_UPDATE",
  description:
    "Set the thresholds an alert rule alerts at for the organization (see ALERT_RULES_LIST for what each means). A drop rule's `threshold` (orders_drop, card_failures, visitors_drop, pageviews_drop) is a percentage of expected (1–99); a spike's is a multiple of expected (above 1); a memory rule's (memory_overflow, memory_overflow_critical) is an absolute overflow count (1 or more), and memory_overflow's must stay below memory_overflow_critical's. The monitor applies them from its next check, every 5 minutes.",
  annotations: {
    title: "Update Alert Rule",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z
    .object({
      rule: z.enum(RULES),
      threshold: z.number().positive().max(1000),
      minVolume: z.number().min(0).max(100_000),
    })
    .refine(
      (r) =>
        isDrop(r.rule)
          ? r.threshold >= 1 && r.threshold <= 99
          : isCount(r.rule)
            ? r.threshold >= 1
            : r.threshold > 1,
      {
        message:
          "a drop rule's threshold is a percentage from 1 to 99; a spike's is a multiple above 1; a memory rule's is a count of 1 or more",
        path: ["threshold"],
      },
    ),
  outputSchema: z.object({ rule: z.enum(RULES) }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const org = requireOrganization(ctx);
    if (isCount(input.rule)) {
      const error = memoryOrderError(
        input.rule as WorkerMemoryRule,
        input.threshold,
        await loadWorkerMemoryThresholds(ctx.storage.alerts, org.id),
      );
      if (error) throw new Error(error);
    }
    await ctx.storage.alerts.setRuleSetting(
      org.id,
      {
        source: sourceOf(input.rule),
        rule: input.rule,
        threshold: input.threshold,
        minVolume: input.minVolume,
      },
      getUserId(ctx)!,
    );
    return { rule: input.rule };
  },
});
