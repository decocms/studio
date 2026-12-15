import { describe, expect, it } from "bun:test";
import { planCampaignVariantRename } from "./named-rule-edits";
import { planNamedRulePick } from "./named-rule-picker";
import { globalSectionLabel } from "./page-list";

const AUTO = "from-2026-12-02-to-2026-12-21";
const window = {
  start: "2026-12-02T09:00:00-03:00",
  end: "2026-12-21T09:00:00-03:00",
};
const decofile = {
  campaigns: { __resolveType: "calendar", [AUTO]: window, Sale: {} },
};
const rule = { __resolveType: "campaign", name: AUTO };

describe("planCampaignVariantRename", () => {
  it("gives the variant its own campaign with the same dates", () => {
    const plan = planCampaignVariantRename(decofile, rule, " Holiday ");
    if (plan?.kind !== "pick") throw new Error("expected a pick");
    const write = planNamedRulePick(decofile, plan.pick);
    expect(write).toEqual({
      ok: true,
      rule: { __resolveType: "campaign", name: "Holiday" },
      blockWrite: {
        blockKey: "campaigns",
        // The shared campaign stays for the other variants.
        block: { ...decofile.campaigns, Holiday: window },
      },
    });
  });

  it("refuses a name in use, a reserved one and an empty one", () => {
    for (const [name, problem] of [
      ["Sale", "taken"],
      ["__x", "reserved"],
      ["  ", "empty"],
    ] as const) {
      expect(planCampaignVariantRename(decofile, rule, name)).toEqual({
        kind: "problem",
        problem,
      });
    }
  });

  it("never makes an always-on campaign from one it can't read", () => {
    const gone = { __resolveType: "campaign", name: "Gone" };
    expect(planCampaignVariantRename(decofile, gone, "Holiday")).toEqual({
      kind: "problem",
      problem: "missing",
    });
    expect(planCampaignVariantRename({}, rule, "Holiday")).toEqual({
      kind: "problem",
      problem: "missing",
    });
  });

  it("does nothing for the same name, and leaves other rules alone", () => {
    expect(planCampaignVariantRename(decofile, rule, AUTO)).toEqual({
      kind: "noop",
    });
    expect(
      planCampaignVariantRename(
        decofile,
        { __resolveType: "experiment", name: "hero" },
        "x",
      ),
    ).toBeNull();
  });
});

describe("globalSectionLabel", () => {
  it("labels a saved campaign rule by its key, not the campaign's name", () => {
    expect(globalSectionLabel("App banner", rule)).toBe("App banner");
  });
});
