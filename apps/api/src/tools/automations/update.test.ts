import { describe, expect, it } from "bun:test";
// Load the tool registry first: update reaches it through its imports, and
// importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import { AUTOMATION_UPDATE } from "./update";

const ORG = "org_1";
const CREATOR = "user_creator";

/** An agent automation created by `CREATOR`, edited by `callerId`. */
function contextFor(callerId: string) {
  const updates: Record<string, unknown>[] = [];
  const ctx = {
    auth: { user: { id: callerId } },
    organization: { id: ORG, slug: "org-1" },
    access: { check: async () => {} },
    storage: {
      automations: {
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          name: "Nightly report",
          active: true,
          system_key: null,
          tool_call: null,
          created_by: CREATOR,
        }),
        update: async (
          id: string,
          _org: string,
          data: Record<string, unknown>,
        ) => {
          updates.push(data);
          return {
            id,
            name: (data.name as string) ?? "Nightly report",
            active: true,
            updated_at: "2027-01-01T00:00:00.000Z",
          };
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, updates };
}

const update = (ctx: StudioContext, input: Record<string, unknown>) =>
  AUTOMATION_UPDATE.handler(
    { id: "auto_1", ...input } as Parameters<
      typeof AUTOMATION_UPDATE.handler
    >[0],
    ctx,
  );

describe("AUTOMATION_UPDATE by someone other than the creator", () => {
  it("refuses every field that changes what the run does", async () => {
    for (const input of [
      { messages: "Do something else" },
      { tools: null },
      { models: { tier: "smart", credentialId: "cred_1" } },
      { temperature: 1 },
      { maxAgentSteps: 100 },
    ]) {
      const { ctx, updates } = contextFor("user_teammate");
      await expect(update(ctx, input)).rejects.toThrow(
        "Only the creator can change",
      );
      expect(updates).toEqual([]);
    }
  });

  it("still lets them rename it", async () => {
    const { ctx, updates } = contextFor("user_teammate");
    await update(ctx, { name: "Renamed" });
    expect(updates).toEqual([{ name: "Renamed" }]);
  });
});

describe("AUTOMATION_UPDATE by the creator", () => {
  it("changes the prompt and tools", async () => {
    const { ctx, updates } = contextFor(CREATOR);
    await update(ctx, { messages: "New prompt", tools: null });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toHaveProperty("messages");
    expect(updates[0]).toHaveProperty("tools", null);
  });
});
