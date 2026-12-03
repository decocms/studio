import { describe, expect, test } from "bun:test";
import { createPlanTools } from "./plan-tools";

/** A hosted provider key — the signal the AI service is on for the org. */
const AI_ON = [{ providerId: "deco" }];

function ctxWith(opts: {
  keys?: Array<{ providerId: string }> | (() => Promise<unknown>);
  settings?: () => Promise<unknown>;
}) {
  const listKeys =
    typeof opts.keys === "function"
      ? opts.keys
      : async () => opts.keys ?? AI_ON;
  const getSettings = opts.settings ?? (async () => ({ flags: {} }));
  return {
    storage: {
      aiProviderKeys: { list: listKeys },
      organizationSettings: { get: getSettings },
    },
  } as never;
}

describe("createPlanTools", () => {
  test("registers the store-goal writer under the name the Plan prompt calls", async () => {
    const tools = await createPlanTools(
      ctxWith({ settings: async () => ({ flags: {} }) }),
      "org_1",
    );
    expect(Object.keys(tools)).toEqual(["ORGANIZATION_PLAN_OBJECTIVE_SET"]);
  });

  test("registers the goal tools instead while Plan goals are on", async () => {
    const tools = await createPlanTools(
      ctxWith({
        settings: async () => ({ flags: { plan_goals_enabled: true } }),
      }),
      "org_1",
    );
    expect(Object.keys(tools)).toEqual([
      "PLAN_GOAL_LIST",
      "PLAN_GOAL_CREATE",
      "PLAN_ACTIVE_GOAL_SET",
    ]);
  });

  test("leaves Plan goals out while the AI service is off", async () => {
    // Plan goals on, but no AI service: the whole set is withheld.
    expect(
      await createPlanTools(
        ctxWith({
          keys: [],
          settings: async () => ({ flags: { plan_goals_enabled: true } }),
        }),
        "org_1",
      ),
    ).toEqual({});
  });

  test("leaves it out while the AI service is off", async () => {
    // No keys, and a non-hosted (coding-agent) key: neither is the AI service.
    for (const keys of [[], [{ providerId: "claude-code" }]]) {
      expect(await createPlanTools(ctxWith({ keys }), "org_1")).toEqual({});
    }
  });

  test("leaves it out when the settings read fails, instead of failing the turn", async () => {
    const tools = await createPlanTools(
      ctxWith({ keys: () => Promise.reject(new Error("db down")) }),
      "org_1",
    );
    expect(tools).toEqual({});
  });
});
