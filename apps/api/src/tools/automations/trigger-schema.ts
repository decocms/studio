import { z } from "zod";

export const AutomationTriggerTypeSchema = z.enum([
  "cron",
  "event",
  "webhook",
  "board_column_transition",
  "board_pr_ready",
  "linked_chat_run",
  "board_pr_merged",
  "chat_pr_opened",
  "card_mention",
  // Taken as input only: AUTOMATION_TRIGGER_ADD stores it as a
  // `channel_trigger` on Jira's `issue_transitioned` (migration 324 moved
  // the stored ones).
  "jira_transition",
  "github_pull_request",
  "alert_opened",
  // Taken as input only: AUTOMATION_TRIGGER_ADD stores it as
  // `channel_trigger` rows, conversation on.
  "channel_message",
  "channel_trigger",
]);

// tools is an allowlist of tool names, stored as JSON text; bound it.
const TOOLS_ALLOWLIST_MAX_ENTRIES = 200;
const TOOLS_ALLOWLIST_MAX_STRING_LENGTH = 200;

export const ToolsAllowlistSchema = z
  .array(z.string().max(TOOLS_ALLOWLIST_MAX_STRING_LENGTH))
  .max(TOOLS_ALLOWLIST_MAX_ENTRIES);

// A fire calls this tool itself, with these arguments, as the automation's
// creator. Stored as JSON text, so the arguments are size-capped.
const TOOL_CALL_ARGUMENTS_MAX_BYTES = 16 * 1024;

export const ToolCallSchema = z.object({
  connection_id: z.string().min(1),
  tool: z.string().trim().min(1).max(256),
  arguments: z
    .record(z.string(), z.unknown())
    .default({})
    .refine(
      (args) =>
        new TextEncoder().encode(JSON.stringify(args)).length <=
        TOOL_CALL_ARGUMENTS_MAX_BYTES,
      {
        message: `arguments must be at most ${TOOL_CALL_ARGUMENTS_MAX_BYTES} bytes of JSON`,
      },
    ),
});

export type ToolCall = z.infer<typeof ToolCallSchema>;

/** The stored `tool_call` column, or null when the automation runs an agent. */
export function parseToolCall(stored: string | null): ToolCall | null {
  return stored ? ToolCallSchema.parse(JSON.parse(stored)) : null;
}
