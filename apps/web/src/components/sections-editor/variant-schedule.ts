import { formatCampaignWindow, formatDateRange } from "./format-matcher";
import type { NamedRuleValues } from "./named-rules";

/** Where a dated variant stands against the current time. */
export type ScheduleStatus = "live" | "upcoming" | "ended";

/** A variant that shows only between dates: a campaign, or a date rule. */
export interface VariantSchedule {
  /** The campaign's name; null for a rule that holds its own dates. */
  name: string | null;
  /** The dates as the editor shows them; null when the campaign has none. */
  dates: string | null;
  status: ScheduleStatus;
}

const DATE_RULE_TYPES = new Set([
  "website/matchers/date.ts",
  "$live/matchers/MatchDate.ts",
]);

const toTime = (value: unknown): number | null => {
  if (typeof value !== "string" || !value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
};

function windowStatus(
  start: number | null,
  end: number | null,
  now: number,
  /** A campaign's `end` is exclusive; a date rule's is the last instant shown. */
  endExclusive: boolean,
): ScheduleStatus {
  if (start !== null && now < start) return "upcoming";
  if (end !== null && (endExclusive ? now >= end : now > end)) return "ended";
  return "live";
}

/**
 * The schedule of a variant's rule (already resolved from a saved block), or
 * null when the rule doesn't depend on dates. A campaign missing from the
 * site's campaigns has no schedule: it never shows.
 */
export function variantSchedule(
  rule: Record<string, unknown> | undefined,
  named: NamedRuleValues,
  /** A Blocks v8 site; on v7 the short names are saved blocks' keys. */
  v8: boolean,
  now: number,
): VariantSchedule | null {
  const rt = typeof rule?.__resolveType === "string" ? rule.__resolveType : "";
  if (!rule || !rt) return null;

  if (v8 && rt === "campaign") {
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    if (!name || !Object.hasOwn(named.campaigns, name)) return null;
    const window = named.campaigns[name]!;
    return {
      name,
      dates: formatCampaignWindow(window),
      status: windowStatus(toTime(window.start), toTime(window.end), now, true),
    };
  }

  if (DATE_RULE_TYPES.has(rt) || (v8 && rt === "date")) {
    const start = toTime(rule.start);
    const end = toTime(rule.end);
    if (start === null && end === null) return null;
    return {
      name: null,
      dates: formatDateRange(rule),
      status: windowStatus(start, end, now, false),
    };
  }

  return null;
}

/**
 * The variant to open a page on: the first one whose schedule is running now
 * (the runtime takes the first variant that matches, so an earlier running
 * one wins an overlap). Null when none is scheduled and running.
 */
export function liveScheduledVariantIndex(
  schedules: ReadonlyArray<VariantSchedule | null>,
): number | null {
  const index = schedules.findIndex((s) => s?.status === "live");
  return index === -1 ? null : index;
}
