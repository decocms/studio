import { describe, expect, test } from "bun:test";
import {
  liveScheduledVariantIndex,
  resolveScheduleOverlaps,
  variantSchedule,
  type VariantSchedule,
} from "./variant-schedule";
import type { NamedRuleValues } from "./named-rules";

const NOW = Date.parse("2026-12-10T15:00:00Z");

const named: NamedRuleValues = {
  experiments: { Hero: 30, Off: 0, Everyone: 100 },
  campaigns: {
    Past: { start: "2026-11-27T03:00:00Z", end: "2026-12-02T12:00:00Z" },
    Running: { start: "2026-12-02T12:00:00Z", end: "2026-12-16T03:00:00Z" },
    Later: { start: "2026-12-20T03:00:00Z" },
    EndsNow: { end: "2026-12-10T15:00:00Z" },
    Forever: {},
  },
};

const campaign = (name: string) => ({ __resolveType: "campaign", name });
const v8Schedule = (rule: Record<string, unknown> | undefined) =>
  variantSchedule(rule, named, true, NOW);

describe("variantSchedule", () => {
  test("a campaign's status follows its window", () => {
    expect(v8Schedule(campaign("Past"))?.status).toBe("ended");
    expect(v8Schedule(campaign("Running"))?.status).toBe("live");
    expect(v8Schedule(campaign("Later"))?.status).toBe("upcoming");
    expect(v8Schedule(campaign("Forever"))?.status).toBe("live");
  });

  test("a campaign's end is exclusive", () => {
    expect(v8Schedule(campaign("EndsNow"))?.status).toBe("ended");
  });

  test("names the campaign and shows its dates", () => {
    expect(v8Schedule(campaign(" Running "))).toEqual(
      expect.objectContaining({
        kind: "dated",
        name: "Running",
        dates: expect.any(String),
      }),
    );
    expect(v8Schedule(campaign("Forever"))).toEqual(
      expect.objectContaining({ dates: null }),
    );
  });

  test("a campaign missing from the site's campaigns has no schedule", () => {
    expect(v8Schedule(campaign("Unknown"))).toBeNull();
    expect(v8Schedule({ __resolveType: "campaign" })).toBeNull();
  });

  test("on v7 `campaign` is a saved block's key, not a schedule", () => {
    expect(variantSchedule(campaign("Running"), named, false, NOW)).toBeNull();
  });

  test("a date rule is scheduled by its own dates; its end is inclusive", () => {
    const dateRule = (start?: string, end?: string) => ({
      __resolveType: "website/matchers/date.ts",
      start,
      end,
    });
    const v7 = (rule: Record<string, unknown>) =>
      variantSchedule(rule, named, false, NOW);
    expect(
      v7(dateRule("2026-12-01T00:00:00Z", "2026-12-10T15:00:00Z")),
    ).toEqual(expect.objectContaining({ name: null, status: "live" }));
    expect(v7(dateRule("2026-12-11T00:00:00Z"))?.status).toBe("upcoming");
    expect(v7(dateRule(undefined, "2026-12-01T00:00:00Z"))?.status).toBe(
      "ended",
    );
    expect(v7(dateRule())).toBeNull();
    expect(v7(dateRule("not a date"))).toBeNull();
    expect(
      v8Schedule({ __resolveType: "date", start: "2026-12-01T00:00:00Z" })
        ?.status,
    ).toBe("live");
  });

  test("rules that don't depend on dates have no schedule", () => {
    expect(v8Schedule(undefined)).toBeNull();
    expect(v8Schedule({ __resolveType: "always" })).toBeNull();
    expect(v8Schedule({ __resolveType: "device", mobile: true })).toBeNull();
  });

  test("an A/B test's status follows its share", () => {
    const experiment = (name: string) => ({
      __resolveType: "experiment",
      name,
    });
    expect(v8Schedule(experiment(" Hero "))).toEqual({
      kind: "experiment",
      name: "Hero",
      share: 30,
      status: "running",
    });
    expect(v8Schedule(experiment("Off"))?.status).toBe("off");
    expect(v8Schedule(experiment("Everyone"))?.status).toBe("everyone");
  });

  test("an A/B test missing from the site's tests, or on v7, has none", () => {
    expect(
      v8Schedule({ __resolveType: "experiment", name: "Unknown" }),
    ).toBeNull();
    expect(v8Schedule({ __resolveType: "experiment" })).toBeNull();
    expect(
      variantSchedule(
        { __resolveType: "experiment", name: "Hero" },
        named,
        false,
        NOW,
      ),
    ).toBeNull();
  });
});

describe("liveScheduledVariantIndex", () => {
  const at = (status: "live" | "upcoming" | "ended"): VariantSchedule => ({
    kind: "dated",
    name: status,
    dates: null,
    status,
  });

  test("the first running variant wins an overlap", () => {
    expect(
      liveScheduledVariantIndex([at("ended"), null, at("live"), at("live")]),
    ).toBe(2);
  });

  test("a running A/B test doesn't open the page", () => {
    const test: VariantSchedule = {
      kind: "experiment",
      name: "Hero",
      share: 50,
      status: "running",
    };
    expect(liveScheduledVariantIndex([test, at("live")])).toBe(1);
    expect(liveScheduledVariantIndex([test])).toBeNull();
  });

  test("null when nothing scheduled is running", () => {
    expect(liveScheduledVariantIndex([])).toBeNull();
    expect(
      liveScheduledVariantIndex([null, at("ended"), at("upcoming")]),
    ).toBeNull();
  });
});

describe("resolveScheduleOverlaps", () => {
  const at = (status: "live" | "upcoming" | "ended"): VariantSchedule => ({
    kind: "dated",
    name: null,
    dates: null,
    status,
  });
  const statuses = (list: Array<VariantSchedule | null>) =>
    resolveScheduleOverlaps(list).map((s) => s?.status ?? null);

  test("only the first running dated variant is live", () => {
    // Three "from <date>" rules with no end, then Default.
    const fromDate = (start: string) =>
      variantSchedule(
        { __resolveType: "website/matchers/date.ts", start, end: "" },
        named,
        false,
        NOW,
      );
    expect(
      statuses([
        fromDate("2026-12-09T22:00:00Z"),
        fromDate("2026-12-08T14:00:00Z"),
        fromDate("2026-12-07T02:59:00Z"),
        null,
      ]),
    ).toEqual(["live", "overridden", "overridden", null]);
  });

  test("ended and scheduled variants don't override", () => {
    expect(
      statuses([at("ended"), at("upcoming"), at("live"), at("live")]),
    ).toEqual(["ended", "upcoming", "live", "overridden"]);
  });

  test("a test or an unscheduled rule above doesn't override", () => {
    const test: VariantSchedule = {
      kind: "experiment",
      name: "Hero",
      share: 50,
      status: "running",
    };
    expect(statuses([test, null, at("live")])).toEqual([
      "running",
      null,
      "live",
    ]);
  });

  test("the page still opens on the live variant", () => {
    expect(
      liveScheduledVariantIndex(
        resolveScheduleOverlaps([at("ended"), at("live"), at("live")]),
      ),
    ).toBe(1);
  });
});
