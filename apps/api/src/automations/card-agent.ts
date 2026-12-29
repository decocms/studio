/** Which agent an automation's run on a card is. */

import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import type { StudioContext } from "@/core/studio-context";
import type { Automation, TaskBoardItem } from "@/storage/types";
import { cardCheckout } from "@/tools/task-board/validate-project";

/**
 * The agent `automation` runs `card` as, and the card as that run reads it.
 *
 * A built-in works as the card's project while that is this org's and active,
 * so the run gets the project's instructions and connections, and otherwise as
 * the Super Agent it is seeded with. An automation someone made keeps the agent
 * they gave it.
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
  const project =
    automation.system_key && card.virtualMcpId
      ? await ctx.storage.virtualMcps.findById(
          card.virtualMcpId,
          card.organizationId,
        )
      : null;
  // `findById` answers for any org's project.
  if (
    project?.organization_id !== card.organizationId ||
    project.status !== "active"
  ) {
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
