/**
 * COLLECTION_THREAD_MESSAGES_LIST Tool
 *
 * List all messages for a specific thread.
 */

import {
  CollectionListInputSchema,
  createCollectionListOutputSchema,
  type WhereExpression,
} from "@decocms/bindings/collections";
import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import { requireOrganization } from "../../core/studio-context";
import { ThreadMessageEntitySchema } from "@decocms/shared/thread/schema";
import { threadHiddenByRunScope } from "./run-scope";

/**
 * Extract threadId from where clause (backward compat)
 */
export function extractThreadIdFromWhere(
  where: WhereExpression | undefined,
): string | null {
  if (!where) return null;
  if (
    "field" in where &&
    where.field[0] === "thread_id" &&
    where.operator === "eq"
  ) {
    return String(where.value);
  }
  if (
    "conditions" in where &&
    (where.operator === "and" || where.operator === "or")
  ) {
    for (const condition of where.conditions) {
      const found = extractThreadIdFromWhere(condition);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Input schema with top-level thread_id
 */
const ListMessagesInputSchema = CollectionListInputSchema.extend({
  thread_id: z
    .string()
    .optional()
    .describe("ID of the thread to list messages for (required)"),
});

/**
 * Output schema for thread messages list
 */
const ListMessagesOutputSchema = createCollectionListOutputSchema(
  ThreadMessageEntitySchema,
);

export const COLLECTION_THREAD_MESSAGES_LIST = defineTool({
  name: "COLLECTION_THREAD_MESSAGES_LIST",
  description:
    "List messages in a thread with pagination. Requires thread_id. Returns messages in chronological order.",
  annotations: {
    title: "List Thread Messages",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: ListMessagesInputSchema,
  outputSchema: ListMessagesOutputSchema,

  handler: async (input, ctx) => {
    requireOrganization(ctx);

    await ctx.access.check();

    // Use top-level thread_id, fall back to extracting from where clause
    const taskId = input.thread_id ?? extractThreadIdFromWhere(input.where);
    if (!taskId) {
      throw new Error(
        "thread_id is required (provide as top-level param or in where clause)",
      );
    }

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 100;

    // Translate the first orderBy direction into storage's sort param.
    // The storage layer only supports created_at ordering, so we look at
    // the first orderBy entry's direction (typically `created_at desc`
    // for chat pagination). Default asc preserves the prior behavior
    // when no orderBy is supplied.
    const sort: "asc" | "desc" = input.orderBy?.[0]?.direction ?? "asc";

    // `get` is org-scoped — it authorizes the thread for the bound org AND
    // tells us the storage version (R23: no access widening). v2 threads fold
    // their append-only `thread_message_parts`; v1 threads read the frozen
    // `thread_messages` table, unchanged.
    const thread = await ctx.storage.threads.get(taskId);
    // A thread out of a run's scope reads as one that isn't there.
    if (!thread || (await threadHiddenByRunScope(ctx, thread.id))) {
      return { items: [], totalCount: 0, hasMore: false };
    }

    if (thread.message_storage_version === 2) {
      const { messages, total } = await ctx.storage.threads
        .messageParts()
        // The chat read: a turn being written step by step has to be visible
        // WHILE it runs, not only once its finish anchor lands. Every other
        // caller reconciles against settled messages and keeps the default.
        .loadWindow(taskId, { limit, offset, includeInFlight: true });
      return {
        items: messages.map((m) => ({
          id: m.id,
          thread_id: taskId,
          role: m.role,
          parts: m.parts as Record<string, unknown>[],
          // Folded from the finish-anchor row (usage, codingAgentSessionId, …).
          metadata: m.metadata ?? null,
          created_at: m.created_at,
          updated_at: m.created_at,
        })),
        totalCount: total,
        hasMore: offset + limit < total,
      };
    }

    const { messages, total } = await ctx.storage.threads.listMessages(taskId, {
      limit,
      offset,
      sort,
    });

    const hasMore = offset + limit < total;

    return {
      items: messages,
      totalCount: total,
      hasMore,
    };
  },
});
