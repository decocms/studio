import { type Kysely, sql } from "kysely";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import {
  BOT_EXTRAS_ROLE,
  BOT_MEMBER_ROLE,
  BOT_ROLE,
  type BuiltinRole,
} from "@decocms/shared/auth/roles";
import { parseOrgMetadata } from "@decocms/shared/organization/org-archived";
import { BOT_ROLE_TOOLS } from "@decocms/shared/tools/registry-metadata";
import type { Database, Permission } from "../storage/types";
import {
  addMemberIdempotent,
  type AuthOrganizationApi,
} from "./ensure-user-organization";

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

/** Dex's user: the verified account with `DEX_EMAIL`, or null where none
 *  exists (dev, CI, self-hosted). As for built-in automations, an unverified
 *  address names nobody. */
export async function dexUserId(db: Kysely<Database>): Promise<string | null> {
  const row = await db
    .selectFrom("user")
    .select("id")
    .where(sql<boolean>`lower(email) = ${DEX_EMAIL}`)
    .where(sql<boolean>`"emailVerified" is true`)
    .executeTakeFirst();
  return row?.id ?? null;
}

/**
 * Key in `organization.metadata` set when a person removes Dex from the org,
 * so nothing adds it back on its own; an explicit re-add clears it.
 */
export const DEX_REMOVED_AT_KEY = "dexRemovedAt";

async function updateOrgMetadata(
  db: Kysely<Database>,
  organizationId: string,
  change: (metadata: Record<string, unknown>) => boolean,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const org = await trx
      .selectFrom("organization")
      .select("metadata")
      .where("id", "=", organizationId)
      .forUpdate()
      .executeTakeFirst();
    if (!org) return;
    const metadata = parseOrgMetadata(org.metadata);
    if (!change(metadata)) return;
    await trx
      .updateTable("organization")
      .set({ metadata: JSON.stringify(metadata) })
      .where("id", "=", organizationId)
      .execute();
  });
}

export function markDexRemoved(
  db: Kysely<Database>,
  organizationId: string,
): Promise<void> {
  return updateOrgMetadata(db, organizationId, (metadata) => {
    metadata[DEX_REMOVED_AT_KEY] = new Date().toISOString();
    return true;
  });
}

export function clearDexRemoved(
  db: Kysely<Database>,
  organizationId: string,
): Promise<void> {
  return updateOrgMetadata(db, organizationId, (metadata) => {
    if (!(DEX_REMOVED_AT_KEY in metadata)) return false;
    delete metadata[DEX_REMOVED_AT_KEY];
    return true;
  });
}

/**
 * Adds Dex to an org that was just created, as every org has it. Skipped
 * where Dex doesn't exist, created the org itself, or was removed from it.
 * Never throws: an org is created whether or not Dex joins it.
 */
export async function addDexToNewOrg(
  db: Kysely<Database>,
  authApi: AuthOrganizationApi,
  organizationId: string,
  creatorId: string,
): Promise<void> {
  try {
    const dexId = await dexUserId(db);
    if (!dexId || dexId === creatorId) return;
    const org = await db
      .selectFrom("organization")
      .select("metadata")
      .where("id", "=", organizationId)
      .executeTakeFirst();
    if (!org || DEX_REMOVED_AT_KEY in parseOrgMetadata(org.metadata)) return;
    await ensureBotExtrasRole(db, organizationId);
    await addMemberIdempotent(authApi, dexId, organizationId, BOT_MEMBER_ROLE);
  } catch (err) {
    console.error("Failed to add Dex to the new organization:", err);
  }
}
