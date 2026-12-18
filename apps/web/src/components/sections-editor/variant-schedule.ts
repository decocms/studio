import { formatCampaignWindow, formatDateRange } from "./format-matcher";
import {
  experimentStatus,
  type ExperimentStatus,
  type NamedRuleValues,
} from "./named-rules";

/**
 * Where a dated variant stands against the current time. `overridden`: its
 * dates are running, but an earlier variant that is also running wins, so
 * visitors don't see it; the editor shows it no status.
 */
export type ScheduleStatus = "live" | "upcoming" | "ended" | "overridden";

/** A variant that shows only between dates: a campaign, or a date rule. */
export interface DatedVariantSchedule {
  kind: "dated";
  /** The campaign's name; null for a rule that holds its own dates. */
  name: string | null;
  /** The dates as the editor shows them; null when the campaign has none. */
  dates: string | null;
  status: ScheduleStatus;
}

/** A variant that shows to a share of visitors: a v8 A/B test. */
export interface ExperimentVariantSchedule {
  kind: "experiment";
  name: string;
  /** Whole percentage of visitors in the test, as the experiments block holds it. */
  share: number;
  status: ExperimentStatus;
}

/**
 * When a variant shows, beyond its rule's label: its dates or its test's
 * share, and where that stands now.
 */
export type VariantSchedule = DatedVariantSchedule | ExperimentVariantSchedule;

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
      kind: "dated",
      name,
      dates: formatCampaignWindow(window),
      status: windowStatus(toTime(window.start), toTime(window.end), now, true),
    };
  }

  if (v8 && rt === "experiment") {
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    if (!name || !Object.hasOwn(named.experiments, name)) return null;
    const share = named.experiments[name]!;
    return { kind: "experiment", name, share, status: experimentStatus(share) };
  }

  if (DATE_RULE_TYPES.has(rt) || (v8 && rt === "date")) {
    const start = toTime(rule.start);
    const end = toTime(rule.end);
    if (start === null && end === null) return null;
    return {
      kind: "dated",
      name: null,
      dates: formatDateRange(rule),
      status: windowStatus(start, end, now, false),
    };
  }

  return null;
}

/**
 * The schedules as visitors see them: the runtime takes the first variant
 * that matches, so once a dated variant is running every later dated one
 * that is also running (e.g. a stack of "from <date>" rules with no end) is
 * `overridden`, not live. Only a dated variant overrides: a test or a rule
 * without a schedule (device, location…) may not match everyone.
 */
export function resolveScheduleOverlaps(
  schedules: ReadonlyArray<VariantSchedule | null>,
): Array<VariantSchedule | null> {
  let liveSeen = false;
  return schedules.map((schedule) => {
    if (schedule?.kind !== "dated" || schedule.status !== "live") {
      return schedule;
    }
    if (!liveSeen) {
      liveSeen = true;
      return schedule;
    }
    return { ...schedule, status: "overridden" };
  });
}

/**
 * The variant to open a page on: the first dated one running now (the
 * runtime takes the first variant that matches, so an earlier running one
 * wins an overlap). A running A/B test doesn't count: only part of the
 * visitors see it. Null when no dated variant is running.
 */
export function liveScheduledVariantIndex(
  schedules: ReadonlyArray<VariantSchedule | null>,
): number | null {
  const index = schedules.findIndex(
    (s) => s?.kind === "dated" && s.status === "live",
  );
  return index === -1 ? null : index;
}
