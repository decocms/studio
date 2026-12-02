import type { Kysely } from "kysely";
import { BOT_ROLE, type BuiltinRole } from "@decocms/shared/auth/roles";
import { BOT_ROLE_TOOLS } from "@decocms/shared/tools/registry-metadata";
import type { Database, Permission } from "../storage/types";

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
 * Creates the org's `bot` role with the platform's default permission when the
 * org has none. An existing row is left as it is: the org's owners and admins
 * edit it in Settings → Roles like any custom role, so a bot can hold more or
 * less in one org than in another.
 */
export async function ensureBotRole(
  db: Kysely<Database>,
  organizationId: string,
): Promise<void> {
  const existing = await db
    .selectFrom("organizationRole")
    .select(["id"])
    .where("organizationId", "=", organizationId)
    .where("role", "=", BOT_ROLE)
    .executeTakeFirst();
  if (existing) return;
  await db
    .insertInto("organizationRole")
    .values({
      id: crypto.randomUUID(),
      organizationId,
      role: BOT_ROLE,
      permission: JSON.stringify(botRolePermission()),
      createdAt: new Date().toISOString(),
    })
    .execute();
}
