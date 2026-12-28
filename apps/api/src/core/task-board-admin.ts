/**
 * Who may read and act across every org's task board.
 *
 * One predicate, one place. Granting it takes a deploy (`STUDIO_ADMIN_ORG_IDS`),
 * which is the right amount of friction for "read every tenant's data".
 *
 * Deliberately NOT unioned with `DEPLOYMENT_ADMIN_EMAILS`: that allowlist is
 * per-human and gates /api/_admin. Two answers to "who is an admin" is already
 * one too many; silently unioning them is how the third appears.
 */

import { type Kysely, sql } from "kysely";
import { BOT_ROLE } from "@decocms/shared/auth/roles";
import { getSettings } from "@/settings";
import type { Database } from "@/storage/types";

/** Is THIS org one of the admin orgs? What the board's org picker is gated on:
 *  cross-org power belongs to the admin org you are standing in, not to you
 *  personally everywhere you go. */
export function isAdminOrgId(orgId: string | undefined): boolean {
  return !!orgId && getSettings().taskBoardAdminOrgIds.includes(orgId);
}

/**
 * Is this user a member of ANY admin org? Empty `STUDIO_ADMIN_ORG_IDS` = nobody.
 *
 * The org in the URL is the org being *acted on*, so membership of the admin
 * org has to be looked up separately — it is never the path org. A
 * membership holding the bot role doesn't count: the bot joins every org.
 */
export async function isTaskBoardAdminUser(
  db: Kysely<Database>,
  userId: string | undefined,
): Promise<boolean> {
  const adminOrgIds = getSettings().taskBoardAdminOrgIds;
  if (!userId || adminOrgIds.length === 0) return false;
  const row = await db
    .selectFrom("member")
    .select(["id"])
    .where("userId", "=", userId)
    .where("organizationId", "in", adminOrgIds)
    .where(sql<boolean>`not (${BOT_ROLE} = any(string_to_array(role, ',')))`)
    .executeTakeFirst();
  return !!row;
}

/**
 * The same question from inside a tool. Re-derived per call on purpose: a task
 * delegated while the feature was on must not keep cross-org power after the
 * org is removed from the env var.
 */
export async function isTaskBoardAdminCtx(ctx: {
  db?: Kysely<Database> | undefined;
  auth?: { user?: { id?: string } | null } | null;
}): Promise<boolean> {
  if (!ctx.db) return false;
  return isTaskBoardAdminUser(ctx.db, ctx.auth?.user?.id);
}

/** One audit line per cross-org access. Same shape as `deployment_admin_action`. */
export function auditTaskBoardAdminAction(props: {
  action: string;
  actorUserId: string | undefined;
  actorOrgId?: string | undefined;
  targetOrgId: string | undefined;
  [key: string]: unknown;
}): void {
  console.log("task_board_admin_action", props);
}
