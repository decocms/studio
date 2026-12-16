import { describe, expect, it } from "bun:test";
import { planCampaignForCopy } from "./named-rule-edits";
import { planNamedRulePick } from "./named-rule-picker";
import { globalSectionLabel } from "./page-list";

const window = {
  start: "2026-12-02T09:00:00-03:00",
  end: "2026-12-21T09:00:00-03:00",
};
const decofile = {
  campaigns: { __resolveType: "calendar", Holiday: window, Sale: {} },
};
const rule = { __resolveType: "campaign", name: "Holiday" };

describe("planCampaignForCopy", () => {
  it("gives the copy its own campaign with the same dates", () => {
    const pick = planCampaignForCopy(decofile, rule);
    if (!pick) throw new Error("expected a pick");
    expect(planNamedRulePick(decofile, pick)).toEqual({
      ok: true,
      rule: { __resolveType: "campaign", name: "Holiday (copy)" },
      blockWrite: {
        blockKey: "campaigns",
        // The original campaign is written back exactly as it was.
        block: { ...decofile.campaigns, "Holiday (copy)": window },
      },
    });
  });

  it("never takes a name in use, even one whose dates can't be read", () => {
    const campaigns = {
      ...decofile.campaigns,
      "Holiday (copy)": window,
      "Holiday (copy 2)": "not a window",
    };
    const name = (of: string) =>
      planCampaignForCopy({ campaigns }, { ...rule, name: of })?.name;
    expect(name("Holiday")).toBe("Holiday (copy 3)");
    expect(name("Holiday (copy)")).toBe("Holiday (copy 3)");
  });

  it("keeps the rule when the campaign is missing or unreadable", () => {
    const gone = { __resolveType: "campaign", name: "Gone" };
    expect(planCampaignForCopy(decofile, gone)).toBeNull();
    expect(planCampaignForCopy({}, rule)).toBeNull();
    expect(
      planCampaignForCopy({ campaigns: { __resolveType: "hero" } }, rule),
    ).toBeNull();
  });

  it("keeps any other rule", () => {
    for (const other of [
      { __resolveType: "experiment", name: "Holiday" },
      { __resolveType: "always" },
      undefined,
    ]) {
      expect(planCampaignForCopy(decofile, other)).toBeNull();
    }
  });
});

describe("globalSectionLabel", () => {
  it("labels a saved campaign rule by its key, not the campaign's name", () => {
    expect(globalSectionLabel("App banner", rule)).toBe("App banner");
  });
});
