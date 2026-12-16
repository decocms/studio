/**
 * AUTOMATION_DELETE Tool
 *
 * Deletes an automation. Before deleting, disables all event triggers
 * on their MCP connections (best-effort). After deleting, revokes the API
 * keys its webhook triggers owned (the cascade drops the trigger rows but
 * not the Better Auth keys they point at).
 */

import { z } from "zod";
import { syncAutomationDeleted } from "../../automations/dbos-sync";
import { posthog } from "../../posthog";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import { configureTriggerOnMcp } from "./configure-trigger";
import { revokeWebhookTriggerKey } from "./webhook-trigger";

export const AUTOMATION_DELETE = defineTool({
  name: "AUTOMATION_DELETE",
  description:
    "Permanently delete an automation. Disables all event triggers on connected MCPs first and revokes its webhook triggers' tokens.",
  annotations: {
    title: "Delete Automation",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();

    // Verify automation exists and belongs to org
    const existing = await ctx.storage.automations.findById(
      input.id,
      organization.id,
    );
    if (!existing) {
      throw new Error("Automation not found");
    }
    if (existing.system_key) {
      throw new Error(
        "Built-in automations can't be deleted. Turn it off instead.",
      );
    }

    // Disable all event triggers on their MCP connections (best-effort)
    const triggers = await ctx.storage.automations.listTriggers(input.id);
    const eventTriggers = triggers.filter((t) => t.type === "event");

    await Promise.allSettled(
      eventTriggers.map(async (trigger) => {
        const result = await configureTriggerOnMcp(ctx, trigger, false);
        if (!result.success) {
          console.warn(
            `Failed to disable trigger ${trigger.id}: ${result.error}`,
          );
        }
      }),
    );

    // Delete the automation (cascading delete removes triggers)
    const { success } = await ctx.storage.automations.delete(
      input.id,
      organization.id,
    );

    // Drop schedules for every cron trigger. The DB cascade is invisible to
    // DBOS so we delete here rather than waiting for the boot-time reconciler.
    await syncAutomationDeleted(triggers);

    // The cascade removed the webhook triggers but not their API keys.
    // Revoke them the way AUTOMATION_TRIGGER_REMOVE does, one at a time so a
    // missing key doesn't stop the others.
    if (success) {
      for (const trigger of triggers) {
        await revokeWebhookTriggerKey(ctx, trigger, "automation-delete");
      }
    }

    const userId = getUserId(ctx);
    if (userId) {
      posthog.capture({
        distinctId: userId,
        event: "automation_deleted",
        groups: { organization: organization.id },
        properties: {
          organization_id: organization.id,
          automation_id: input.id,
          trigger_count: triggers.length,
        },
      });
    }

    return { success };
  },
});
