import type { StudioContext } from "@/core/studio-context";
import { type ToolCall } from "./trigger-schema";

/** The JSON stored in `automations.tool_call`, once its connection is known to
 *  be one of the organization's. */
export async function serializeToolCall(
  ctx: StudioContext,
  organizationId: string,
  toolCall: ToolCall,
): Promise<string> {
  const connection = await ctx.storage.connections.findById(
    toolCall.connection_id,
    organizationId,
  );
  if (!connection || connection.organization_id !== organizationId) {
    throw new Error(
      "tool_call.connection_id is not a connection of this organization",
    );
  }
  return JSON.stringify(toolCall);
}
