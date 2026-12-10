import { CANONICAL_COLUMNS } from "@decocms/shared/task-board";
import { taskKey } from "@decocms/shared/task-key";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import {
  isCardInVisibleProject,
  resolveHiddenProjectIds,
} from "@/core/project-scope";
import { requireAuth } from "@/core/studio-context";
import type { TaskBoardItem } from "@/storage/types";
import { listRepoScopeLabels } from "@decocms/shared/github-repo-scope";
import { TaskBoardItemSchema, TaskBoardItemStatusSchema } from "./schema";
import { hiddenByRunScope } from "./run-scope-filter";
import { recoverStalledTasks } from "./stall-recovery";
import { withOrgOverride } from "./with-org-override";

/** A board column as the client renders it — mirrors `BoardColumn` in shared. */
const BoardColumnSchema = z.object({
  key: z.string(),
  title: z.string(),
  position: z.number(),
});

/** A card in a few fields: enough to tell cards apart and see where each is. */
const CompactTaskBoardItemSchema = z.object({
  id: z.string(),
  /** The card's human key (`DECO-01`); null for a card without one. */
  key: z.string().nullable(),
  title: z.string(),
  status: TaskBoardItemStatusSchema,
  assigneeId: z.string().nullable(),
  parentId: z.string().nullable(),
  isEpic: z.boolean(),
  updatedAt: z.string().datetime(),
});

function compactItem(
  item: TaskBoardItem,
  orgSlug: string | undefined,
): z.infer<typeof CompactTaskBoardItemSchema> {
  return {
    id: item.id,
    key: orgSlug ? taskKey(orgSlug, item.keySeq) : null,
    title: item.title,
    status: item.status,
    assigneeId: item.assigneeId,
    parentId: item.parentId,
    isEpic: item.isEpic,
    updatedAt: item.updatedAt,
  };
}

const TASK_BOARD_ITEM_LIST_TOOL = defineTool({
  name: "TASK_BOARD_ITEM_LIST",
  description:
    "List all task board items for the organization, plus the `owner/name` " +
    "repos this organization has imported (the valid values for a task's " +
    "`repo` field). Narrow it with `parentId` (the cards filed under one " +
    "card) and `status` (cards in any of these lanes); `fields: " +
    '"compact"` returns each card in a few fields under `compactItems`, ' +
    "with `items` empty.",
  annotations: {
    title: "List Task Board Items",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    parentId: z
      .string()
      .min(1)
      .optional()
      .describe("Only the cards filed directly under this card."),
    status: z
      .array(TaskBoardItemStatusSchema)
      .min(1)
      .optional()
      .describe("Only cards in one of these lanes."),
    fields: z
      .enum(["full", "compact"])
      .default("full")
      .describe(
        '"compact": each card as id, key, title, status, assignee, parent and last update, under `compactItems`.',
      ),
  }),
  outputSchema: z.object({
    /** Every card in full; empty when `fields` is "compact". */
    items: z.array(TaskBoardItemSchema),
    /** Present only when `fields` is "compact". */
    compactItems: z.array(CompactTaskBoardItemSchema).optional(),
    // The repo picker's option set — the valid values for a task's `repo`.
    repos: z.array(z.string()),
    // The board's columns, left to right — its whole vocabulary.
    columns: z.array(BoardColumnSchema),
    // Cards a demo org froze: past work to show, never to run or preview live.
    demoFrozenItemIds: z.array(z.string()),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();

    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      throw new Error(
        "Organization ID required (no active organization in context)",
      );
    }

    const [
      allItems,
      { items: githubConnections },
      repositories,
      hidden,
      frozen,
    ] = await Promise.all([
      ctx.storage.taskBoard.list(organizationId, {
        parentId: input.parentId,
        statuses: input.status,
      }),
      ctx.storage.connections.list(organizationId, { slug: "mcp-github" }),
      ctx.storage.repositories.listByOrg(organizationId),
      resolveHiddenProjectIds(ctx),
      ctx.storage.demoBoard.frozenItemIds(organizationId),
    ]);
    const outOfRunScope = await hiddenByRunScope(
      ctx,
      organizationId,
      allItems.map((item) => item.id),
    );
    const items = allItems.filter(
      (item) =>
        isCardInVisibleProject(hidden, item) && !outOfRunScope.has(item.id),
    );
    /**
     * Both eras, deduped: the org's first-class repositories and the legacy
     * repo-scoped connections. A GitLab-only org has no connection at all, so
     * reading only those was what left its board with no repository filter.
     */
    const repos = [
      ...new Set([
        ...repositories.map((repository) => repository.path),
        ...listRepoScopeLabels(githubConnections),
      ]),
    ];

    // Opening the board is the stall-recovery trigger: re-run the thread-finish
    // decision over the list we just loaded, for the cards whose finish hook
    // missed. Fire-and-forget — a stuck card must not slow down or break the
    // read, and the returned list is deliberately the pre-recovery one (the
    // moves broadcast over SSE, which is how the board already learns them).
    // A narrowed read is not the board being opened.
    if (input.parentId === undefined && input.status === undefined) {
      void recoverStalledTasks(
        ctx,
        allItems.filter((item) => !frozen.has(item.id)),
      );
    }

    const orgSlug = ctx.organization?.slug;
    return {
      ...(input.fields === "compact"
        ? {
            items: [],
            compactItems: items.map((item) => compactItem(item, orgSlug)),
          }
        : { items }),
      repos,
      columns: CANONICAL_COLUMNS,
      demoFrozenItemIds: [...frozen],
    };
  },
});

/** Exported already wrapped: every consumer — `CORE_TOOLS`, and the Super
 *  Agent's built-ins, which import this module directly — has to come
 *  through here, so the cross-org `org` param cannot be missed by one of them. */
export const TASK_BOARD_ITEM_LIST = withOrgOverride(TASK_BOARD_ITEM_LIST_TOOL);
