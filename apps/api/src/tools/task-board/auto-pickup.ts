/**
 * Whether Studio's agent may take a card nobody owns on its own. A project
 * can keep its board as a record only (`metadata.boardAutoPickup` false): the
 * agent then works on its cards when someone asks, by assigning, running or
 * mentioning, and nothing else hands it one.
 */

import type { StudioContext } from "@/core/studio-context";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import { ownRepo } from "./analytics";

const takesCards = (project: VirtualMCPEntity | null) =>
  project?.metadata?.boardAutoPickup !== false;

/** For a card on the board: no project it belongs to keeps a record only. */
export async function agentMayTakeCard(
  ctx: StudioContext,
  organizationId: string,
  itemId: string,
): Promise<boolean> {
  const projects = await ctx.storage.virtualMcps.list(organizationId);
  for (const project of projects) {
    if (takesCards(project)) continue;
    const scope = {
      id: project.id,
      repo: await ownRepo(ctx, organizationId, project),
    };
    if (await ctx.storage.taskBoardAnalytics.isProjectCard(scope, itemId)) {
      return false;
    }
  }
  return true;
}

/** For a card about to be made for a chat: it will be the chat's project's. */
export async function agentMayTakeCardOfChat(
  ctx: StudioContext,
  organizationId: string,
  virtualMcpId: string | null | undefined,
): Promise<boolean> {
  if (!virtualMcpId) return true;
  return takesCards(
    await ctx.storage.virtualMcps.findById(virtualMcpId, organizationId),
  );
}
