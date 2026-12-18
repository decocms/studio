import { formatCampaignWindow, formatDateRange } from "./format-matcher";
import {
  experimentStatus,
  type ExperimentStatus,
  type NamedRuleValues,
} from "./named-rules";
import { isAlwaysMatcherResolveType } from "./section-types";

/**
 * Where a dated variant stands against the current time. `overridden`: an
 * earlier variant that runs over its whole remaining window wins, so visitors
 * never see it; the editor shows it no status.
 */
export type ScheduleStatus = "live" | "upcoming" | "ended" | "overridden";

/** A variant that shows only between dates: a campaign, or a date rule. */
export interface DatedVariantSchedule {
  kind: "dated";
  /** The campaign's name; null for a rule that holds its own dates. */
  name: string | null;
  /** The dates as the editor shows them; null when the campaign has none. */
  dates: string | null;
  /** When it stops showing, in ms; null when it never ends. */
  end: number | null;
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

/** An ISO 8601 date-time with its offset (`Z` or `±hh:mm`). */
const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A bound in ms: `undefined` when absent or empty (open), `null` when the
 * runtime can't read it, so the window never runs.
 */
type Bound = number | undefined | null;

/**
 * A campaign bound, read as Blocks v8 reads it (`campaignTime`): only an
 * ISO 8601 date-time with an offset, on a day the calendar has.
 */
function campaignBound(value: unknown): Bound {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const match = ISO_WITH_OFFSET.exec(value);
  if (!match) return null;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  if (day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** A v7 date rule bound: anything `new Date` reads; the rest never matches. */
function dateRuleBound(value: unknown): Bound {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * A campaign runs over `[start, end)`; a v7 date rule only strictly between
 * its bounds (`now > start && now < end`).
 */
function windowStatus(
  start: number | undefined,
  end: number | undefined,
  now: number,
  startInclusive: boolean,
): ScheduleStatus {
  if (start !== undefined && (startInclusive ? now < start : now <= start)) {
    return "upcoming";
  }
  if (end !== undefined && now >= end) return "ended";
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
    const start = campaignBound(window.start);
    const end = campaignBound(window.end);
    // The runtime never runs a campaign with a bound it can't read.
    if (start === null || end === null) return null;
    return {
      kind: "dated",
      name,
      dates: formatCampaignWindow(window),
      end: end ?? null,
      status: windowStatus(start, end, now, true),
    };
  }

  if (v8 && rt === "experiment") {
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    if (!name || !Object.hasOwn(named.experiments, name)) return null;
    const share = named.experiments[name]!;
    return { kind: "experiment", name, share, status: experimentStatus(share) };
  }

  // Blocks v8 has no inline `date` rule (only campaigns): it never runs.
  if (DATE_RULE_TYPES.has(rt)) {
    const start = dateRuleBound(rule.start);
    const end = dateRuleBound(rule.end);
    // An unreadable bound never matches; no bounds at all always does.
    if (start === null || end === null) return null;
    if (start === undefined && end === undefined) return null;
    return {
      kind: "dated",
      name: null,
      dates: formatDateRange(rule),
      end: end ?? null,
      status: windowStatus(start, end, now, false),
    };
  }

  return null;
}

/**
 * The schedules as visitors see them. The runtime serves the first variant
 * whose rule matches, so a later dated variant is `overridden` when an
 * earlier one covers the rest of its window: an `always` rule, or a running
 * dated variant that ends no sooner (e.g. a "from <date>" rule with no end
 * covers every dated variant below it, scheduled ones too). A running one
 * that outlasts the variant above reads `upcoming`: it shows once that one
 * ends. A test or a rule
 * without a schedule (device, location…) may not match everyone, so it
 * covers nothing.
 */
export function resolveScheduleOverlaps(
  schedules: ReadonlyArray<VariantSchedule | null>,
  /** Each variant's effective rule, in the same order. */
  rules: ReadonlyArray<Record<string, unknown> | undefined>,
  /** A Blocks v8 site, where `always` is also a short name. */
  v8: boolean,
): Array<VariantSchedule | null> {
  /** Until when what's above runs for everyone; Infinity = forever. */
  let coveredUntil = -Infinity;
  return schedules.map((schedule, index) => {
    if (isAlwaysMatcherResolveType(rules[index]?.__resolveType, v8)) {
      coveredUntil = Infinity;
      return schedule;
    }
    if (schedule?.kind !== "dated" || schedule.status === "ended") {
      return schedule;
    }
    const end = schedule.end ?? Infinity;
    if (end <= coveredUntil) return { ...schedule, status: "overridden" };
    if (schedule.status !== "live") return schedule;
    // Running, but one above wins until it ends: it shows after that.
    const coveredNow = coveredUntil > -Infinity;
    coveredUntil = Math.max(coveredUntil, end);
    return coveredNow ? { ...schedule, status: "upcoming" } : schedule;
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
