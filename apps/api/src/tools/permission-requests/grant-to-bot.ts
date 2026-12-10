import {
  BOT_EXTRAS_ROLE,
  hasAdminRole,
  hasBotRole,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { ensureBotExtrasRole } from "@/auth/bot-role";
import type { StudioContext } from "@/core/studio-context";

/**
 * Lets a bot member use every tool of a connection for good, by adding it to
 * the org's `bot-extras` role, as an approved role_grant would. Only when the
 * caller is an owner or admin of the org (who may approve one) and the bot
 * has that role; otherwise it asks with a permission request. Whether the
 * bot has it.
 */
export async function grantConnectionToBot(
  ctx: StudioContext,
  organizationId: string,
  botUserId: string,
  connectionId: string,
): Promise<boolean> {
  // The caller's role in this org (the URL's), not the session's active one.
  if (!hasAdminRole(ctx.access.getRole())) return false;
  const role = await ctx.storage.permissionRequests.memberRole(
    organizationId,
    botUserId,
  );
  if (!hasBotRole(role) || !rolesOf(role).includes(BOT_EXTRAS_ROLE)) {
    return false;
  }
  await ensureBotExtrasRole(ctx.db, organizationId);
  return ctx.storage.permissionRequests.addToRole(
    organizationId,
    BOT_EXTRAS_ROLE,
    { [connectionId]: ["*"] },
  );
}
