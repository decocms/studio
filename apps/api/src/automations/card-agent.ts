/** Which agent an automation's run on a card is. */

import { isProjectAllowed } from "@decocms/shared/auth/project-scope";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import type { StudioContext } from "@/core/studio-context";
import { dispatcherAuthority } from "@/harnesses/sandbox-dispatch-client";
import type { Automation, TaskBoardItem } from "@/storage/types";
import { resolveTaskRepoChoice } from "@/tools/task-board/claude-code-task-run";
import { memberRunActsAs } from "@/tools/task-board/enqueue-task-run";
import { cardCheckout, sameRepo } from "@/tools/task-board/validate-project";

/**
 * The agent `automation` runs `card` as, and the card as that run reads it.
 *
 * A built-in works as the card's project when the run may use it
 * (`projectForRun`), so it gets the project's instructions, connections and
 * environment, and otherwise as the Super Agent it is seeded with. An
 * automation someone made keeps the agent they gave it. A review does not ask:
 * it is always the Super Agent's.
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
 * The card's project, while it is this org's, active, one that the role of the
 * member the run acts as covers, and one that leaves the run on the repository
 * the card names.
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
  if (!isProjectAllowed(projectScope, project.id)) return null;
  return (await swapsRepository(ctx, card, project)) ? null : project;
}

/**
 * Whether a run as `project` would work on the project's repository though
 * `card` names another. One the org has not linked cannot be bound to the run's
 * chat, and the sandbox of a chat with none clones its agent's.
 */
async function swapsRepository(
  ctx: StudioContext,
  card: TaskBoardItem,
  project: VirtualMCPEntity,
): Promise<boolean> {
  const repository = project.metadata?.repository;
  if (!repository || !(card.repo || card.repositoryId)) return false;
  if (sameRepo(card.repo, `${repository.owner}/${repository.name}`)) {
    return false;
  }
  const choice = await resolveTaskRepoChoice(ctx, card.organizationId, {
    repositoryId: card.repositoryId,
    repo: card.repo,
  });
  return !(choice && "repo" in choice);
}
