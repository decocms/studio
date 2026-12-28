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

  test("a date rule runs strictly between its bounds, as the v7 runtime", () => {
    const v7 = (start?: string, end?: string) =>
      variantSchedule(
        { __resolveType: "website/matchers/date.ts", start, end },
        named,
        false,
        NOW,
      );
    expect(v7("2026-12-01T00:00:00Z", "2026-12-11T00:00:00Z")).toEqual(
      expect.objectContaining({ name: null, status: "live" }),
    );
    expect(v7("2026-12-11T00:00:00Z")?.status).toBe("upcoming");
    expect(v7(undefined, "2026-12-01T00:00:00Z")?.status).toBe("ended");
    // now === start or now === end is outside (`now > start && now < end`).
    expect(v7("2026-12-10T15:00:00Z")?.status).toBe("upcoming");
    expect(v7(undefined, "2026-12-10T15:00:00Z")?.status).toBe("ended");
    expect(v7()).toBeNull();
  });

  test("a date rule with an unreadable bound never runs: no schedule", () => {
    const v7 = (start?: string, end?: string) =>
      variantSchedule(
        { __resolveType: "website/matchers/date.ts", start, end },
        named,
        false,
        NOW,
      );
    expect(v7("not a date")).toBeNull();
    expect(v7("2026-12-01T00:00:00Z", "soon")).toBeNull();
  });

  test("Blocks v8 has no inline date rule: no schedule", () => {
    expect(
      v8Schedule({ __resolveType: "date", start: "2026-12-01T00:00:00Z" }),
    ).toBeNull();
  });

  test("a campaign runs over [start, end) and needs ISO dates with an offset", () => {
    const at = (window: { start?: string; end?: string }) =>
      variantSchedule(
        campaign("X"),
        { experiments: {}, campaigns: { X: window } },
        true,
        NOW,
      );
    expect(at({ start: "2026-12-10T15:00:00Z" })?.status).toBe("live");
    expect(at({ start: "2026-12-10T12:00:00-03:00" })?.status).toBe("live");
    // What the runtime can't read, it never runs.
    expect(at({ start: "2026-12-01" })).toBeNull();
    expect(at({ start: "2026-12-01T00:00:00" })).toBeNull();
    expect(at({ start: "Nov 27 2026" })).toBeNull();
    expect(at({ start: "2026-02-30T00:00:00Z" })).toBeNull();
    expect(at({ end: "2026-12-20" })).toBeNull();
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
    end: null,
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
  const dateRule = (start?: string, end?: string) => ({
    __resolveType: "website/matchers/date.ts",
    start,
    end,
  });
  const always = { __resolveType: "website/matchers/always.ts" };
  /** Statuses as the editor shows them, for these rules at `now`. */
  const statuses = (
    rules: Array<Record<string, unknown> | undefined>,
    { now = NOW, v8 = false, values = named } = {},
  ) =>
    resolveScheduleOverlaps(
      rules.map((rule) => variantSchedule(rule, values, v8, now)),
      rules,
      v8,
    ).map((s) => s?.status ?? null);

  test('stacked "from <date>" rules: only the first is live', () => {
    expect(
      statuses([
        dateRule("2026-12-09T22:00:00Z", ""),
        dateRule("2026-12-08T14:00:00Z", ""),
        dateRule("2026-12-07T02:59:00Z", ""),
        always,
      ]),
    ).toEqual(["live", "overridden", "overridden", null]);
  });

  test("a running variant with no end covers scheduled ones below it", () => {
    expect(
      statuses([
        dateRule("2026-12-01T00:00:00Z"),
        dateRule("2026-12-25T00:00:00Z"),
      ]),
    ).toEqual(["live", "overridden"]);
  });

  test("a variant that outlasts the running one above is scheduled, then live", () => {
    const rules = [
      dateRule("2026-12-01T00:00:00Z", "2026-12-12T00:00:00Z"),
      dateRule("2026-12-05T00:00:00Z"),
    ];
    expect(statuses(rules)).toEqual(["live", "upcoming"]);
    // The clock ticks past the first one's end: the second takes over.
    const after = Date.parse("2026-12-12T00:00:01Z");
    expect(statuses(rules, { now: after })).toEqual(["ended", "live"]);
  });

  test("a scheduled variant that outlasts the running one stays scheduled", () => {
    expect(
      statuses([
        dateRule("2026-12-01T00:00:00Z", "2026-12-20T00:00:00Z"),
        dateRule("2026-12-15T00:00:00Z", "2026-12-25T00:00:00Z"),
        dateRule("2026-12-15T00:00:00Z", "2026-12-18T00:00:00Z"),
      ]),
    ).toEqual(["live", "upcoming", "overridden"]);
  });

  test("an always rule covers every dated variant below it", () => {
    expect(
      statuses([
        always,
        dateRule("2026-12-01T00:00:00Z"),
        dateRule("2026-12-20T00:00:00Z"),
      ]),
    ).toEqual([null, "overridden", "overridden"]);
    expect(
      statuses([{ __resolveType: "always" }, campaign("Running")], {
        v8: true,
      }),
    ).toEqual([null, "overridden"]);
  });

  test("ended variants and rules that may not match everyone cover nothing", () => {
    const device = {
      __resolveType: "website/matchers/device.ts",
      mobile: true,
    };
    expect(
      statuses([
        dateRule(undefined, "2026-12-01T00:00:00Z"),
        device,
        dateRule("2026-12-01T00:00:00Z"),
      ]),
    ).toEqual(["ended", null, "live"]);
  });

  test("a running A/B test covers nothing", () => {
    expect(
      statuses(
        [{ __resolveType: "experiment", name: "Hero" }, campaign("Running")],
        {
          v8: true,
        },
      ),
    ).toEqual(["running", "live"]);
  });

  test("v8 campaigns overlap the same way", () => {
    // Forever takes over when Running ends, and then never lets Later show.
    expect(
      statuses([campaign("Running"), campaign("Forever"), campaign("Later")], {
        v8: true,
      }),
    ).toEqual(["live", "upcoming", "overridden"]);
    expect(
      statuses([campaign("Forever"), campaign("Running"), campaign("Later")], {
        v8: true,
      }),
    ).toEqual(["live", "overridden", "overridden"]);
  });

  test("a campaign the runtime can't read doesn't hide the one it serves", () => {
    const values: NamedRuleValues = {
      experiments: {},
      campaigns: { ...named.campaigns, Bad: { start: "2026-12-01" } },
    };
    expect(
      statuses([campaign("Bad"), campaign("Running")], { v8: true, values }),
    ).toEqual([null, "live"]);
  });

  test("the page opens on the variant visitors see", () => {
    const rules = [
      dateRule(undefined, "2026-12-01T00:00:00Z"),
      dateRule("2026-12-01T00:00:00Z"),
      dateRule("2026-12-02T00:00:00Z"),
    ];
    const resolve = (list: typeof rules | Array<Record<string, unknown>>) =>
      resolveScheduleOverlaps(
        list.map((rule) => variantSchedule(rule, named, false, NOW)),
        list,
        false,
      );
    expect(liveScheduledVariantIndex(resolve(rules))).toBe(1);
    // Under an always rule, nothing dated is seen: open the first variant.
    expect(liveScheduledVariantIndex(resolve([always, ...rules]))).toBeNull();
  });
});
