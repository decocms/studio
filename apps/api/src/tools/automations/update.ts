/**
 * AUTOMATION_UPDATE Tool
 *
 * Updates automation fields. When the active state changes, configures
 * event triggers on their MCP connections accordingly.
 */

import { setFlagBackedActive } from "../../automations/builtin";
import { z } from "zod";
import { syncAutomationActiveChanged } from "../../automations/dbos-sync";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import { ChatTierSchema } from "@decocms/shared/organization/schema";
import { configureTriggerOnMcp } from "./configure-trigger";
import { normalizeMessages } from "./normalize-messages";
import { serializeToolCall } from "./tool-call";
import { ToolCallSchema, ToolsAllowlistSchema } from "./trigger-schema";

/** Fields that change what a run does, which runs as the creator. */
const RUN_FIELDS = [
  "messages",
  "models",
  "tools",
  "temperature",
  "maxAgentSteps",
  "tool_call",
] as const;

export const AUTOMATION_UPDATE = defineTool({
  name: "AUTOMATION_UPDATE",
  description:
    "Update an automation's config. Toggling active state reconfigures event triggers on MCPs.",
  annotations: {
    title: "Update Automation",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string(),
    name: z.string().min(1).max(255).optional(),
    active: z.boolean().optional(),
    messages: z
      .union([
        z.string(),
        z.array(
          z.looseObject({
            id: z.string().optional(),
            role: z.enum(["user", "assistant", "system"]),
            parts: z.array(z.record(z.string(), z.unknown())),
            metadata: z.unknown().optional(),
          }),
        ),
      ])
      .optional(),
    models: z
      .object({
        tier: ChatTierSchema,
        modelId: z.string().optional(),
        credentialId: z.string().optional(),
      })
      .loose()
      .optional(),
    // null clears the allowlist (= all tools); an array sets it; omitting
    // leaves the stored value untouched.
    tools: ToolsAllowlistSchema.nullable().optional(),
    // Parent agent-loop step cap. null resets to the platform default
    // (PARENT_STEP_LIMIT); a number sets it; omitting leaves it untouched.
    maxAgentSteps: z.number().int().min(1).max(100).nullable().optional(),
    temperature: z.number().optional(),
    // Replaces the tool a fire calls. Only for an automation created with
    // `tool_call`; switching between agent and tool call means a new one.
    tool_call: ToolCallSchema.optional(),
  }),
  outputSchema: z.object({
    id: z.string(),
    name: z.string(),
    active: z.boolean(),
    updated_at: z.string(),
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
    const { id: _id, active: _active, ...edits } = input;
    if (
      existing.system_key &&
      Object.values(edits).some((value) => value !== undefined)
    ) {
      throw new Error("Built-in automations can only be turned on or off.");
    }

    if (
      (input.tool_call !== undefined && !existing.tool_call) ||
      (input.messages !== undefined && existing.tool_call)
    ) {
      throw new Error(
        "An automation either calls a tool (tool_call) or runs an agent (messages); create a new one to switch.",
      );
    }

    // A run acts as the creator (their identity, role and model credential),
    // so only they may change what it does. Anyone else with access may still
    // rename it or turn it on and off.
    const runEdits = RUN_FIELDS.filter((field) => input[field] !== undefined);
    if (runEdits.length > 0 && getUserId(ctx) !== existing.created_by) {
      throw new Error(
        `Only the creator can change an automation's ${runEdits.join(", ")}.`,
      );
    }

    // The Reviewer's switch is still the org's review flag.
    if (
      input.active !== undefined &&
      (await setFlagBackedActive(ctx, existing, input.active))
    ) {
      return {
        id: existing.id,
        name: existing.name,
        active: input.active,
        updated_at: existing.updated_at,
      };
    }

    // Build update payload
    const updateData: Record<string, unknown> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.active !== undefined) updateData.active = input.active;
    if (input.messages !== undefined) {
      const normalizedMessages = normalizeMessages(input.messages);
      updateData.messages = JSON.stringify(normalizedMessages);
    }
    if (input.tool_call !== undefined)
      updateData.tool_call = await serializeToolCall(
        ctx,
        organization.id,
        input.tool_call,
      );
    if (input.models !== undefined)
      updateData.models = JSON.stringify(input.models);
    if (input.tools !== undefined)
      updateData.tools =
        input.tools === null ? null : JSON.stringify(input.tools);
    if (input.temperature !== undefined)
      updateData.temperature = input.temperature;
    if (input.maxAgentSteps !== undefined)
      updateData.max_agent_steps = input.maxAgentSteps;
    const automation = await ctx.storage.automations.update(
      input.id,
      organization.id,
      updateData,
    );

    // When active state changes, configure event triggers AND pause/resume
    // the DBOS schedules tied to cron triggers — DBOS schedules fire even
    // when the workflow body would short-circuit on active=false, so we
    // pause to avoid wasting workflow records.
    if (input.active !== undefined && input.active !== existing.active) {
      const triggers = await ctx.storage.automations.listTriggers(
        automation.id,
      );
      const eventTriggers = triggers.filter((t) => t.type === "event");

      await Promise.allSettled(
        eventTriggers.map(async (trigger) => {
          const result = await configureTriggerOnMcp(
            ctx,
            trigger,
            input.active!,
          );
          if (!result.success) {
            console.warn(
              `Failed to configure trigger ${trigger.id}: ${result.error}`,
            );
          }
        }),
      );

      await syncAutomationActiveChanged(triggers, input.active);
    }

    return {
      id: automation.id,
      name: automation.name,
      active: automation.active,
      updated_at: automation.updated_at,
    };
  },
});
