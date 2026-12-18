import { agentKeyCovers } from "@/mcp-clients/outbound/transports/auth";
import type { StudioContext } from "@/core/studio-context";
import { type ToolCall } from "./trigger-schema";

/**
 * The JSON stored in `automations.tool_call`. A fire runs the tool as the
 * automation's creator, so whoever saves it must already be allowed to call
 * that tool on that connection: the same check the proxy makes
 * (`AuthTransport.authorizeToolCall`), or saving would lend the creator's
 * authority to the editor.
 */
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
  const allowed =
    (await ctx.access.canGrant({
      [connection.id]: [toolCall.tool],
    })) || (await agentKeyCovers(ctx, connection.id, toolCall.tool));
  if (!allowed) {
    throw new Error(
      `You can't call ${toolCall.tool} on this connection, so it can't be an automation's tool_call.`,
    );
  }
  return JSON.stringify(toolCall);
}
