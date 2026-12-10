import { type Kysely, sql } from "kysely";
import {
  BOT_EXTRAS_ROLE,
  BOT_ROLE,
  type BuiltinRole,
} from "@decocms/shared/auth/roles";
import { BOT_ROLE_TOOLS } from "@decocms/shared/tools/registry-metadata";
import type { Database, Permission } from "../storage/types";

/** The static statement of `BOT_ROLE`, the same in every org. */
export function botRolePermission(): Permission {
  return { self: [...BOT_ROLE_TOOLS].sort() };
}

/**
 * The role a deployment-admin member-add may grant. The shared admin token
 * never grants `owner`: a leaked token must not be able to hand any org to
 * someone. A deployment admin's own session still can.
 */
export function assignableAdminRole(
  requested: unknown,
  viaToken: boolean,
): BuiltinRole | typeof BOT_ROLE | undefined {
  if (requested === BOT_ROLE) return BOT_ROLE;
  if (requested === "user" || requested === "admin") return requested;
  if (requested === "owner" && !viaToken) return "owner";
  return undefined;
}

/**
 * Creates the org's empty `bot-extras` role when it has none, before the bot
 * joins with `BOT_MEMBER_ROLE`. An existing row is left as the org edited it.
 */
export async function ensureBotExtrasRole(
  db: Kysely<Database>,
  organizationId: string,
): Promise<void> {
  // No unique (organizationId, role) index: serialize concurrent adds.
  await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`bot-extras-role:${organizationId}`})::bigint)`.execute(
      trx,
    );
    const existing = await trx
      .selectFrom("organizationRole")
      .select(["id"])
      .where("organizationId", "=", organizationId)
      .where("role", "=", BOT_EXTRAS_ROLE)
      .executeTakeFirst();
    if (existing) return;
    await trx
      .insertInto("organizationRole")
      .values({
        id: crypto.randomUUID(),
        organizationId,
        role: BOT_EXTRAS_ROLE,
        permission: JSON.stringify({}),
        createdAt: new Date().toISOString(),
      })
      .execute();
  });
}
