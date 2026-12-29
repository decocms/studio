/**
 * Ad-hoc code agent opened a PR — put it on the board for review.
 *
 * A task-dispatched run (Super Agent) already has a linked card, and
 * `capturePrForRun` links the PR to it. A plain chat with
 * a GitHub-imported agent has no card, so nothing happens. This reaction fills
 * that gap: one focused LLM call decides whether the work is already tracked,
 * then the action runs in code (create/update the card, link the PR + thread, claim it for the Super Agent so reviewers pick it up).
 * In a project whose board is only a record, all of it but the claim.
 *
 * Kept as code (not a system-prompt instruction the main loop may skip) so the
 * bookkeeping is deterministic; kept as a single LLM call (not a heuristic) so
 * the "is there already a card for this?" judgement stays with the model. The
 * whole thing is best-effort: it never throws into the run that opened the PR.
 */

import { generateObject } from "ai";
import { builtinActive, CHAT_PR_SYSTEM_KEY } from "@/automations/builtin";
import { agentMayTakeCard, agentMayTakeCardOfChat } from "./auto-pickup";
import { atOrBefore } from "./lanes";
import { z } from "zod";
import { LANES, SUPER_AGENT_ASSIGNEE_ID } from "@decocms/shared/task-board";
import type { StudioContext } from "@/core/studio-context";
import { resolveTier } from "@/core/resolve-tier";
import type { TaskBoardStorage } from "@/storage/task-board";
import type { TaskBoardItem } from "@/storage/types";
import { changeRequestLabel } from "@decocms/shared/git-providers";
import {
  type ChangeRequestRef,
  findChangeRequestIn,
} from "./change-request-extract";
import { invalidatePrCards } from "./prs-get";
import { resolveRunLinkedTaskIds, emitTaskBoardUpdated } from "./run-reactions";

// Cap on cards sent to the LLM prompt, so a large backlog doesn't inflate cost per PR-open.
const MAX_OPEN_CARDS_FOR_DECISION = 50;

export interface BoardDecision {
  action: "create" | "update";
  /** The existing card to update. Required for `update`, ignored for `create`. */
  taskId?: string | null;
  /** Short title for a new card. Used for `create`; a fallback covers absence. */
  title?: string | null;
  /** Optional note for the reviewer, posted as a comment on the card. */
  comment?: string | null;
}

const BoardDecisionSchema = z.object({
  action: z
    .enum(["create", "update"])
    .describe(
      "`update` when an existing card already tracks this work, else `create`.",
    ),
  taskId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Id of the existing card to update. Required when action=update.",
    ),
  title: z
    .string()
    .nullable()
    .optional()
    .describe("Short title for the new card. Used when action=create."),
  comment: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Optional short note for the reviewer (a decision made, an open question). Omit if there is nothing useful to add.",
    ),
});

const SYSTEM = `You maintain a team's task board. A coding agent just opened a pull request inside a chat. Decide how the board should reflect it.

- If one of the existing cards already tracks this work, choose \`update\` and return its \`taskId\` — do NOT create a duplicate. Match on the intent of the work, not exact wording.
- If no existing card covers it, choose \`create\` and return a short \`title\` describing the change.
- Optionally add a one-line \`comment\` for the reviewer. Leave it empty when there is nothing worth saying.

Be conservative about creating: when a plausible card already exists, prefer \`update\`.

Respond with ONLY a JSON object of this shape, and nothing else:
{"action": "create" | "update", "taskId": string | null, "title": string | null, "comment": string | null}`;

/**
 * Ask the org's cheap "fast" tier whether this PR maps to an existing card.
 * Best-effort: returns null when there is no model provider or the call fails,
 * so the caller falls back to doing nothing rather than guessing.
 */
async function decideBoardActionForPr(
  ctx: StudioContext,
  orgId: string,
  openCards: TaskBoardItem[],
  threadTitle: string | null,
  pr: ChangeRequestRef,
): Promise<BoardDecision | null> {
  try {
    const tier = await resolveTier(ctx, "fast");
    const provider = await ctx.aiProviders.activate(tier.credentialId, orgId);
    const model = provider.aiSdk.languageModel(tier.modelId);

    const cardList = openCards.length
      ? openCards.map((t) => `- [${t.id}] (${t.status}) ${t.title}`).join("\n")
      : "(none)";
    const prompt = `Work summary (chat title): ${threadTitle ?? "(untitled)"}
Change request: ${pr.url} (${pr.repo.path}#${pr.number})

Existing open cards:
${cardList}`;

    const { object } = await generateObject({
      model,
      schema: BoardDecisionSchema,
      instructions: SYSTEM,
      prompt,
      temperature: 0,
    });
    return object;
  } catch (err) {
    console.warn("[task-board] PR-open board decision failed", err);
    return null;
  }
}

/**
 * Carry out a {@link BoardDecision}: create or update the card, link the PR and
 * the thread, and post the optional reviewer note. Pure of any LLM call so it
 * can be exercised against real Postgres. Returns the affected card, or null
 * when nothing could be done (e.g. an `update` whose taskId isn't this org's).
 */
export async function applyBoardDecision(
  storage: TaskBoardStorage,
  params: {
    orgId: string;
    userId: string;
    threadId: string;
    pr: ChangeRequestRef;
    decision: BoardDecision;
    /** The card set the decision was made against (this org's), for taskId validation. */
    openCards: TaskBoardItem[];
    /** Whether the Super Agent may own the card: the one updated, or, with no
     *  id, the one created. */
    mayClaim: (taskId?: string) => Promise<boolean>;
  },
): Promise<TaskBoardItem | null> {
  const { orgId, userId, threadId, pr, decision, openCards, mayClaim } = params;

  const linkPr = (taskBoardItemId: string) =>
    storage.linkPr({
      taskBoardItemId,
      organizationId: orgId,
      url: pr.url,
      prNumber: pr.number,
      repo: pr.repo,
      connectionId: null,
    });

  const target =
    decision.action === "update" && decision.taskId
      ? openCards.find((t) => t.id === decision.taskId)
      : undefined;

  let item: TaskBoardItem | null;
  if (target) {
    // Enter the review phase only from an earlier lane; never regress a finished
    // card. A null `advanceTo` skips the claim and the review cycle with it.
    const advanceTo = atOrBefore(target.status, LANES.progress)
      ? LANES.progress
      : null;
    // In Progress first: the cycle below opens from there and moves the card
    // to In Review, onto the reviewer's work list. The move also
    // claims an unowned card for the Super Agent (reviewer dispatch gates on
    // it) — never a human's. One fenced write, because `target` predates the
    // LLM call above: a card someone moved since must not be dragged back.
    const advanced =
      advanceTo === null
        ? null
        : await storage.advanceToProgressOnPrOpen(
            target.id,
            orgId,
            target.status,
            advanceTo,
            userId,
            await mayClaim(target.id),
          );
    if (advanced) {
      await storage.openReviewCycleIfInProgress(target.id, orgId);
    }
    // Lost the race (or nowhere to advance): link the PR onto the card as it
    // now stands rather than dropping the whole reaction.
    item = advanced ?? (await storage.getById(target.id, orgId));
  } else {
    // Create (also the unknown-taskId fallback), owned by the Super Agent so reviewers pick it up.
    const claim = await mayClaim();
    item = await storage.create({
      organizationId: orgId,
      title:
        decision.title?.trim() ||
        changeRequestLabel(pr.repo.provider, pr.number),
      status: LANES.progress,
      assigneeId: claim ? SUPER_AGENT_ASSIGNEE_ID : null,
      assignedBy: claim ? userId : null,
      by: userId,
    });
    if (item) await storage.openReviewCycleIfInProgress(item.id, orgId);
  }
  if (!item) return null;

  await linkPr(item.id);
  // Drop the cached card so a viewer's next poll shows the new PR, not a stale "no PR" placeholder.
  await invalidatePrCards(orgId).catch((err) => {
    console.error("[task-board] PR card cache invalidation failed", err);
  });
  await storage.linkThread(item.id, threadId, orgId);
  if (decision.comment?.trim()) {
    await storage.createComment({
      taskBoardItemId: item.id,
      organizationId: orgId,
      authorId: userId,
      // The model wrote it, not the user: mark it as the run's.
      threadId,
      body: decision.comment.trim(),
    });
  }

  const fresh = await storage.getById(item.id, orgId);
  const result = fresh ?? item;
  emitTaskBoardUpdated(orgId, result);
  return result;
}

/**
 * Entry point wired into the PR-open MCP hook: the built-in "Track chat pull
 * requests". No-op while it is off, for a run that already has a linked card
 * (the Super Agent path), or when there's no org/user/thread/PR.
 * Fire-and-forget; failures are logged, never thrown.
 */
export async function reactToPrOpenedForBoard(
  ctx: StudioContext,
  source: unknown,
  threadId?: string,
): Promise<void> {
  const orgId = ctx.organization?.id;
  const userId = ctx.auth?.user?.id;
  if (!orgId || !userId || !threadId) return;
  try {
    // The UNFILTERED links on purpose: a Jira run's anchor is not a card the
    // board manages, but its work IS tracked (on the issue). Asking the
    // filtered question here would read as "nothing tracks this" and open a
    // visible card for every Jira run's pull request.
    const alreadyLinked = await resolveRunLinkedTaskIds(ctx, orgId, threadId);
    if (alreadyLinked.length > 0) return;

    const pr = findChangeRequestIn(source);
    if (!pr) return;
    if (!(await builtinActive(ctx, orgId, CHAT_PR_SYSTEM_KEY))) return;

    const cards = await ctx.storage.taskBoard.list(orgId);
    const openCards = cards
      .filter((t) => t.status !== "done" && t.status !== LANES.archive)
      .slice(0, MAX_OPEN_CARDS_FOR_DECISION);
    const thread = await ctx.storage.threads.get(threadId);

    const decision = await decideBoardActionForPr(
      ctx,
      orgId,
      openCards,
      thread?.title ?? null,
      pr,
    );
    if (!decision) return;

    await applyBoardDecision(ctx.storage.taskBoard, {
      orgId,
      userId,
      threadId,
      pr,
      decision,
      openCards,
      mayClaim: (taskId) =>
        taskId
          ? agentMayTakeCard(ctx, orgId, taskId)
          : agentMayTakeCardOfChat(ctx, orgId, thread?.virtual_mcp_id),
    });
  } catch (err) {
    console.error("[task-board] PR-open board reaction failed", err);
  }
}
