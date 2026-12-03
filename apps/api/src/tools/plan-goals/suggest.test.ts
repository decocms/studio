import { describe, expect, it, mock } from "bun:test";
import { PLAN_GOAL_SUGGEST } from "./suggest";

function makeCtx(keys: Array<{ providerId: string }>) {
  const list = mock(async () => keys);
  const ctx = {
    auth: { user: { id: "user-1" } },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}), getRole: () => "member" },
    storage: { aiProviderKeys: { list } },
  } as unknown as Parameters<typeof PLAN_GOAL_SUGGEST.handler>[1];
  return { ctx, list };
}

describe("PLAN_GOAL_SUGGEST", () => {
  it("refuses unless the AI service is on", async () => {
    // No keys, and a non-hosted (coding-agent) key: neither is the AI service.
    for (const keys of [[], [{ providerId: "claude-code" }]]) {
      const { ctx, list } = makeCtx(keys);
      await expect(PLAN_GOAL_SUGGEST.handler({}, ctx)).rejects.toThrow(
        /not enabled/,
      );
      expect(list).toHaveBeenCalledWith({ organizationId: "org-a" });
    }
  });
});
