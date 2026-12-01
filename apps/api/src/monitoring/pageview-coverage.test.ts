import { describe, expect, it } from "bun:test";
import {
  type CoverageDay,
  coverageAlerts,
  isFleetWideDrop,
  judgePageviewCoverage,
  shiftDate,
} from "./pageview-coverage";

/** `n` days ending on `last`, `requests` and `pageviews` each, then the overrides. */
function series(
  last: string,
  n: number,
  requests: number,
  pageviews: number,
  overrides: Record<string, Partial<CoverageDay>> = {},
): CoverageDay[] {
  return Array.from({ length: n }, (_, i) => {
    const date = shiftDate(last, i - n + 1);
    return { date, requests, pageviews, ...overrides[date] };
  });
}

const DAY = "2026-03-20";
const healthy = () => series(DAY, 16, 600_000, 14_000);
const lost = (from = DAY) =>
  series(DAY, 16, 600_000, 14_000, {
    [from]: { pageviews: 20 },
    ...(from < DAY ? { [DAY]: { pageviews: 0 } } : {}),
  });

describe("judgePageviewCoverage", () => {
  it("is ok on a usual day", () => {
    expect(judgePageviewCoverage(healthy(), DAY).status).toBe("ok");
  });

  it("alerts when requests hold and pageviews vanish", () => {
    expect(judgePageviewCoverage(lost(), DAY)).toMatchObject({
      status: "alert",
      requests: 600_000,
      pageviews: 20,
      baselinePageviews: 14_000,
    });
  });

  it("is ok on a slow day that is not a collapse", () => {
    const slow = series(DAY, 16, 600_000, 14_000, {
      [DAY]: { pageviews: 4_000 },
    });
    expect(judgePageviewCoverage(slow, DAY).status).toBe("ok");
  });

  it("skips a day whose requests left the usual range too", () => {
    const down = series(DAY, 16, 600_000, 14_000, {
      [DAY]: { requests: 100_000, pageviews: 0 },
    });
    expect(judgePageviewCoverage(down, DAY)).toEqual({
      status: "skip",
      reason: "requests-out-of-band",
    });
  });

  it("skips small sites, untracked sites and short histories", () => {
    const small = series(DAY, 16, 20_000, 800, { [DAY]: { pageviews: 0 } });
    expect(judgePageviewCoverage(small, DAY)).toMatchObject({
      reason: "low-volume",
    });
    const untracked = series(DAY, 16, 600_000, 0);
    expect(judgePageviewCoverage(untracked, DAY)).toMatchObject({
      reason: "untracked-baseline",
    });
    const young = series(DAY, 4, 600_000, 14_000, { [DAY]: { pageviews: 0 } });
    expect(judgePageviewCoverage(young, DAY)).toMatchObject({
      reason: "short-baseline",
    });
    expect(judgePageviewCoverage([], DAY)).toMatchObject({ reason: "no-day" });
  });

  it("leaves days with no data out of the baseline instead of reading them as zero", () => {
    const gaps = series(DAY, 16, 600_000, 14_000, {
      [shiftDate(DAY, -3)]: { requests: 0, pageviews: 0 },
      [shiftDate(DAY, -2)]: { requests: 0, pageviews: 0 },
    });
    expect(judgePageviewCoverage(gaps, DAY).status).toBe("ok");
  });
});

describe("isFleetWideDrop", () => {
  const ok = judgePageviewCoverage(healthy(), DAY);
  const alert = judgePageviewCoverage(lost(), DAY);

  it("blames the source when many sites drop at once", () => {
    expect(isFleetWideDrop([alert, alert, ok, ok, ok])).toBe(true);
  });

  it("does not on one site in many, or with too few sites to tell", () => {
    expect(isFleetWideDrop([alert, ok, ok, ok, ok])).toBe(false);
    expect(isFleetWideDrop([alert, alert])).toBe(false);
  });
});

describe("coverageAlerts", () => {
  const fleet = (extra: [string, CoverageDay[]][]) =>
    new Map<string, CoverageDay[]>([
      ["a", healthy()],
      ["b", healthy()],
      ["c", healthy()],
      ["d", healthy()],
      ...extra,
    ]);

  it("alerts the site that crossed today", () => {
    const r = coverageAlerts(fleet([["lost", lost()]]), DAY);
    expect(r.fleetWide).toBe(false);
    expect(r.alerts.map((a) => a.site)).toEqual(["lost"]);
  });

  it("does not alert again the day after", () => {
    const r = coverageAlerts(fleet([["lost", lost(shiftDate(DAY, -1))]]), DAY);
    expect(r.alerts).toEqual([]);
  });

  it("alerts nobody on a fleet-wide drop", () => {
    const all = new Map(
      ["a", "b", "c", "d", "e"].map((s) => [s, lost()] as const),
    );
    expect(coverageAlerts(all, DAY)).toEqual({ fleetWide: true, alerts: [] });
  });

  it("alerts the day after a fleet-wide drop for a site that stayed down", () => {
    const yesterday = shiftDate(DAY, -1);
    const sourceOutage = (s: CoverageDay[]) =>
      s.map((d) => (d.date === yesterday ? { ...d, pageviews: 0 } : d));
    const sites = new Map<string, CoverageDay[]>([
      ...["a", "b", "c", "d"].map((s) => [s, sourceOutage(healthy())] as const),
      ["lost", lost(yesterday)],
    ]);
    expect(coverageAlerts(sites, DAY).alerts.map((a) => a.site)).toEqual([
      "lost",
    ]);
  });
});
