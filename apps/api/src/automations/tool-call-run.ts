/**
 * A fire of an automation with a `tool_call`: the one tool is called directly,
 * as the automation's creator (`studioCtx`), with no agent and no model.
 */

import type { StudioContext } from "@/core/studio-context";
import { MCP_TOOL_CALL_TIMEOUT_MS } from "@/core/constants";
import { clientFromConnection } from "@/mcp-clients";
import { parseToolCall } from "@/tools/automations/trigger-schema";
import type { Automation } from "@/storage/types";

const ERROR_MAX_LENGTH = 500;

export type ToolCallOutcome = { ok: true } | { ok: false; error: string };

/** Never throws: a failed call is an outcome the run records. Not retried, as
 *  the tool may not be idempotent. */
export async function runAutomationToolCall(
  studioCtx: StudioContext,
  automation: Automation,
  openClient: typeof clientFromConnection = clientFromConnection,
): Promise<ToolCallOutcome> {
  try {
    const toolCall = parseToolCall(automation.tool_call);
    if (!toolCall) return { ok: false, error: "Automation has no tool_call" };

    const connection = await studioCtx.storage.connections.findById(
      toolCall.connection_id,
      automation.organization_id,
    );
    if (
      !connection ||
      connection.organization_id !== automation.organization_id
    ) {
      return { ok: false, error: "Connection not found" };
    }

    const client = await openClient(connection, studioCtx);
    try {
      const result = await client.callTool(
        { name: toolCall.tool, arguments: toolCall.arguments },
        undefined,
        { timeout: MCP_TOOL_CALL_TIMEOUT_MS },
      );
      if (result.isError) {
        const text = Array.isArray(result.content)
          ? result.content.find(
              (part): part is { type: "text"; text: string } =>
                part?.type === "text" && typeof part.text === "string",
            )?.text
          : undefined;
        return { ok: false, error: truncate(text ?? "Tool returned an error") };
      }
      return { ok: true };
    } finally {
      await client.close().catch(() => {});
    }
  } catch (err) {
    return {
      ok: false,
      error: truncate(err instanceof Error ? err.message : String(err)),
    };
  }
}

function truncate(message: string): string {
  return message.length > ERROR_MAX_LENGTH
    ? `${message.slice(0, ERROR_MAX_LENGTH)}…`
    : message;
}
