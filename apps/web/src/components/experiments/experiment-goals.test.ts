import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { KEYS } from "@/lib/query-keys";
import {
  comparedGoal,
  conversionGoal,
  MAX_GOALS,
  normalizeGoals,
  primaryGoal,
  resultsRequest,
  updateInvalidation,
} from "./experiment-goals";

describe("normalizeGoals", () => {
  it("trims names and drops empty ones", () => {
    expect(normalizeGoals(["  purchase ", "", "   "])).toEqual(["purchase"]);
  });

  it("keeps the first of duplicates, in order", () => {
    expect(normalizeGoals(["add_to_cart", "purchase", "add_to_cart "])).toEqual(
      ["add_to_cart", "purchase"],
    );
  });

  it("drops visitors, the base every result already counts", () => {
    expect(normalizeGoals(["visitors", "login"])).toEqual(["login"]);
  });

  it("drops a name longer than the server accepts", () => {
    expect(normalizeGoals(["x".repeat(201), "x".repeat(200)])).toEqual([
      "x".repeat(200),
    ]);
  });

  it("caps the list at the server's limit", () => {
    const many = Array.from({ length: MAX_GOALS + 5 }, (_, i) => `goal_${i}`);
    expect(normalizeGoals(many)).toEqual(many.slice(0, MAX_GOALS));
  });

  it("keeps names as written: events are case-sensitive", () => {
    expect(normalizeGoals(["Purchase", "purchase"])).toEqual([
      "Purchase",
      "purchase",
    ]);
  });
});

describe("primaryGoal", () => {
  it("is the first saved goal", () => {
    expect(primaryGoal(["eta_details_clicked", "purchase"])).toBe(
      "eta_details_clicked",
    );
  });

  it("is purchase when nothing is saved", () => {
    expect(primaryGoal([])).toBe("purchase");
  });

  it("skips visitors saved by another client", () => {
    expect(primaryGoal(["visitors", "login"])).toBe("login");
    expect(primaryGoal(["visitors"])).toBe("purchase");
  });

  it("skips the exposure event, the base the exposed are counted on", () => {
    expect(primaryGoal(["experience_impression", "purchase"])).toBe("purchase");
    expect(primaryGoal(["experience_impression"])).toBe("purchase");
  });

  it("is the name as the editor shows it, not a raw saved one", () => {
    expect(primaryGoal(["  login ", "purchase"])).toBe("login");
    expect(primaryGoal(["   ", "purchase"])).toBe("purchase");
  });
});

describe("comparedGoal", () => {
  it("is the goal the results answered with", () => {
    expect(comparedGoal("purchase", ["Add to cart"])).toBe("purchase");
  });

  it("is the asked goal until the results answer", () => {
    expect(comparedGoal(undefined, ["login"])).toBe("login");
    expect(comparedGoal(null, [])).toBe("purchase");
  });
});

describe("resultsRequest", () => {
  it("asks for the results compared on the primary goal", () => {
    expect(
      resultsRequest("acme", { key: "Order Tracking", goals: ["add_to_cart"] }),
    ).toEqual({
      site: "acme",
      key: "Order Tracking",
      goalOnDash: "add_to_cart",
    });
  });

  it("compares on purchase for an experiment without goals", () => {
    expect(resultsRequest("acme", { key: "k", goals: [] }).goalOnDash).toBe(
      "purchase",
    );
  });
});

describe("conversionGoal", () => {
  const rows = [
    { goal: "visitors", default: 100, variant: 100 },
    { goal: "purchase", default: 10, variant: 12 },
    { goal: "login", default: 30, variant: 28 },
  ];

  it("counts the goal the results compared", () => {
    expect(conversionGoal(rows, "login")?.goal).toBe("login");
  });

  it("falls back to the first goal besides visitors", () => {
    expect(conversionGoal(rows, undefined)?.goal).toBe("purchase");
    expect(conversionGoal(rows, "signup")?.goal).toBe("purchase");
  });

  it("finds nothing to count when only visitors came back", () => {
    expect(conversionGoal([rows[0]!], null)).toBeUndefined();
  });
});

describe("experiment results cache key", () => {
  it("changes with the goals, so an edit never shows the old answer", () => {
    expect(KEYS.experimentResults("l", "acme", "k", ["purchase"])).not.toEqual(
      KEYS.experimentResults("l", "acme", "k", ["login"]),
    );
  });

  it("sits under the experiment list, so saving the list refetches it", () => {
    const list = KEYS.experiments("l", "acme");
    expect(
      KEYS.experimentResults("l", "acme", "k", []).slice(0, list.length),
    ).toEqual([...list]);
  });
});

describe("updateInvalidation", () => {
  /** A cache holding the list and one experiment's results, after `input`. */
  async function invalidatedAfter(input: { goals?: string[] }) {
    const client = new QueryClient();
    const list = KEYS.experiments("l", "acme");
    const results = KEYS.experimentResults("l", "acme", "k", ["purchase"]);
    client.setQueryData(list, []);
    client.setQueryData(results, {});
    await client.invalidateQueries(updateInvalidation("l", "acme", input));
    return {
      list: client.getQueryState(list)?.isInvalidated,
      results: client.getQueryState(results)?.isInvalidated,
    };
  }

  it("refetches only the list after a goals save", async () => {
    expect(await invalidatedAfter({ goals: ["login"] })).toEqual({
      list: true,
      results: false,
    });
  });

  it("refetches the results too after any other edit", async () => {
    expect(await invalidatedAfter({})).toEqual({ list: true, results: true });
  });
});
