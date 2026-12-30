import { isCardHidden } from "@/core/project-scope";
import type { StudioContext } from "@/core/studio-context";
import { TaskBoardHierarchyError } from "@/storage/task-board";

/** Throws what storage throws for a parent that doesn't exist, when the
 *  caller's role hides the card. */
export async function assertVisibleParent(
  ctx: StudioContext,
  organizationId: string,
  parentId: string,
): Promise<void> {
  if (await isCardHidden(ctx, parentId, organizationId)) {
    throw new TaskBoardHierarchyError(`Parent card not found: ${parentId}`);
  }
}
