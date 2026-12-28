import { describe, expect, mock, test } from "bun:test";

// The Plan tools are offered only when the org can use the board AI
// (`orgCanUseBoardAi`: kanban feature + AI budget), tested on its own in
// plan-feature-gate.test.ts. Here we mock it and drive the yes/no.
let canUseBoardAi = true;
mock.module("@/core/board-ai", () => ({
  orgCanUseBoardAi: () => Promise.resolve(canUseBoardAi),
}));

const { createPlanTools } = await import("./plan-tools");

function ctxWith(settings: () => Promise<unknown>) {
  return { storage: { organizationSettings: { get: settings } } } as never;
}

describe("createPlanTools", () => {
  test("registers the store-goal writer under the name the Plan prompt calls", async () => {
    canUseBoardAi = true;
    const tools = await createPlanTools(
      ctxWith(async () => ({ flags: {} })),
      "org_1",
    );
    expect(Object.keys(tools)).toEqual(["ORGANIZATION_PLAN_OBJECTIVE_SET"]);
  });

  test("registers the goal tools instead while Plan goals are on", async () => {
    canUseBoardAi = true;
    const tools = await createPlanTools(
      ctxWith(async () => ({ flags: { plan_goals_enabled: true } })),
      "org_1",
    );
    expect(Object.keys(tools)).toEqual([
      "PLAN_GOAL_LIST",
      "PLAN_GOAL_CREATE",
      "PLAN_ACTIVE_GOAL_SET",
    ]);
  });

  test("leaves Plan goals out while the board AI is unavailable", async () => {
    // Plan goals on, but the org cannot use the board AI: the whole set is withheld.
    canUseBoardAi = false;
    expect(
      await createPlanTools(
        ctxWith(async () => ({ flags: { plan_goals_enabled: true } })),
        "org_1",
      ),
    ).toEqual({});
  });

  test("leaves it out while the board AI is unavailable", async () => {
    canUseBoardAi = false;
    expect(
      await createPlanTools(
        ctxWith(async () => ({})),
        "org_1",
      ),
    ).toEqual({});
  });

  test("leaves it out when the settings read fails, instead of failing the turn", async () => {
    canUseBoardAi = true;
    const tools = await createPlanTools(
      ctxWith(() => Promise.reject(new Error("db down"))),
      "org_1",
    );
    expect(tools).toEqual({});
  });
});
