import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { getSettings, setGlobalSettings } from "../settings";
import { experimentStats } from "./ab-test";
import * as clickhouse from "./clickhouse-analytics";
import { legacyGoals, queryExperimentResults } from "./experiment-analytics";

describe("legacyGoals", () => {
  it("counts purchase when nothing is configured", () => {
    expect(legacyGoals([], [], "visitors")).toEqual({
      goals: ["purchase"],
      statsGoal: "purchase",
    });
  });

  it("puts purchase first and dedupes asked and saved goals", () => {
    expect(
      legacyGoals(
        ["add_to_cart", "purchase"],
        ["login", "add_to_cart"],
        "visitors",
      ).goals,
    ).toEqual(["purchase", "add_to_cart", "login"]);
  });

  it("drops visitors and empty names", () => {
    expect(legacyGoals(["visitors", ""], ["visitors"], "").goals).toEqual([
      "purchase",
    ]);
  });

  it("compares an asked goalOnDash even when no list names it", () => {
    expect(legacyGoals([], ["login"], "add_to_cart")).toEqual({
      goals: ["purchase", "add_to_cart", "login"],
      statsGoal: "add_to_cart",
    });
  });

  it("compares purchase for visitors, which is the base, not a goal", () => {
    expect(legacyGoals([], ["login"], "visitors").statsGoal).toBe("purchase");
  });

  it("counts all 20 saved goals on top of purchase and goalOnDash", () => {
    const saved = Array.from({ length: 20 }, (_, i) => `goal_${i}`);
    const { goals } = legacyGoals([], saved, "signup");
    expect(goals).toEqual(["purchase", "signup", ...saved]);
  });

  it("caps an oversized ask at 22 and keeps the compared goal", () => {
    const asked = Array.from({ length: 20 }, (_, i) => `asked_${i}`);
    const saved = Array.from({ length: 20 }, (_, i) => `saved_${i}`);
    const { goals, statsGoal } = legacyGoals(asked, saved, "signup");
    expect(goals).toHaveLength(22);
    expect(goals.slice(0, 2)).toEqual(["purchase", "signup"]);
    expect(statsGoal).toBe("signup");
  });
});

describe("queryExperimentResults", () => {
  const original = getSettings();
  beforeAll(() =>
    setGlobalSettings({
      ...original,
      oneDollarStatsApiKey: "od-key",
      clickhouseAnalyticsUrl: "https://clickhouse.test",
      clickhouseAnalyticsPassword: "secret",
    }),
  );
  afterAll(() => setGlobalSettings(original));

  const hosts = Array.from({ length: 10 }, (_, i) => `www.shop-${i}.test`);
  /** Per host: visitors per side, and converters per goal and side. */
  const VISITORS = { true: 50, false: 40 } as const;
  const CONVERTERS: Record<string, { true: number; false: number }> = {
    purchase: { true: 6, false: 4 },
    login: { true: 9, false: 7 },
  };
  /** The daily series answer far more than the window counts would. */
  const DAILY = 1_000;

  type Body = {
    site_id: string;
    dimensions: string[];
    filters: [string, string, string[]][];
  };

  /** OneDollarStats on the wire: counts by the filters, and the peak of POSTs
   *  in flight at once. One host always fails. */
  function fakeOneDollarStats() {
    let inFlight = 0;
    const seen = { peak: 0, posts: 0 };
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: unknown,
      init?: RequestInit,
    ) => {
      inFlight++;
      seen.peak = Math.max(seen.peak, inFlight);
      seen.posts++;
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const body = JSON.parse(String(init?.body)) as Body;
      if (body.site_id === hosts[9])
        return new Response("down", { status: 502 });
      const side = body.filters[0]?.[2][0] as "true" | "false";
      const goal = body.filters[1]?.[2][0];
      const value = body.dimensions.includes("time:day")
        ? DAILY
        : goal
          ? (CONVERTERS[goal]?.[side] ?? 0)
          : VISITORS[side];
      return Response.json({
        results: [{ dimensions: ["2026-11-01", side], metrics: [value] }],
      });
    }) as unknown as typeof fetch);
    return { seen, spy };
  }

  const input = {
    slug: "shop",
    testName: "Checkout Banner",
    since: "2026-11-01",
    until: "2026-11-30",
    goals: ["purchase"],
    goalOnDash: "login",
  };

  it("keeps every POST of one read under one cap, across goals and hosts", async () => {
    const hostsSpy = spyOn(clickhouse, "analyticsQuery").mockResolvedValue(
      hosts.map((host) => ({ host })),
    );
    const { seen, spy } = fakeOneDollarStats();
    try {
      const many = Array.from({ length: 20 }, (_, i) => `goal_${i}`);
      await queryExperimentResults({ ...input, goals: many });
      // visitors + login + 20 goals, two sides each, plus two daily series.
      expect(seen.posts).toBe((22 * 2 + 2) * hosts.length);
      expect(seen.peak).toBeLessThanOrEqual(12);
    } finally {
      hostsSpy.mockRestore();
      spy.mockRestore();
    }
  });

  it("sums hosts, counts goalOnDash, and compares it over the whole window", async () => {
    const hostsSpy = spyOn(clickhouse, "analyticsQuery").mockResolvedValue(
      hosts.map((host) => ({ host })),
    );
    const { spy } = fakeOneDollarStats();
    try {
      const outcome = await queryExperimentResults(input);
      if (outcome.status !== "ok") throw new Error(outcome.status);
      const { results } = outcome;
      // Nine hosts answer; the failing one counts as zero.
      expect(results.visitors).toEqual({ default: 360, variant: 450 });
      expect(results.goals).toEqual([
        { goal: "visitors", default: 360, variant: 450 },
        { goal: "login", default: 63, variant: 81 },
        { goal: "purchase", default: 36, variant: 54 },
      ]);
      // Window converters, not the inflated daily series.
      expect(results.stats).toEqual(
        experimentStats(
          { successes: 63, total: 360 },
          { successes: 81, total: 450 },
          810,
        ),
      );
      expect(results.timeseries).toEqual([
        { date: "2026-11-01", default: 9 * DAILY, variant: 9 * DAILY },
      ]);
    } finally {
      hostsSpy.mockRestore();
      spy.mockRestore();
    }
  });
});
