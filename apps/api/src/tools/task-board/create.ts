import { resolveTaskRunModel } from "./task-run-harness";
import { LANES, TaskBoardHarnessSchema } from "@decocms/shared/task-board";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import { assertCardInAddress } from "@/core/project-scope";
import {
  getUserId,
  requireAuth,
  type StudioContext,
} from "@/core/studio-context";
import type { TaskBoardItem } from "@/storage/types";
import {
  MAX_TASK_DESCRIPTION_LENGTH,
  MAX_TASK_REPO_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  SUPER_AGENT_ASSIGNEE_ID,
  TaskBoardItemPrioritySchema,
  TaskBoardItemTypeSchema,
  TaskBoardItemSchema,
  TaskBoardItemStatusSchema,
} from "./schema";
import { assertValidAssignee } from "./validate-assignee";
import { assertVisibleParent } from "./validate-parent";
import { assertValidTagIds } from "./validate-tags";
import { cardCheckout, resolveCardProject } from "./validate-project";
import { reactToSuperAgentDelegation } from "@/automations/fire-implementer";
import { recordTaskActivity } from "./activity";
import { emitTaskBoardUpdated } from "./run-reactions";
import {
  type ChangeRequestRef,
  findChangeRequestIn,
} from "./change-request-extract";
import { type DuplicateOutcome, findDuplicateTask } from "./duplicate-check";
import { invalidatePrCards } from "./prs-get";
import { assertPlannableSprint } from "./sprints";

export const TASK_BOARD_ITEM_CREATE = defineTool({
  name: "TASK_BOARD_ITEM_CREATE",
  description:
    "Create a new task board item for the organization. With assigneeId " +
    `"${SUPER_AGENT_ASSIGNEE_ID}" this one call also starts a Super Agent run on it.`,
  annotations: {
    title: "Create Task Board Item",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    title: z.string().min(1).max(MAX_TASK_TITLE_LENGTH),
    description: z
      .string()
      .max(MAX_TASK_DESCRIPTION_LENGTH)
      .nullable()
      .optional(),
    status: TaskBoardItemStatusSchema.optional(),
    priority: TaskBoardItemPrioritySchema.optional(),
    type: TaskBoardItemTypeSchema.optional(),
    harnessId: TaskBoardHarnessSchema.optional().describe(
      "Runtime for future implementation runs and retries. Defaults to claude-code. Codex requires the task_board_codex organization flag and a linked ChatGPT plan or compatible Responses API provider. Does not change reviewer runs or an active run.",
    ),
    assigneeId: z
      .string()
      .nullable()
      .optional()
      .describe(
        `A member's user id, or "${SUPER_AGENT_ASSIGNEE_ID}" to hand the card ` +
          "to the Super Agent, which puts it In Progress and starts a run.",
      ),
    repo: z.string().max(MAX_TASK_REPO_LENGTH).nullable().optional(),
    virtualMcpId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The project (`vir_…` id) this card belongs to. When `repo` is " +
          "omitted the card takes the project's repository, so its run checks " +
          "that one out.",
      ),
    dueDate: z.string().datetime().nullable().optional(),
    parentId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "File the card under this card (an id in this organization), or null " +
          "for the top level. Under an epic the card stays on the board; under " +
          "any other card it is that card's subtask. Nests three levels at " +
          "most: an epic takes no parent and a subtask takes no subtasks.",
      ),
    isEpic: z
      .boolean()
      .optional()
      .describe(
        "Mark the card as an epic, which groups cards and takes no parent. " +
          "Turning an epic back into a card moves its cards to the top level.",
      ),
    tagIds: z.array(z.string()).max(1000).optional(),
    sprintId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Plan the new card into this sprint (an id from " +
          "TASK_BOARD_SPRINT_LIST). Omit or null for the backlog.",
      ),
    prUrl: z
      .string()
      .nullable()
      .optional()
      .describe(
        "GitHub pull request URL to link to the new task, e.g. " +
          "https://github.com/owner/repo/pull/123. Pass it right after you " +
          "open a PR so the card lands on the board with its PR already " +
          "attached for review.",
      ),
    onDuplicate: z
      .enum(["create", "return_existing"])
      .optional()
      .describe(
        "What to do when an open card already tracks this work. " +
          "`return_existing` asks a model to compare the draft against the " +
          "board's open cards and, on a confident match, returns that card " +
          "instead of creating one (`deduplicated: true` in the output; a " +
          "`prUrl` is linked to it). Default `create` skips the check. Use " +
          "`return_existing` when filing on someone's behalf — reports, " +
          "chat requests — where the same ask arrives more than once.",
      ),
  }),
  outputSchema: z.object({
    item: TaskBoardItemSchema,
    /** True when `item` is a pre-existing card returned in place of a new one. */
    deduplicated: z.boolean(),
    /** What the duplicate check concluded: `off` when not requested, `matched`
     *  when `item` is the existing card, `no_match` when it ran and found
     *  nothing, `skipped` when it could not run (no model tier, provider error,
     *  unparseable answer) and the card was created without a check. */
    duplicateCheck: z.enum(["off", "matched", "no_match", "skipped"]),
    /** The model's one-line reason for a match, or why the check was skipped;
     *  null otherwise. */
    duplicateReason: z.string().nullable(),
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

    // Parse the PR link before any write, so a bad URL fails without orphaning a card.
    const pr = input.prUrl ? findChangeRequestIn(input.prUrl) : null;
    if (input.prUrl && !pr) {
      throw new Error(
        `Not a change request URL: ${input.prUrl} (expected ` +
          "https://github.com/<owner>/<repo>/pull/<number>, " +
          "https://gitlab.com/<namespace>/<project>/-/merge_requests/<iid> or " +
          "https://bitbucket.org/<workspace>/<repo>/pull-requests/<id>)",
      );
    }

    if (input.assigneeId) {
      await assertValidAssignee(ctx, organizationId, input.assigneeId);
    }

    const delegatedToSuperAgent = input.assigneeId === SUPER_AGENT_ASSIGNEE_ID;
    const status = delegatedToSuperAgent
      ? LANES.progress
      : (input.status ?? LANES.intake);

    if (input.tagIds?.length) {
      await assertValidTagIds(ctx, organizationId, input.tagIds);
    }
    if (input.sprintId) {
      await assertPlannableSprint(ctx, organizationId, input.sprintId);
    }
    // At an address of some projects, a card that names none goes to the first.
    const { virtualMcpId, repo } =
      ctx.addressedProjects && !input.virtualMcpId && !input.repo
        ? { virtualMcpId: ctx.addressedProjects[0], repo: undefined }
        : input;
    const project = virtualMcpId
      ? await resolveCardProject(ctx, organizationId, virtualMcpId)
      : undefined;
    const checkout = cardCheckout({ project, repo });
    await assertCardInAddress(ctx, {
      virtualMcpId: project?.id ?? null,
      repo: checkout.repo ?? null,
      threads: [],
    });

    let duplicateCheck: DuplicateOutcome | null = null;
    if (input.onDuplicate === "return_existing") {
      duplicateCheck = await findDuplicateTask(ctx, organizationId, {
        title: input.title,
        description: input.description,
        repo: checkout.repo,
      }).catch((err): DuplicateOutcome => {
        console.error("[task-board] duplicate check failed", err);
        return {
          status: "skipped",
          reason: err instanceof Error ? err.message : String(err),
        };
      });
      if (duplicateCheck.status === "matched") {
        return returnExistingCard(ctx, {
          organizationId,
          existing: duplicateCheck.item,
          reason: duplicateCheck.reason,
          draft: input,
          pr,
        });
      }
    }

    if (input.harnessId === "codex") {
      await resolveTaskRunModel(ctx, organizationId, getUserId(ctx)!, "codex");
    }

    // Storage refuses an epic with a parent whichever card it is.
    if (input.parentId && !input.isEpic) {
      await assertVisibleParent(ctx, organizationId, input.parentId);
    }

    let item = await ctx.storage.taskBoard.create({
      harnessId: input.harnessId,
      organizationId,
      title: input.title,
      description: input.description ?? null,
      status,
      priority: input.priority,
      type: input.type,
      assigneeId: input.assigneeId ?? null,
      assignedBy: input.assigneeId ? getUserId(ctx)! : null,
      repo: checkout.repo ?? null,
      repositoryId: checkout.repositoryId ?? null,
      virtualMcpId: project?.id ?? null,
      sprintId: input.sprintId ?? null,
      parentId: input.parentId ?? null,
      isEpic: input.isEpic ?? false,
      dueDate: input.dueDate ?? null,
      by: getUserId(ctx)!,
    });

    if (input.tagIds?.length) {
      await ctx.storage.taskBoard.setItemTags(
        item.id,
        input.tagIds,
        getUserId(ctx)!,
      );
      item = (await ctx.storage.taskBoard.getById(item.id, organizationId))!;
    }

    if (pr) {
      await ctx.storage.taskBoard.linkPr({
        taskBoardItemId: item.id,
        organizationId,
        url: pr.url,
        prNumber: pr.number,
        repo: pr.repo,
        connectionId: null,
      });
      // Drop the cached card so a viewer's next poll shows the new PR, not a stale "no PR" placeholder.
      await invalidatePrCards(organizationId).catch((err) => {
        console.error("[task-board] PR card cache invalidation failed", err);
      });
    }

    await recordTaskActivity(ctx, {
      taskBoardItemId: item.id,
      action: "created",
      actorId: getUserId(ctx)!,
      // The only place an assignee named at create time gets enrolled.
      alsoSubscribe: [
        getUserId(ctx)!,
        item.assigneeId === SUPER_AGENT_ASSIGNEE_ID ? null : item.assigneeId,
      ],
    });

    await ctx.storage.notifications.notifyMentions({
      taskBoardItemId: item.id,
      organizationId,
      actorId: getUserId(ctx)!,
      body: item.description ?? "",
    });

    // Broadcast the new card so every open board adds it live, no polling.
    emitTaskBoardUpdated(organizationId, item);
    await reactToSuperAgentDelegation(ctx, item);

    const checkStatus: "off" | "no_match" | "skipped" =
      duplicateCheck?.status ?? "off";
    return {
      item,
      deduplicated: false,
      duplicateCheck: checkStatus,
      duplicateReason:
        duplicateCheck?.status === "skipped" ? duplicateCheck.reason : null,
    };
  },
});

/**
 * The `return_existing` outcome: the card that already tracks the drafted work
 * stands in for the one that would have been created. The second filing is not
 * lost — it lands on the existing card's timeline (`duplicate_reported`, with
 * the drafted title so a reader sees what was asked the second time), the filer
 * starts following the card, and a `prUrl` handed in is linked to it, since
 * the PR is for that work regardless of which card names it.
 *
 * Nothing else on the existing card changes: no lane move, no reassignment, no
 * description edit. Whoever owns it keeps owning it.
 *
 * The filer is subscribed directly: `duplicate_reported` earns no inbox row,
 * so the activity fan-out does not enroll followers for it.
 */
async function returnExistingCard(
  ctx: StudioContext,
  params: {
    organizationId: string;
    existing: TaskBoardItem;
    reason: string;
    draft: { title: string; description?: string | null };
    pr: ChangeRequestRef | null;
  },
): Promise<{
  item: TaskBoardItem;
  deduplicated: boolean;
  duplicateCheck: "matched";
  duplicateReason: string | null;
}> {
  const { organizationId, existing, reason, draft, pr } = params;
  const userId = getUserId(ctx)!;

  if (pr) {
    await ctx.storage.taskBoard.linkPr({
      taskBoardItemId: existing.id,
      organizationId,
      url: pr.url,
      prNumber: pr.number,
      repo: pr.repo,
      connectionId: null,
    });
    await invalidatePrCards(organizationId).catch((err) => {
      console.error("[task-board] PR card cache invalidation failed", err);
    });
  }

  await recordTaskActivity(ctx, {
    taskBoardItemId: existing.id,
    action: "duplicate_reported",
    actorId: userId,
    data: { title: draft.title, reason },
  });
  await ctx.storage.notifications
    .setSubscribed(userId, existing.id, true)
    .catch((err) => {
      console.error("[task-board] duplicate filer subscription failed", err);
    });

  const item =
    (await ctx.storage.taskBoard.getById(existing.id, organizationId)) ??
    existing;
  if (pr) emitTaskBoardUpdated(organizationId, item);
  return {
    item,
    deduplicated: true,
    duplicateCheck: "matched",
    duplicateReason: reason,
  };
}
