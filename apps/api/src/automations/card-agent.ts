/** Which agent an automation's run on a card is. */

import { isProjectAllowed } from "@decocms/shared/auth/project-scope";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import type { StudioContext } from "@/core/studio-context";
import { dispatcherAuthority } from "@/harnesses/sandbox-dispatch-client";
import type { Automation, TaskBoardItem } from "@/storage/types";
import { memberRunActsAs } from "@/tools/task-board/enqueue-task-run";
import { cardCheckout } from "@/tools/task-board/validate-project";

/**
 * The agent `automation` runs `card` as, and the card as that run reads it.
 *
 * A built-in works as the card's project when the run may use it
 * (`projectForRun`), so it gets the project's instructions, connections and
 * environment, and otherwise as the Super Agent it is seeded with. An
 * automation someone made keeps the agent they gave it.
 *
 * A card that names no repository takes the project's: that is the one the
 * project's sandbox clones, so the run's prompt has to name it too.
 */
export async function agentForCard(
  ctx: StudioContext,
  automation: Pick<Automation, "system_key" | "virtual_mcp_id">,
  card: TaskBoardItem,
): Promise<{
  agentId: string;
  card: TaskBoardItem;
  project: VirtualMCPEntity | null;
}> {
  const project = automation.system_key ? await projectForRun(ctx, card) : null;
  if (!project) {
    return { agentId: automation.virtual_mcp_id, card, project: null };
  }
  const repository = project.metadata?.repository ?? null;
  return {
    agentId: project.id,
    card:
      card.repo || card.repositoryId
        ? card
        : {
            ...card,
            ...cardCheckout({ project: { repository }, repo: undefined }),
          },
    project,
  };
}

/**
 * The card's project, while it is this org's, active, and one that the role of
 * the member the run acts as covers.
 */
async function projectForRun(
  ctx: StudioContext,
  card: TaskBoardItem,
): Promise<VirtualMCPEntity | null> {
  if (!card.virtualMcpId) return null;
  const project = await ctx.storage.virtualMcps.findById(
    card.virtualMcpId,
    card.organizationId,
  );
  // `findById` answers for any org's project.
  if (
    project?.organization_id !== card.organizationId ||
    project.status !== "active"
  ) {
    return null;
  }
  // Not the context's scope: a fire's context is not that member's session.
  const { projectScope } = await dispatcherAuthority(
    ctx.db,
    card.organizationId,
    memberRunActsAs(card),
  );
  return isProjectAllowed(projectScope, project.id) ? project : null;
}
