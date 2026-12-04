import { describe, expect, it, mock } from "bun:test";

// The Plan page gate is `orgCanUseBoardAi` (kanban feature + AI budget), tested
// on its own in plan-feature-gate.test.ts. Here we only assert this tool is
// gated by it, so we mock it and drive the yes/no.
let canUseBoardAi = false;
mock.module("@/core/board-ai", () => ({
  orgCanUseBoardAi: () => Promise.resolve(canUseBoardAi),
}));

const { PLAN_GOAL_SUGGEST } = await import("./suggest");

function makeCtx() {
  return {
    auth: { user: { id: "user-1" } },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}), getRole: () => "member" },
    storage: {},
  } as unknown as Parameters<typeof PLAN_GOAL_SUGGEST.handler>[1];
}

describe("PLAN_GOAL_SUGGEST", () => {
  it("refuses unless the org can use the board AI", async () => {
    canUseBoardAi = false;
    await expect(PLAN_GOAL_SUGGEST.handler({}, makeCtx())).rejects.toThrow(
      /cannot use/,
    );
  });
});
