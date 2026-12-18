/**
 * AUTOMATION_LIST Tool
 *
 * Lists automations for the current organization, including trigger counts.
 */

import { withBuiltinActive } from "../../automations/builtin";
import { z } from "zod";
import { parseToolCall } from "./trigger-schema";
import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";

export const AUTOMATION_LIST = defineTool({
  name: "AUTOMATION_LIST",
  description:
    "List automations with their status, triggers, and configuration.",
  annotations: {
    title: "List Automations",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    virtual_mcp_id: z.string().optional().nullable(),
  }),
  outputSchema: z.object({
    automations: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        active: z.boolean(),
        created_by: z.string(),
        created_at: z.string(),
        trigger_count: z.number(),
        nearest_next_run_at: z.string().nullable(),
        virtual_mcp_id: z.string(),
        system_key: z.string().nullable(),
        /** The tool a fire calls, when it calls one instead of running the agent. */
        tool_call: z
          .object({ connection_id: z.string(), tool: z.string() })
          .nullable(),
        /** Its board starters: each one's column and type. */
        board_triggers: z.array(
          z.object({
            type: z.enum([
              "board_column_transition",
              "board_pr_ready",
              "board_pr_merged",
            ]),
            column_key: z.string(),
          }),
        ),
      }),
    ),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();

    const automations = await withBuiltinActive(
      ctx,
      organization.id,
      await ctx.storage.automations.listWithTriggerCounts(
        organization.id,
        input.virtual_mcp_id,
      ),
    );

    const results = automations.map((automation) => {
      const toolCall = parseToolCall(automation.tool_call);
      return {
        id: automation.id,
        name: automation.name,
        active: automation.active,
        created_by: automation.created_by,
        created_at: automation.created_at,
        trigger_count: automation.trigger_count,
        nearest_next_run_at: automation.nearest_next_run_at,
        virtual_mcp_id: automation.virtual_mcp_id,
        system_key: automation.system_key,
        tool_call: toolCall && {
          connection_id: toolCall.connection_id,
          tool: toolCall.tool,
        },
        board_triggers: automation.board_triggers,
      };
    });

    return { automations: results };
  },
});
