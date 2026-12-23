import {
  BOT_EXTRAS_ROLE,
  BOT_ROLE,
  hasAdminRole,
  hasBotRole,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { ensureBotExtrasRole } from "@/auth/bot-role";
import { ForbiddenError } from "@/core/access-control";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { isProvisionalUserId } from "@/storage/channel-account-takeover";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import type { Permission } from "@/storage/types";
import { audit } from "./audit";

/** Connections that sign in with OAuth; an agent (VIRTUAL) or STDIO doesn't. */
const OAUTH_CONNECTION_TYPES = new Set(["HTTP", "SSE", "Websocket"]);

/**
 * Lets a bot member use every tool of a connection for good, by adding it to
 * the org's `bot-extras` role, as an approved role_grant would. Only when the
 * caller is an owner or admin of the org (who may approve one) and the bot
 * has that role. Whether the bot has it. Audited when the role changes.
 */
export async function grantConnectionToBot(
  ctx: StudioContext,
  organizationId: string,
  botUserId: string,
  connectionId: string,
  via: "connect" | "connect-wp",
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
  const before = await ctx.storage.permissionRequests.rolePermissions(
    organizationId,
    BOT_EXTRAS_ROLE,
  );
  // Also when the role has it already: that records the grant (`addToRole`).
  const granted = await ctx.storage.permissionRequests.addToRole(
    organizationId,
    BOT_EXTRAS_ROLE,
    { [connectionId]: ["*"] },
  );
  if (granted && !before?.[connectionId]?.includes("*")) {
    audit("approved", {
      organization_id: organizationId,
      actor_user_id: getUserId(ctx),
      requester_user_id: botUserId,
      kind: "role_grant",
      permissions: { [connectionId]: ["*"] },
      target_role: BOT_EXTRAS_ROLE,
      via,
    });
  }
  return granted;
}

/** What the page that connected it shows: whether the bot has it, and which. */
interface ConnectionGrant {
  granted: boolean;
  grantee: { id: string; name: string | null } | null;
}

export const NOT_GRANTED: ConnectionGrant = { granted: false, grantee: null };

function sameOrigin(a: string | null | undefined, b: string): boolean {
  try {
    return !!a && new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The bot that created a connection the caller connected, when the bot may
 * be handed it: a person's own session, a bot's (not the caller's) active
 * OAuth connection with a stored token, and not to this Studio.
 */
export async function creatingBot(
  ctx: StudioContext,
  organizationId: string,
  userId: string,
  connectionId: string,
) {
  // As for deciding: a person in their own browser, never an agent or a key.
  if (ctx.auth.method !== "session") {
    throw new ForbiddenError("Grant access from Studio, signed in.");
  }
  const connection = await ctx.storage.permissionRequests.connectionForGrant(
    organizationId,
    connectionId,
  );
  if (!connection) throw new Error("Connection not found.");
  const botId = connection.createdBy;
  if (
    botId === userId ||
    !rolesOf(connection.creatorRole).includes(BOT_ROLE) ||
    connection.status === "inactive" ||
    !OAUTH_CONNECTION_TYPES.has(connection.type) ||
    (await isProvisionalUserId(ctx.db, botId))
  ) {
    return null;
  }
  // Connected through OAuth, and not to this Studio: a Studio token would
  // hand the bot the person's own access to all of it. The proxy falls back
  // to `connection_token` when the OAuth token can't be used, so that one
  // is checked too.
  const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
  const token = await tokenStorage.get(connectionId);
  const stored = await ctx.storage.connections.findById(
    connectionId,
    organizationId,
  );
  if (
    !token ||
    !stored ||
    sameOrigin(stored.connection_url, ctx.baseUrl) ||
    (await ctx.storage.permissionRequests.isStudioAccessToken(
      token.accessToken,
    )) ||
    (!!stored.connection_token &&
      (await ctx.storage.permissionRequests.isStudioAccessToken(
        stored.connection_token,
      )))
  ) {
    return null;
  }
  return {
    id: botId,
    name: connection.creatorName,
    grantedBefore: connection.grantedToBotBefore,
    token,
    tokenStorage,
  };
}

/** Gives the connection to the bot `creatingBot` found. */
export async function grantToCreator(
  ctx: StudioContext,
  organizationId: string,
  bot: { id: string; name: string | null },
  connectionId: string,
): Promise<ConnectionGrant> {
  return (await grantConnectionToBot(
    ctx,
    organizationId,
    bot.id,
    connectionId,
    "connect",
  ))
    ? { granted: true, grantee: { id: bot.id, name: bot.name } }
    : NOT_GRANTED;
}

/**
 * Whether saving a token must leave the role as it is, because an admin
 * already chose what it has of the connection: some of its tools, or nothing
 * after it had been granted.
 */
export function adminAlreadyChose(
  role: Permission | null,
  connectionId: string,
  grantedBefore: boolean,
): boolean {
  const tools = role?.[connectionId];
  return tools ? !tools.includes("*") : grantedBefore;
}

/**
 * Right after a connection's OAuth token is saved, gives it to the bot that
 * created it, under the rules of PERMISSION_REQUEST_GRANT_CONNECTION. Where
 * that tool refuses the caller, this grants nothing: a key, an agent or a
 * member may still save the token. Nor does authorizing again give back what
 * an admin took from the role; the tool does, when someone asks for it.
 */
export async function grantOnTokenSaved(
  ctx: StudioContext,
  organizationId: string,
  connectionId: string,
): Promise<ConnectionGrant> {
  const userId = ctx.auth.user?.id;
  if (
    !userId ||
    ctx.auth.method !== "session" ||
    !hasAdminRole(ctx.access.getRole())
  ) {
    return NOT_GRANTED;
  }
  const bot = await creatingBot(ctx, organizationId, userId, connectionId);
  if (!bot) return NOT_GRANTED;
  const role = await ctx.storage.permissionRequests.rolePermissions(
    organizationId,
    BOT_EXTRAS_ROLE,
  );
  if (adminAlreadyChose(role, connectionId, bot.grantedBefore)) {
    return NOT_GRANTED;
  }
  return grantToCreator(ctx, organizationId, bot, connectionId);
}
