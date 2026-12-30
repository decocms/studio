import { resolveTaskRunModel } from "./task-run-harness";
import { LANES, TaskBoardHarnessSchema } from "@decocms/shared/task-board";
import { z } from "zod";
import { ConflictError } from "@/core/conflict-error";
import { defineTool } from "@/core/define-tool";
import { assertCardInAddress, getVisibleCard } from "@/core/project-scope";
import { getUserId, requireAuth } from "@/core/studio-context";
import type { TaskBoardActivityAction, TaskBoardItem } from "@/storage/types";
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
import { inReviewPhase, LANE_RANK, laneRank } from "./lanes";
import { assertValidAssignee } from "./validate-assignee";
import { assertVisibleParent } from "./validate-parent";
import { assertValidTagIds } from "./validate-tags";
import { cardCheckout, resolveCardProject } from "./validate-project";
import { reactToSuperAgentDelegation } from "@/automations/fire-implementer";
import { recordTaskActivities } from "./activity";
import { assertPlannableSprint, sprintChangeEntry } from "./sprints";
import { isBoardRunThread, taskRunContextStore } from "./task-run-context";
import { emitTaskBoardUpdated } from "./run-reactions";
import { shipOnArrivalIfAutoMerge } from "./merge-pr";
import { findChangeRequestIn } from "./change-request-extract";
import { acceptPreviewUrl, normalizePreviewRoutes } from "./preview-routes";
import { invalidatePrCards } from "./prs-get";

/**
 * Fields whose change earns a from/to timeline entry, and the action it logs as.
 * Diffed against the pre-update item, so an edit that doesn't move a field logs
 * nothing. `description` is logged separately, without its values — the
 * timeline records THAT it changed rather than copying a whole body into the
 * log. Deliberately absent: `sortOrder` (drag-to-reorder is noise) and thread
 * links.
 */
const LOGGED_FIELDS: {
  field: "status" | "assigneeId" | "priority" | "dueDate" | "title" | "type";
  action: TaskBoardActivityAction;
}[] = [
  { field: "status", action: "status_changed" },
  { field: "assigneeId", action: "assignee_changed" },
  { field: "priority", action: "priority_changed" },
  { field: "type", action: "type_changed" },
  { field: "dueDate", action: "due_date_changed" },
  { field: "title", action: "title_changed" },
];

/**
 * Every input field that earns a write. One list rather than a boolean chain:
 * the chain this replaces drifted from the write payload below — `type` reached
 * the schema and the payload but not the chain, so an update carrying only
 * `type` skipped the write entirely and still answered 200 with the old item.
 */
const UPDATABLE_FIELDS = [
  "harnessId",
  "title",
  "description",
  "status",
  "priority",
  "type",
  "assigneeId",
  "repo",
  "virtualMcpId",
  "dueDate",
  "sortOrder",
  "previewRoutes",
  "previewUrl",
  "tagIds",
  "sprintId",
  "parentId",
  "isEpic",
] as const;

/** Whether an update touches any persisted field, as opposed to only linking a thread or a PR. */
export function updatesAnyField(
  input: Partial<Record<(typeof UPDATABLE_FIELDS)[number], unknown>>,
): boolean {
  return UPDATABLE_FIELDS.some((field) => input[field] !== undefined);
}

/**
 * Which activity entries an update earns, diffed against the pre-update item.
 * Pure — unit-tested — so the one-batched-insert change below can't silently
 * drop or duplicate an entry the old sequential-await version logged.
 */
export function diffTaskActivityEntries(
  previous: TaskBoardItem,
  item: TaskBoardItem,
): { action: TaskBoardActivityAction; data?: Record<string, unknown> }[] {
  const entries: {
    action: TaskBoardActivityAction;
    data?: Record<string, unknown>;
  }[] = [];

  for (const { field, action } of LOGGED_FIELDS) {
    if (item[field] === previous[field]) continue;
    entries.push({ action, data: { from: previous[field], to: item[field] } });
  }

  if (item.description !== previous.description) {
    entries.push({ action: "description_changed" });
  }

  const previousTagIds = new Set(previous.tags.map((t) => t.id));
  const tagsChanged =
    item.tags.length !== previous.tags.length ||
    item.tags.some((t) => !previousTagIds.has(t.id));
  if (tagsChanged) {
    entries.push({
      action: "tags_changed",
      data: { from: previous.tags, to: item.tags },
    });
  }

  return entries;
}

/**
 * Does this update delegate the task to the Super Agent, i.e. queue a run?
 *
 * Not "did the assignee change": a run that fails out of its retry budget puts
 * the card back in Backlog with the Super Agent still assigned
 * (`returnToBacklogAfterFailure`), so the obvious recovery — clicking Auto fix
 * again — would be a silent no-op and the card would sit in Backlog forever.
 * An explicit delegation to the Super Agent on a card sitting in Backlog
 * re-dispatches it.
 *
 * Any other lane keeps the old assignee-changed gate: In Progress already has
 * a run in flight, and the lanes after it have their own Rerun path — none of
 * them should be yanked back to In Progress by a stray Auto fix click.
 *
 * Pure so the gate is unit-tested; `previous` is null only when nothing else
 * changed either, which can't be a delegation.
 */
export function delegatesToSuperAgent(
  inputAssigneeId: string | null | undefined,
  previous: Pick<TaskBoardItem, "assigneeId" | "status"> | null,
): boolean {
  if (inputAssigneeId !== SUPER_AGENT_ASSIGNEE_ID) return false;
  if (!previous) return false;
  return previous.assigneeId !== SUPER_AGENT_ASSIGNEE_ID
    ? true
    : previous.status === LANES.intake;
}

/** Lanes past In Review: once a card lands in one it's out of the review
 *  loop, same as "done" — `archived` skips review just as effectively as
 *  completing it does. */
function closesReview(status: string): boolean {
  return laneRank(status) > LANE_RANK.in_review;
}

/** `task-run-context` withholds REVIEW_DECISION and PROMOTE_TO_PRODUCTION for this
 *  invariant; this tool sets `status` freely, so it needs the same guard.
 *  `isBoardRun`: the caller is a run the board dispatched on a card
 *  (`isBoardRunThread`), not a person's chat, which may move cards freely. */
export function closesOwnReview(
  inputStatus: string | undefined,
  previous: { status: string; reviewCycleStartedAt: string | null } | undefined,
  isBoardRun: boolean,
): boolean {
  const completesTask = inputStatus !== undefined && closesReview(inputStatus);
  // The PHASE, not the lane: an In Progress card with an open cycle is still
  // under review (see `inReviewPhase`).
  const awaitingReview = previous !== undefined && inReviewPhase(previous);
  return isBoardRun && completesTask && awaitingReview;
}

export const TASK_BOARD_ITEM_UPDATE = defineTool({
  name: "TASK_BOARD_ITEM_UPDATE",
  description:
    "Update a task board item's fields (title, description, status, priority, assignee), and/or link a chat thread to it. " +
    `Setting assigneeId to "${SUPER_AGENT_ASSIGNEE_ID}" starts a Super Agent run.`,
  annotations: {
    title: "Update Task Board Item",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string(),
    title: z.string().min(1).max(MAX_TASK_TITLE_LENGTH).optional(),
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
        `A member's user id, "${SUPER_AGENT_ASSIGNEE_ID}" to hand the card to ` +
          "the Super Agent, which puts it In Progress and starts a run, or " +
          "null to unassign. On a card the Super Agent already has, use " +
          "TASK_BOARD_ITEM_RERUN to run it again.",
      ),
    repo: z.string().max(MAX_TASK_REPO_LENGTH).nullable().optional(),
    virtualMcpId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Move the card to this project (`vir_…` id), or null to clear it. " +
          "When `repo` is omitted the card takes the new project's repository.",
      ),
    dueDate: z.string().datetime().nullable().optional(),
    /** New drag-to-reorder position within its lane (ascending). */
    sortOrder: z.number().optional(),
    previewRoutes: z
      .array(z.string().max(500))
      .max(20)
      .optional()
      .describe(
        "Paths this task's work created or edited, e.g. " +
          '["/cliente-vip", "/cliente-vip/faq"]. Paths only — no host: the ' +
          "card joins each onto the pull request's deploy-preview origin so " +
          "a reviewer can open the pages directly. Replaces the previous set; " +
          "pass [] to clear.",
      ),
    previewUrl: z
      .string()
      .max(2000)
      .nullable()
      .optional()
      .describe(
        "The preview URL of this task's change, for a repository whose CI " +
          "names none (its settings give a preview host). Must be https on " +
          "exactly that host; the card's preview button opens it. null clears it.",
      ),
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
    /** Replaces the task's tags with this exact set (org tag ids). */
    tagIds: z.array(z.string()).max(1000).optional(),
    sprintId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Plan the card into this sprint (an id from TASK_BOARD_SPRINT_LIST), " +
          "or null to move it to the backlog. A closed sprint takes no new cards.",
      ),
    /** Link an existing chat thread to this task (many-to-many, idempotent). */
    linkThreadId: z.string().optional(),
    prUrl: z
      .string()
      .nullable()
      .optional()
      .describe(
        "GitHub pull request URL to link to this task, e.g. " +
          "https://github.com/owner/repo/pull/123. Pass it after opening a " +
          "PR for an existing card; linking one is what starts its review.",
      ),
  }),
  outputSchema: z.object({ item: TaskBoardItemSchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();

    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      throw new Error(
        "Organization ID required (no active organization in context)",
      );
    }

    // Parse the PR link before any write, so a bad URL fails without a partial edit.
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

    // Also proves the task is this org's: the tag write below doesn't check.
    const card = await getVisibleCard(ctx, input.id, organizationId);
    if (!card) throw new Error(`Task board item not found: ${input.id}`);

    // Link an existing chat thread to this task (the "New Chat" flow). Verify
    // the task AND the thread both belong to this org before inserting the
    // (idempotent) join row — attachThreads() joins task_board_item_threads
    // to threads without an org filter, so an unchecked thread id would let
    // a caller pull another org's thread (title, status, message content)
    // into their own task board.
    if (input.linkThreadId) {
      const thread = await ctx.storage.threads.get(input.linkThreadId);
      // Only the caller's own thread: a mention on the card nudges a linked
      // thread as its owner, so linking a teammate's (or Dex's) would run a
      // turn as them.
      if (!thread || thread.created_by !== getUserId(ctx)) {
        throw new Error(`Thread not found: ${input.linkThreadId}`);
      }
      // A card that names no project is in its newest chat's.
      await assertCardInAddress(ctx, {
        ...card,
        threads: [{ virtualMcpId: thread.virtual_mcp_id }, ...card.threads],
      });
      await ctx.storage.taskBoard.linkThread(
        input.id,
        input.linkThreadId,
        organizationId,
      );
    }

    const hasFieldUpdate = updatesAnyField(input);

    // The pre-update item, used to enqueue only on the transition INTO Super
    // Agent (not on every later edit) and to diff status/assignee for the
    // activity timeline.
    const previous = hasFieldUpdate ? card : null;

    // Only a move is checked: a card left in a closed sprint stays editable.
    if (input.sprintId && input.sprintId !== previous?.sprintId) {
      await assertPlannableSprint(ctx, organizationId, input.sprintId);
    }
    // Same rule for the project: the dialog resends it on every autosave.
    const project =
      input.virtualMcpId && input.virtualMcpId !== previous?.virtualMcpId
        ? await resolveCardProject(ctx, organizationId, input.virtualMcpId)
        : undefined;
    const checkout = cardCheckout({
      project,
      repo: input.repo,
      previousRepo: previous?.repo,
    });
    if (input.virtualMcpId !== undefined || checkout.repo !== undefined) {
      await assertCardInAddress(ctx, {
        ...card,
        ...(input.virtualMcpId !== undefined && {
          virtualMcpId: input.virtualMcpId,
        }),
        ...(checkout.repo !== undefined && { repo: checkout.repo }),
      });
    }

    // Read only when the move could close a review, which is the one case
    // the guard below cares who is asking.
    const runThreadId = taskRunContextStore.getStore()?.threadId;
    const isBoardRun =
      runThreadId !== undefined &&
      closesOwnReview(input.status, previous ?? undefined, true) &&
      isBoardRunThread(await ctx.storage.threads.get(runThreadId));
    if (closesOwnReview(input.status, previous ?? undefined, isBoardRun)) {
      throw new ConflictError(
        "This task is under review — the run working on it can't move it " +
          "past In Review. Leave it for the reviewer; only a person, or " +
          "TASK_BOARD_REVIEW_DECISION on a reviewer's own run, moves on a " +
          "task under review.",
      );
    }

    const assigneeChanged =
      input.assigneeId !== undefined &&
      input.assigneeId !== (previous?.assigneeId ?? null);
    // Delegating puts the card in In Progress, where the Super Agent works.
    const becameSuperAgent = delegatesToSuperAgent(input.assigneeId, previous);
    const queuedStatus = becameSuperAgent ? LANES.progress : undefined;
    const nextStatus = queuedStatus ?? input.status;

    if (
      previous &&
      (input.harnessId ?? previous.harnessId) === "codex" &&
      (input.harnessId !== undefined || becameSuperAgent)
    ) {
      await resolveTaskRunModel(
        ctx,
        organizationId,
        assigneeChanged && input.assigneeId
          ? getUserId(ctx)!
          : (previous.assignedBy ?? previous.createdBy),
        "codex",
      );
    }

    // Tags are a separate join table, applied before the item is (re)fetched
    // below so attachTags() picks up the new set either way. Every id must
    // belong to this org — otherwise a caller could attach another org's tag.
    if (input.tagIds !== undefined) {
      if (input.tagIds.length > 0) {
        await assertValidTagIds(ctx, organizationId, input.tagIds);
      }
      await ctx.storage.taskBoard.setItemTags(
        input.id,
        input.tagIds,
        getUserId(ctx)!,
      );
    }

    // Turning an epic back into a card releases its cards; read them first
    // so every open board hears they moved.
    const releasedIds =
      previous?.isEpic && input.isEpic === false
        ? await ctx.storage.taskBoard.childIds(input.id, organizationId)
        : [];

    // A pure link (no field edits) must not bump the task's updated_at — skip
    // the write and re-read the item, now carrying the newly linked thread.
    let item: TaskBoardItem;
    const previewUrl =
      input.previewUrl === undefined || input.previewUrl === null
        ? input.previewUrl
        : await acceptPreviewUrl(ctx, organizationId, input.previewUrl, {
            repositoryId:
              checkout.repositoryId !== undefined
                ? checkout.repositoryId
                : (previous?.repositoryId ?? null),
            repo: checkout.repo !== undefined ? checkout.repo : previous?.repo,
          });
    if (hasFieldUpdate) {
      // Only a move is checked: the dialog resends the parent on every
      // autosave. Storage refuses an epic with a parent whichever card it is.
      if (
        input.parentId &&
        input.parentId !== card.parentId &&
        !(input.isEpic ?? card.isEpic)
      ) {
        await assertVisibleParent(ctx, organizationId, input.parentId);
      }
      item = await ctx.storage.taskBoard.update(
        input.id,
        organizationId,
        {
          harnessId: input.harnessId,
          title: input.title,
          description: input.description,
          status: nextStatus,
          priority: input.priority,
          type: input.type,
          assigneeId: input.assigneeId,
          // Stamp who delegated only when the assignee actually changes.
          assignedBy: assigneeChanged
            ? input.assigneeId
              ? getUserId(ctx)!
              : null
            : undefined,
          ...checkout,
          virtualMcpId: input.virtualMcpId,
          dueDate: input.dueDate,
          sortOrder: input.sortOrder,
          previewRoutes: normalizePreviewRoutes(input.previewRoutes),
          previewUrl,
          sprintId: input.sprintId,
          parentId: input.parentId,
          isEpic: input.isEpic,
        },
        getUserId(ctx)!,
      );
    } else if (input.linkThreadId) {
      const linked = await ctx.storage.taskBoard.getById(
        input.id,
        organizationId,
      );
      if (!linked) throw new Error(`Task board item not found: ${input.id}`);
      item = linked;
    } else {
      item = card;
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

    // Log every changed field to the activity timeline in one batched write
    // instead of one sequential DB round-trip per changed field. Best-effort.
    if (previous) {
      const actorId = getUserId(ctx)!;
      const entries = diffTaskActivityEntries(previous, item);
      if (item.sprintId !== previous.sprintId) {
        entries.push(
          sprintChangeEntry(
            await ctx.storage.sprints.listByOrg(organizationId),
            previous.sprintId,
            item.sprintId,
          ),
        );
      }
      if (entries.length > 0) {
        await recordTaskActivities(
          ctx,
          entries.map((entry) => ({
            taskBoardItemId: item.id,
            actorId,
            ...entry,
            // Only a reassignment enrolls anyone; editing a field does not.
            alsoSubscribe:
              entry.action === "assignee_changed" &&
              item.assigneeId !== SUPER_AGENT_ASSIGNEE_ID
                ? [item.assigneeId]
                : undefined,
          })),
        );
      }
    }

    // Only the mentions this edit ADDED — the body is resent whole, so the
    // previous description is what keeps a typo fix from re-pinging everyone.
    if (previous && item.description !== previous.description) {
      await ctx.storage.notifications.notifyMentions({
        taskBoardItemId: item.id,
        organizationId,
        actorId: getUserId(ctx)!,
        body: item.description ?? "",
        previousBody: previous.description,
      });
    }

    // Broadcast EVERY change so open boards reflect it live. Not just the
    // browser's own edits (those also patch optimistically): an agent calling
    // this tool over MCP — e.g. moving its task to In Review — has no client
    // mutation to invalidate, so without this the card only moves on refresh.
    // Same for a teammate's board.
    if (hasFieldUpdate || input.linkThreadId || pr) {
      emitTaskBoardUpdated(organizationId, item);
    }
    for (const releasedId of releasedIds) {
      const released = await ctx.storage.taskBoard.getById(
        releasedId,
        organizationId,
      );
      if (released) emitTaskBoardUpdated(organizationId, released);
    }
    if (becameSuperAgent) {
      await reactToSuperAgentDelegation(ctx, item);
      return { item };
    }

    // Trunk-based orgs merge as soon as a card is cleared for release. Only
    // on an actual lane change: re-saving a title must not re-trigger.
    if (
      input.status !== undefined &&
      previous !== null &&
      previous.status !== item.status
    ) {
      item = await shipOnArrivalIfAutoMerge(ctx, item);
    }

    return { item };
  },
});
