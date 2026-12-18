/**
 * Thread Schema Definitions
 *
 * Zod schemas for Thread and ThreadMessage entities, following the collection pattern.
 */

import { z } from "zod";

import { THREAD_STATUSES } from "../entities.ts";
import { THREAD_RUNTIMES } from "./session-runtime.ts";

// ============================================================================
// Thread Message Schema
// ============================================================================

/**
 * Note: The `parts` field uses a permissive schema because ThreadMessage.parts
 * comes from AI SDK's UIMessage type, which includes many part types
 * (text, reasoning, tool-call, tool-result, dynamic-tool, file, etc.)
 * that evolve with the SDK. We rely on TypeScript types from storage/types.ts
 * for compile-time safety.
 */
export const ThreadMessageEntitySchema = z.object({
  id: z.string().describe("Unique message ID"),
  thread_id: z.string().describe("ID of the parent thread"),
  metadata: z.unknown().optional().describe("Optional message metadata"),
  parts: z
    .array(z.record(z.string(), z.unknown()))
    .describe("Message content parts (AI SDK UIMessagePart format)"),
  role: z.enum(["user", "assistant", "system"]).describe("Message role"),
  created_at: z.string().datetime().describe("Timestamp of creation"),
  updated_at: z.string().datetime().describe("Timestamp of last update"),
});

export type ThreadMessageEntity = z.infer<typeof ThreadMessageEntitySchema>;

// ============================================================================
// Thread Schema
// ============================================================================

const ThreadExpandedToolSchema = z.object({
  toolName: z.string().describe("Fully qualified tool name"),
  appId: z.string().describe("App ID that owns the tool"),
  args: z
    .record(z.string(), z.unknown())
    .describe("Arguments used when expanding the tool"),
  expandedAt: z.string().datetime().describe("When the tool was expanded"),
});

const ThreadMetadataSchema = z
  .object({
    expanded_tools: z.array(ThreadExpandedToolSchema).optional(),
    read_only: z
      .boolean()
      .optional()
      .describe(
        "The thread takes no further input (an autonomous run the user cannot continue)",
      ),
    runtime: z
      .enum(THREAD_RUNTIMES)
      .optional()
      .describe(
        "Session runtime, stamped once at creation and immutable afterwards: 'cms' is a sandbox-less content session, 'sandbox' a coding session with a pod. Absent only on threads created before the stamp existed.",
      ),
    source: z
      .enum(["jira"])
      .optional()
      .describe(
        "What started the run: 'jira' for a run the Jira integration dispatched when an issue entered an automated status. Absent for a person's thread.",
      ),
    jira_issue_key: z
      .string()
      .optional()
      .describe(
        "The Jira issue a 'jira' run works on, e.g. EX-12. Absent on a run started on several issues at once — see jira_issue_keys.",
      ),
    jira_issue_keys: z
      .array(z.string())
      .optional()
      .describe(
        "Every Jira issue a 'jira' run may act on. One entry for a run on one issue; several for a run a person started on a batch, whose Jira tools take an issueKey to say which.",
      ),
    jira_created_issue_keys: z
      .array(z.string())
      .optional()
      .describe(
        "The Jira issues a 'jira' run created itself, so a repeated create returns the one it made.",
      ),
    jira_connection_id: z
      .string()
      .optional()
      .describe(
        "The Jira channel connection whose credential a 'jira' run's tools use. Absent on a run from before triggers named one: the org's integration.",
      ),
    jira_board_id: z
      .string()
      .optional()
      .describe(
        "The Jira board a 'jira' run's tools reach beyond its own issues. Absent: the integration's board.",
      ),
  })
  .catchall(z.unknown());

export const ThreadEntitySchema = z.object({
  id: z.string().describe("Unique thread ID"),
  organization_id: z.string().describe("Organization this thread belongs to"),
  title: z.string().describe("Thread title"),
  description: z.string().nullable().describe("Thread description"),
  created_at: z.string().datetime().describe("Timestamp of creation"),
  updated_at: z.string().datetime().describe("Timestamp of last update"),
  hidden: z.boolean().optional().describe("Whether the thread is hidden"),
  status: z
    .enum([...THREAD_STATUSES, "expired"])
    .describe(
      "Thread execution status. 'expired' is virtual -- computed at read time for stale in_progress threads",
    ),
  created_by: z.string().describe("User ID who created the thread"),
  updated_by: z
    .string()
    .optional()
    .describe("User ID who last updated the thread"),
  virtual_mcp_id: z
    .string()
    .optional()
    .describe("Virtual MCP (agent) this thread was initiated with"),
  trigger_id: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Automation trigger that created this thread; null/absent for human-initiated threads.",
    ),
  branch: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Git branch this thread is pinned to (repository-linked projects only)",
    ),
  harness_id: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Pinned on first message; selects which harness runs the thread (e.g. 'claude-code', 'codex', 'decopilot').",
    ),
  metadata: ThreadMetadataSchema.optional().describe(
    "Free-form per-thread UI state (e.g. expanded_tools)",
  ),
  // Typed as a loose record to stay compatible with the Kysely storage type
  // (Thread.run_config: Record<string, unknown> | null). Callers that need the
  // typed shape should parse with PersistedRunConfigSchema from run-config.ts.
  run_config: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe("Persisted run configuration (contains agent and model info)"),
});

export type ThreadEntity = z.infer<typeof ThreadEntitySchema>;

// ============================================================================
// Create/Update Schemas
// ============================================================================

/** Plenty for a `<prefix>_<nanoid>` id or a caller-supplied custom one. */
export const MAX_THREAD_ID_LENGTH = 128;
/** Above git's practical ref-name limit, well under the column's unbounded text type. */
export const MAX_THREAD_BRANCH_LENGTH = 255;

export const ThreadCreateDataSchema = z.object({
  id: z
    .string()
    .max(MAX_THREAD_ID_LENGTH)
    .optional()
    .describe("Optional custom ID for the thread"),
  title: z.string().optional().describe("Thread title"),
  description: z.string().nullish().describe("Thread description"),
  virtual_mcp_id: z
    .string()
    .describe("Virtual MCP (agent) this thread is bound to"),
  branch: z
    .string()
    .min(1)
    .max(MAX_THREAD_BRANCH_LENGTH)
    .optional()
    .describe(
      "Preferred branch. Used only when the vMCP has a repository; ignored otherwise. When omitted, the server picks the most-recently-touched branch from the user's sandboxMap, falling back to a freshly generated name.",
    ),
  runtime: z
    .enum(THREAD_RUNTIMES)
    .optional()
    .describe(
      "Session runtime for the new thread, honored verbatim and immutable for the thread's life. 'sandbox' starts a coding session even on a Fast Preview project, sharing the given branch (it continues the CMS draft). Omitted ⇒ stamped with the project's default (Fast Preview capable ⇒ 'cms', else 'sandbox').",
    ),
});

export type ThreadCreateData = z.infer<typeof ThreadCreateDataSchema>;

export const ThreadUpdateDataSchema = z.object({
  title: z.string().optional().describe("New thread title"),
  description: z.string().nullish().describe("New thread description"),
  hidden: z.boolean().optional().describe("Whether the thread is hidden"),
  status: z
    .enum(THREAD_STATUSES)
    .optional()
    .describe(
      "New thread status (user-set override). 'expired' is a computed virtual status and cannot be set directly.",
    ),
  metadata: ThreadMetadataSchema.superRefine((metadata, ctx) => {
    if ("sandboxMap" in metadata) {
      ctx.addIssue({
        code: "custom",
        path: ["sandboxMap"],
        message: "sandboxMap is managed by the sandbox lifecycle",
      });
    }
  })
    .optional()
    .describe("Full replacement of the thread's user-managed metadata"),
  branch: z
    .string()
    .min(1)
    .max(MAX_THREAD_BRANCH_LENGTH)
    .nullish()
    .describe("New git branch for this thread"),
  virtual_mcp_id: z
    .string()
    .optional()
    .describe(
      "Re-point the thread at a different agent. Only meaningful for an unsent thread (changing the recipient of a new chat); the UI restricts it accordingly.",
    ),
});

export type ThreadUpdateData = z.infer<typeof ThreadUpdateDataSchema>;
