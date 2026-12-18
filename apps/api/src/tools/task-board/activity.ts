/**
 * Task activity log — the card's change timeline (created, status moved,
 * (re)assigned). `recordTaskActivity` is the best-effort writer shared by the
 * create/update tools and the run reactions; the list tool feeds the Activity
 * feed in the task dialog.
 */

import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import { requireAuth } from "@/core/studio-context";
import type { StudioContext } from "@/core/studio-context";
import type { TaskBoardActivityAction } from "@/storage/types";
import { hiddenByRunScope } from "./run-scope-filter";
import { TaskBoardActivitySchema } from "./schema";
import { withOrgOverride } from "./with-org-override";

/** Append an activity event, swallowing failures — a log write must never fail
 *  the change it describes. */
export async function recordTaskActivity(
  ctx: StudioContext,
  params: {
    taskBoardItemId: string;
    action: TaskBoardActivityAction;
    actorId: string | null;
    data?: Record<string, unknown>;
    /** Users this event enrolls as followers of the task. */
    alsoSubscribe?: (string | null | undefined)[];
  },
): Promise<void> {
  try {
    await ctx.storage.taskBoard.recordActivity(params);
  } catch (err) {
    console.error("[task-board] activity log write failed", err);
  }
}

/** Same as `recordTaskActivity`, batched into one DB round-trip for a caller
 *  that earns several timeline entries from a single change (e.g. an update
 *  touching status, assignee, and tags at once). */
export async function recordTaskActivities(
  ctx: StudioContext,
  entries: {
    taskBoardItemId: string;
    action: TaskBoardActivityAction;
    actorId: string | null;
    data?: Record<string, unknown>;
    /** Users this event enrolls as followers of the task. */
    alsoSubscribe?: (string | null | undefined)[];
  }[],
): Promise<void> {
  if (entries.length === 0) return;
  try {
    await ctx.storage.taskBoard.recordActivities(entries);
  } catch (err) {
    console.error("[task-board] activity log write failed", err);
  }
}

const TASK_BOARD_ACTIVITY_LIST_TOOL = defineTool({
  name: "TASK_BOARD_ACTIVITY_LIST",
  description:
    "List a task board item's change history (timeline, oldest first).",
  annotations: {
    title: "List Task Activity",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ taskBoardItemId: z.string() }),
  outputSchema: z.object({ activity: z.array(TaskBoardActivitySchema) }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      throw new Error(
        "Organization ID required (no active organization in context)",
      );
    }
    // A card out of a run's scope answers as one that isn't there.
    if (
      (await hiddenByRunScope(ctx, organizationId, [input.taskBoardItemId]))
        .size > 0
    ) {
      return { activity: [] };
    }
    const activity = await ctx.storage.taskBoard.listActivity(
      input.taskBoardItemId,
      organizationId,
    );
    return { activity };
  },
});

/** Exported already wrapped: every consumer — `CORE_TOOLS`, and the Super
 *  Agent's built-ins, which import this module directly — has to come
 *  through here, so the cross-org `org` param cannot be missed by one of them. */
export const TASK_BOARD_ACTIVITY_LIST = withOrgOverride(
  TASK_BOARD_ACTIVITY_LIST_TOOL,
);
