import { describe, expect, it, mock } from "bun:test";

// The Plan page gate is `orgCanUseBoardAi` (kanban feature + AI budget), tested
// on its own in plan-feature-gate.test.ts. Here we only assert this tool is
// gated by it, so we mock it and drive the yes/no.
let canUseBoardAi = false;
mock.module("../../core/board-ai", () => ({
  orgCanUseBoardAi: () => Promise.resolve(canUseBoardAi),
}));

const { ORGANIZATION_PLAN_OBJECTIVE_FIND } = await import(
  "./plan-objective-find"
);

function makeCtx() {
  return {
    auth: { user: { id: "user-1" } },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}) },
    storage: {},
  } as unknown as Parameters<
    typeof ORGANIZATION_PLAN_OBJECTIVE_FIND.handler
  >[1];
}

describe("ORGANIZATION_PLAN_OBJECTIVE_FIND", () => {
  it("refuses unless the org can use the board AI", async () => {
    canUseBoardAi = false;
    await expect(
      ORGANIZATION_PLAN_OBJECTIVE_FIND.handler({}, makeCtx()),
    ).rejects.toThrow(/cannot use/);
  });
});
