/**
 * Pageview coverage: a site whose requests carry on as usual while its
 * pageviews fall to about zero has lost its tracking script, not its visitors.
 * It happens on a stack migration that ships without the analytics tag, and
 * nothing else notices: the drop rules of `traffic-rules.ts` only watch sites
 * that already report to Deco Analytics.
 *
 * Judged once a day, per legacy site, on the usage the infra billing reads:
 * the day's pageviews per request against the same ratio over the days before.
 */

export interface CoverageDay {
  /** "YYYY-MM-DD" (UTC). */
  date: string;
  requests: number;
  pageviews: number;
}

export interface CoverageThresholds {
  /** Days before the judged one that make the baseline. */
  baselineDays: number;
  /** Fewest baseline days with requests to judge at all. */
  minBaselineDays: number;
  /** Fewest requests on the judged day: below it a site is too small to tell. */
  minRequests: number;
  /** Fewest median daily pageviews in the baseline: the site must have been tracked. */
  minBaselinePageviews: number;
  /** Alert when the day's pageviews per request fall below this share of the baseline's. */
  maxRatioShare: number;
  /** The judged day's requests must sit in [low, high] times the baseline's median. */
  requestsBand: readonly [number, number];
}

export const PAGEVIEW_COVERAGE_DEFAULTS: CoverageThresholds = {
  baselineDays: 14,
  minBaselineDays: 7,
  minRequests: 50_000,
  minBaselinePageviews: 500,
  maxRatioShare: 0.1,
  requestsBand: [0.5, 3],
};

/** A judged day. */
export interface CoverageReading {
  status: "alert" | "ok";
  requests: number;
  pageviews: number;
  /** Pageviews per request on the judged day. */
  ratio: number;
  baselineRatio: number;
  baselineRequests: number;
  baselinePageviews: number;
}

export type CoverageVerdict =
  | CoverageReading
  | {
      status: "skip";
      reason:
        | "no-day"
        | "short-baseline"
        | "untracked-baseline"
        | "low-volume"
        | "requests-out-of-band";
    };

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Judges `date` against the `baselineDays` before it. Days missing from `days`
 * count as no data, not as zero traffic: only days with requests enter the
 * baseline.
 */
export function judgePageviewCoverage(
  days: readonly CoverageDay[],
  date: string,
  t: CoverageThresholds = PAGEVIEW_COVERAGE_DEFAULTS,
): CoverageVerdict {
  const day = days.find((d) => d.date === date);
  if (!day) return { status: "skip", reason: "no-day" };

  const baseline = days.filter(
    (d) =>
      d.date < date &&
      d.date >= shiftDate(date, -t.baselineDays) &&
      d.requests > 0,
  );
  if (baseline.length < t.minBaselineDays) {
    return { status: "skip", reason: "short-baseline" };
  }

  const baselinePageviews = median(baseline.map((d) => d.pageviews));
  if (baselinePageviews < t.minBaselinePageviews) {
    return { status: "skip", reason: "untracked-baseline" };
  }
  if (day.requests < t.minRequests) {
    return { status: "skip", reason: "low-volume" };
  }
  const baselineRequests = median(baseline.map((d) => d.requests));
  if (
    day.requests < baselineRequests * t.requestsBand[0] ||
    day.requests > baselineRequests * t.requestsBand[1]
  ) {
    return { status: "skip", reason: "requests-out-of-band" };
  }

  const sum = (k: "requests" | "pageviews") =>
    baseline.reduce((acc, d) => acc + d[k], 0);
  const baselineRatio = sum("pageviews") / sum("requests");
  const ratio = day.pageviews / day.requests;
  return {
    status: ratio < baselineRatio * t.maxRatioShare ? "alert" : "ok",
    requests: day.requests,
    pageviews: day.pageviews,
    ratio,
    baselineRatio,
    baselineRequests,
    baselinePageviews,
  };
}

/** "YYYY-MM-DD" moved by `days` (UTC). */
export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Fewest judged sites before a fleet-wide pattern can be told apart. */
const FLEET_MIN_JUDGED = 5;
/** Share of judged sites alerting at once that points at the source, not the sites. */
const FLEET_MAX_ALERT_SHARE = 0.3;

/**
 * True when so many sites lose pageviews on the same day that the pageview
 * source itself failed, as one outage of the collector shows up on every site
 * at once. A real lost tag is one site at a time, so that day alerts nobody.
 */
export function isFleetWideDrop(verdicts: readonly CoverageVerdict[]): boolean {
  const judged = verdicts.filter((v) => v.status !== "skip");
  if (judged.length < FLEET_MIN_JUDGED) return false;
  const alerting = judged.filter((v) => v.status === "alert").length;
  return alerting / judged.length > FLEET_MAX_ALERT_SHARE;
}

export interface CoverageAlert {
  site: string;
  verdict: CoverageReading;
}

/**
 * The sites to alert for on `date`: those crossing into `alert` that day, not
 * every day they stay there, so an outage alerts once and an ack holds. A day
 * that drops across the fleet alerts nobody (`isFleetWideDrop`), and does not
 * count as the day before a crossing either, so a site that lost its tag on
 * such a day still alerts the next.
 */
export function coverageAlerts(
  sites: ReadonlyMap<string, readonly CoverageDay[]>,
  date: string,
  t: CoverageThresholds = PAGEVIEW_COVERAGE_DEFAULTS,
): { fleetWide: boolean; alerts: CoverageAlert[] } {
  const previous = shiftDate(date, -1);
  const judged = [...sites].map(([site, days]) => ({
    site,
    now: judgePageviewCoverage(days, date, t),
    before: judgePageviewCoverage(days, previous, t),
  }));
  if (isFleetWideDrop(judged.map((j) => j.now))) {
    return { fleetWide: true, alerts: [] };
  }
  const previousFleetWide = isFleetWideDrop(judged.map((j) => j.before));
  const alerts: CoverageAlert[] = [];
  for (const { site, now, before } of judged) {
    if (now.status !== "alert") continue;
    if (before.status === "alert" && !previousFleetWide) continue;
    alerts.push({ site, verdict: now });
  }
  return { fleetWide: false, alerts };
}
