import { describe, expect, test } from "bun:test";
import {
  liveScheduledVariantIndex,
  variantSchedule,
  type VariantSchedule,
} from "./variant-schedule";
import type { NamedRuleValues } from "./named-rules";

const NOW = Date.parse("2026-12-10T15:00:00Z");

const named: NamedRuleValues = {
  experiments: {},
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
    const schedule = v8Schedule(campaign(" Running "));
    expect(schedule?.name).toBe("Running");
    expect(schedule?.dates).toBeString();
    expect(v8Schedule(campaign("Forever"))?.dates).toBeNull();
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
    expect(v8Schedule({ __resolveType: "experiment", name: "A" })).toBeNull();
  });
});

describe("liveScheduledVariantIndex", () => {
  const at = (status: VariantSchedule["status"]): VariantSchedule => ({
    name: status,
    dates: null,
    status,
  });

  test("the first running variant wins an overlap", () => {
    expect(
      liveScheduledVariantIndex([at("ended"), null, at("live"), at("live")]),
    ).toBe(2);
  });

  test("null when nothing scheduled is running", () => {
    expect(liveScheduledVariantIndex([])).toBeNull();
    expect(
      liveScheduledVariantIndex([null, at("ended"), at("upcoming")]),
    ).toBeNull();
  });
});
