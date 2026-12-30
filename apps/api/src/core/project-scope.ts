/**
 * Resolve the project (Virtual MCP) allowlist for the current caller.
 *
 * A custom role may be scoped to a set of projects via the reserved `projects`
 * key in its stored permission map (see @decocms/shared/auth/project-scope).
 * This resolves that allowlist for the caller so read/list tools can hide, and
 * mutation tools can reject, projects outside it.
 *
 * A member with several roles sees the projects any of them admits.
 *
 * Returns `null` (unrestricted — sees every project) for:
 *   - owner/admin (they bypass all permission checks anyway),
 *   - built-in roles (owner/admin/user have no organizationRole row),
 *   - API-key principals (authorized by their own allowlist, a separate lane),
 *   - any role whose stored permission omits the `projects` key.
 *
 * A request whose address names projects (`ctx.addressedProjects`) reaches
 * only those, whoever the caller is.
 */

import {
  getProjectScope,
  isProjectAllowed,
  projectScopeFilter,
  unionProjectScopes,
} from "@decocms/shared/auth/project-scope";
import { isScopableProject } from "@decocms/shared/sdk";
import { hasAdminRole, rolesOf } from "@decocms/shared/auth/roles";
import {
  TASK_BOARD_ITEM_DELETED_EVENT,
  TASK_BOARD_ITEM_PRS_UPDATED_EVENT,
  TASK_BOARD_ITEM_UPDATED_EVENT,
} from "@decocms/shared/task-board";
import { z } from "zod";
import type { SSEEvent } from "../event-bus";
import type { TaskBoardItem } from "../storage/types";
import { cardProjectFinder } from "./card-project";
import { fetchRolePermissions } from "./context-factory";
import { InvalidInputError } from "./invalid-input-error";
import type { StudioContext } from "./studio-context";

export async function resolveCallerProjectScope(
  ctx: StudioContext,
): Promise<string[] | null> {
  const scope = await resolveRoleProjectScope(ctx);
  return ctx.addressedProjects
    ? ctx.addressedProjects.filter((id) => isProjectAllowed(scope, id))
    : scope;
}

async function resolveRoleProjectScope(
  ctx: StudioContext,
): Promise<string[] | null> {
  // API keys are authorized by their own allowlist, not a member role.
  if (ctx.auth.apiKey) {
    return null;
  }

  const organizationId = ctx.organization?.id;
  if (!organizationId) {
    return null;
  }

  // Path-resolved role matches the targeted org; fall back to the session role.
  const role =
    ctx.access.getRole() ?? ctx.organization?.role ?? ctx.auth.user?.role;
  if (!role || hasAdminRole(role)) {
    return null;
  }

  // Reuse the map already resolved at auth time when it's for this org (no requery).
  if (
    ctx.auth.permissions &&
    ctx.auth.permissionsOrganizationId === organizationId
  ) {
    return getProjectScope(ctx.auth.permissions);
  }

  // Built-in roles have no organizationRole row → undefined → unrestricted.
  const scopes = await Promise.all(
    rolesOf(role).map(async (one) =>
      getProjectScope(await fetchRolePermissions(ctx.db, organizationId, one)),
    ),
  );
  return unionProjectScopes(scopes);
}

/**
 * Whether the caller may reach `projectId`: a route that takes a project from
 * its path refuses one outside the caller's role (403 `project_not_allowed`).
 * Decopilot and Studio Pack agents aren't projects, so a role's project list
 * never hides them (as `resolveHiddenProjectIds` keeps them visible).
 */
export async function callerMayReachProject(
  ctx: StudioContext,
  projectId: string,
): Promise<boolean> {
  if (!isScopableProject({ id: projectId })) return true;
  return isProjectAllowed(await resolveCallerProjectScope(ctx), projectId);
}

const NO_HIDDEN_PROJECTS: ReadonlySet<string> = new Set();

/**
 * The org's projects the caller's role hides. Lists filter on this rather than
 * on the scope itself, so things filed under an agent that is not a project
 * (or under nothing) stay visible to a role scoped to a few projects.
 */
export async function resolveHiddenProjectIds(
  ctx: StudioContext,
): Promise<ReadonlySet<string>> {
  const filter = projectScopeFilter(await resolveRoleProjectScope(ctx));
  if (filter.kind === "all") return NO_HIDDEN_PROJECTS;
  if (filter.kind === "except") return new Set(filter.names);

  const organizationId = ctx.organization?.id;
  if (!organizationId) return NO_HIDDEN_PROJECTS;
  const allowed = new Set(filter.names);
  const projects = await ctx.storage.virtualMcps.list(organizationId);
  return new Set(
    projects
      .filter((project) => isScopableProject(project))
      .map((project) => project.id)
      .filter((id) => !allowed.has(id)),
  );
}

/** The fields the board attributes a card to a project by. */
const ProjectAttributedCardSchema = z.object({
  virtualMcpId: z.string().nullable(),
  repo: z.string().nullable(),
  threads: z.array(z.object({ virtualMcpId: z.string().nullable() })),
});
type ProjectAttributedCard = z.infer<typeof ProjectAttributedCardSchema>;

/**
 * Whether a card is visible when `hidden` projects are not. The board
 * attributes a card to a project by its stamp, a linked thread, or a project
 * id older clients wrote into `repo`, so any of them naming a hidden project
 * hides the card.
 */
export function isCardInVisibleProject(
  hidden: ReadonlySet<string>,
  card: ProjectAttributedCard,
): boolean {
  if (hidden.size === 0) return true;
  const named = [
    card.virtualMcpId,
    card.repo?.trim(),
    ...card.threads.map((thread) => thread.virtualMcpId),
  ];
  return !named.some((id) => id && hidden.has(id));
}

/**
 * Whether the caller sees a card, or null when they see every card: outside
 * the projects their role hides and, when the address names projects, inside
 * one of those.
 */
export async function resolveCardFilter(
  ctx: StudioContext,
): Promise<((card: ProjectAttributedCard) => boolean) | null> {
  const addressed = ctx.addressedProjects;
  const organizationId = ctx.organization?.id;
  const [hidden, projects] = await Promise.all([
    resolveHiddenProjectIds(ctx),
    addressed && organizationId
      ? ctx.storage.virtualMcps.list(organizationId)
      : [],
  ]);
  if (!addressed) {
    if (hidden.size === 0) return null;
    return (card) => isCardInVisibleProject(hidden, card);
  }
  const projectOf = cardProjectFinder(projects);
  return (card) => {
    const project = projectOf(card);
    return (
      project !== null &&
      addressed.includes(project) &&
      isCardInVisibleProject(hidden, card)
    );
  };
}

/**
 * Refuses to file a card outside the projects the address names: whoever made
 * it on that board would see it disappear.
 */
export async function assertCardInAddress(
  ctx: StudioContext,
  card: ProjectAttributedCard,
): Promise<void> {
  if (!ctx.addressedProjects) return;
  const isVisible = await resolveCardFilter(ctx);
  if (isVisible && !isVisible(card)) {
    throw new InvalidInputError("Choose one of this board's projects.");
  }
}

/**
 * The card, or null when the organization has none by this id or the caller
 * doesn't see it: a tool answers both as a card that doesn't exist.
 */
export async function getVisibleCard(
  ctx: StudioContext,
  id: string,
  organizationId: string,
): Promise<TaskBoardItem | null> {
  const [card, isVisible] = await Promise.all([
    ctx.storage.taskBoard.getById(id, organizationId),
    resolveCardFilter(ctx),
  ]);
  return card && (isVisible?.(card) ?? true) ? card : null;
}

/**
 * Whether a card is hidden from the caller, for a tool that has no other use
 * for the card itself. Nothing is loaded for a caller who sees every card, and
 * a card that doesn't exist isn't hidden: the tool's own query finds nothing
 * for it.
 */
export function isCardHidden(
  ctx: StudioContext,
  id: string,
  organizationId: string,
): Promise<boolean> {
  return isHidden(ctx, () => ctx.storage.taskBoard.getById(id, organizationId));
}

/** `isCardHidden`, for the card a comment is on. */
export function isCommentHidden(
  ctx: StudioContext,
  commentId: string,
  organizationId: string,
): Promise<boolean> {
  const { taskBoard } = ctx.storage;
  return isHidden(ctx, async () => {
    const comment = await taskBoard.getComment(commentId, organizationId);
    return comment
      ? taskBoard.getById(comment.taskBoardItemId, organizationId)
      : null;
  });
}

async function isHidden(
  ctx: StudioContext,
  load: () => Promise<TaskBoardItem | null>,
): Promise<boolean> {
  const isVisible = await resolveCardFilter(ctx);
  if (!isVisible) return false;
  const card = await load();
  return card !== null && !isVisible(card);
}

/**
 * What a listener whose role hides `hidden` receives for a live event, or null
 * for nothing.
 */
export function boardEventForListener(
  hidden: ReadonlySet<string>,
  event: SSEEvent,
): SSEEvent | null {
  if (hidden.size === 0) return event;
  return boardEventForViewer(
    (card) => isCardInVisibleProject(hidden, card),
    event,
  );
}

/**
 * What someone who sees the cards of `isVisible` receives for a live event, or
 * null for nothing. A hidden card's update arrives as its removal, so a card
 * moved into a hidden project leaves an open board.
 */
export function boardEventForViewer(
  isVisible: (card: ProjectAttributedCard) => boolean,
  event: SSEEvent,
): SSEEvent | null {
  const mayShow = (card: unknown) => {
    const parsed = ProjectAttributedCardSchema.safeParse(card);
    return parsed.success && isVisible(parsed.data);
  };
  switch (event.type) {
    case TASK_BOARD_ITEM_UPDATED_EVENT:
      return mayShow(event.data)
        ? event
        : {
            ...event,
            type: TASK_BOARD_ITEM_DELETED_EVENT,
            data: { id: event.subject },
          };
    case TASK_BOARD_ITEM_PRS_UPDATED_EVENT:
      return mayShow((event.data as { card?: unknown } | null)?.card)
        ? event
        : null;
    default:
      return event;
  }
}
