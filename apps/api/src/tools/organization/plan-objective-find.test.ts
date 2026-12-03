import { describe, expect, it, mock } from "bun:test";
import { ORGANIZATION_PLAN_OBJECTIVE_FIND } from "./plan-objective-find";

function makeCtx(keys: Array<{ providerId: string }>) {
  const list = mock(async () => keys);
  const ctx = {
    auth: { user: { id: "user-1" } },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}) },
    storage: { aiProviderKeys: { list } },
  } as unknown as Parameters<
    typeof ORGANIZATION_PLAN_OBJECTIVE_FIND.handler
  >[1];
  return { ctx, list };
}

describe("ORGANIZATION_PLAN_OBJECTIVE_FIND", () => {
  it("refuses unless the AI service is on", async () => {
    // No keys, and a non-hosted (coding-agent) key: neither is the AI service.
    for (const keys of [[], [{ providerId: "claude-code" }]]) {
      const { ctx, list } = makeCtx(keys);
      await expect(
        ORGANIZATION_PLAN_OBJECTIVE_FIND.handler({}, ctx),
      ).rejects.toThrow(/not enabled/);
      expect(list).toHaveBeenCalledWith({ organizationId: "org-a" });
    }
  });
});
