import { describe, expect, it } from "bun:test";
// Load the tool registry first: trigger-remove reaches it through its
// imports, and importing the tool on its own hits that cycle
// mid-initialization.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import { AUTOMATION_TRIGGER_REMOVE } from "./trigger-remove";

const ORG = "org_1";

/** An automation, a built-in when `systemKey` is set, with one trigger. */
function contextWith(
  systemKey: string | null,
  trigger: {
    type?: string;
    connection_id: string | null;
    params: Record<string, unknown>;
  },
) {
  const removed: string[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: ORG, slug: "org-1" },
    access: { check: async () => {} },
    storage: {
      automations: {
        findTriggerById: async (id: string) => ({
          id,
          automation_id: "auto_1",
          type: "channel_trigger",
          event_type: "message",
          api_key_id: null,
          ...trigger,
          params: JSON.stringify(trigger.params),
        }),
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          name: "Automation",
          system_key: systemKey,
        }),
        removeTrigger: async (id: string) => {
          removed.push(id);
          return { success: true };
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, removed };
}

const remove = (ctx: StudioContext) =>
  AUTOMATION_TRIGGER_REMOVE.handler({ trigger_id: "trg_1" }, ctx);

describe("AUTOMATION_TRIGGER_REMOVE on a built-in", () => {
  it("removes a starter added to Dex", async () => {
    const { ctx, removed } = contextWith("dex", {
      connection_id: "chan_1",
      params: { conversation: true, conversation_ids: ["group-1"] },
    });
    expect(await remove(ctx)).toEqual({ success: true });
    expect(removed).toEqual(["trg_1"]);
  });

  it("refuses Dex's own, a direct chat's, and any other built-in's", async () => {
    for (const [systemKey, trigger] of [
      ["dex", { connection_id: null, params: { conversation: true } }],
      [
        "dex",
        {
          connection_id: "chan_1",
          params: {
            conversation: true,
            conversation_ids: ["dm-1"],
            thread_id: "thrd_1",
          },
        },
      ],
      [
        "implementer",
        { type: "board_column_transition", connection_id: null, params: {} },
      ],
    ] as const) {
      const { ctx, removed } = contextWith(systemKey, trigger);
      await expect(remove(ctx)).rejects.toThrow(
        /built-in automation's starters can't be changed/,
      );
      expect(removed).toEqual([]);
    }
  });
});
