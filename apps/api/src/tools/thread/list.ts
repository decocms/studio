/**
 * COLLECTION_THREADS_LIST Tool
 *
 * List all threads in the organization with collection binding compliance.
 * Supports filtering, sorting, and pagination.
 */

import {
  CollectionListInputSchema,
  createCollectionListOutputSchema,
} from "@decocms/bindings/collections";
import { defineTool } from "../../core/define-tool";
import { runScopeFromApiKey } from "../../core/run-scope";
import { requireOrganization } from "../../core/studio-context";
import { normalizeThreadForResponse } from "./helpers";
import { ThreadEntitySchema } from "@decocms/shared/thread/schema";
import { z } from "zod";
import { threadsHiddenByRunScope } from "./run-scope";

const ThreadListInputSchema = CollectionListInputSchema.extend({
  where: z
    .object({
      created_by: z.string().optional(),
      trigger_ids: z.array(z.string().max(128)).max(1000).optional(),
      virtual_mcp_id: z.string().optional(),
      /** Show archived (hidden=true) threads instead of open ones */
      hidden: z.boolean().optional(),
      /** Filter by presence of a trigger_id (automation-owned) */
      has_trigger: z.boolean().optional(),
    })
    .optional(),
  startDate: z
    .string()
    .datetime()
    .optional()
    .describe("Filter threads updated at or after this ISO timestamp"),
  endDate: z
    .string()
    .datetime()
    .optional()
    .describe("Filter threads updated at or before this ISO timestamp"),
  search: z
    .string()
    .optional()
    .describe("Full-text search on thread title (case-insensitive)"),
  status: z
    .string()
    .optional()
    .describe("Filter by thread status (e.g. completed, failed, in_progress)"),
  userId: z
    .string()
    .optional()
    .describe("Filter by the user who created the thread"),
  agentId: z
    .string()
    .optional()
    .describe("Filter by agent (connection or virtual MCP) ID"),
  source: z
    .string()
    .optional()
    .describe(
      "Filter by what started the run (`metadata.source`), e.g. `jira` for runs the Jira integration dispatched",
    ),
});

/**
 * Output schema using the ThreadEntitySchema
 */
const ThreadListOutputSchema =
  createCollectionListOutputSchema(ThreadEntitySchema);

export const COLLECTION_THREADS_LIST = defineTool({
  name: "COLLECTION_THREADS_LIST",
  description: "List threads with filtering, sorting, and pagination.",
  annotations: {
    title: "List Threads",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: ThreadListInputSchema,
  outputSchema: ThreadListOutputSchema,

  handler: async (input, ctx) => {
    await ctx.access.check();
    const userId = ctx.auth.user?.id;
    if (!userId) {
      throw new Error("User ID required to list threads");
    }
    requireOrganization(ctx);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 100;

    const triggerIds = input.where?.trigger_ids;
    const virtualMcpId = input.where?.virtual_mcp_id;
    // "me" is a reserved value meaning "filter by the authenticated user"
    const createdBy =
      input.userId ??
      (input.where?.created_by === "me" ? userId : input.where?.created_by);

    const { threads, total } = triggerIds?.length
      ? await ctx.storage.threads.listByTriggerIds(triggerIds, {
          limit,
          offset,
        })
      : await ctx.storage.threads.list(createdBy, {
          limit,
          offset,
          virtualMcpId,
          startDate: input.startDate,
          endDate: input.endDate,
          search: input.search,
          status: input.status,
          agentId: input.agentId,
          includeArchived: input.where?.hidden,
          hasTrigger: input.where?.has_trigger,
          source: input.source,
        });

    const hasMore = offset + limit < total;

    const now = Date.now();

    // Filtered per page: a run pages on `hasMore`, and its total counts what
    // it has seen, not the threads it doesn't read.
    const scoped =
      runScopeFromApiKey(ctx.auth.apiKey?.metadata, ctx.organization?.id) !==
      null;
    const hidden = await threadsHiddenByRunScope(
      ctx,
      threads.map((thread) => thread.id),
    );
    const visible = threads.filter((thread) => !hidden.has(thread.id));

    return {
      items: visible.map((thread) => normalizeThreadForResponse(thread, now)),
      totalCount: scoped ? offset + visible.length : total,
      hasMore,
    };
  },
});
