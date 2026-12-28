import { type Kysely, sql } from "kysely";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import {
  BOT_EXTRAS_ROLE,
  BOT_MEMBER_ROLE,
  BOT_ROLE,
  type BuiltinRole,
} from "@decocms/shared/auth/roles";
import {
  BOT_ROLE_TOOLS,
  type ToolName,
} from "@decocms/shared/tools/registry-metadata";
import { ensureDexAutomation } from "../automations/builtin";
import { isProvisionalUserId } from "../storage/channel-account-takeover";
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
 * What Dex may do in a founder's org beyond the `bot` role: open a pull
 * request on the org's repository (`changes:propose`). In the org's
 * `bot-extras`, not in `bot`: Dex is a member of every org. Not merge it:
 * nothing in Studio checks that the founder approved, and a merge publishes
 * the site. Migration 321 gave the orgs provisioned before.
 */
export const FOUNDER_DEX_TOOLS: readonly ToolName[] = [
  "CHANGE_REQUEST_OPEN",
  "REPOSITORY_COMMIT_FILES",
  "REPOSITORY_READ_FILE",
];

/**
 * Creates the org's `bot-extras` role when it has none, before the bot joins
 * with `BOT_MEMBER_ROLE`: empty, or holding `selfTools` (a founder org's
 * `FOUNDER_DEX_TOOLS`), written in the same insert so the role never exists
 * without them. An existing row is left as the org edited it.
 */
export async function ensureBotExtrasRole(
  db: Kysely<Database>,
  organizationId: string,
  selfTools: readonly ToolName[] = [],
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
        permission: JSON.stringify(
          selfTools.length > 0 ? { self: selfTools } : {},
        ),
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
 * Adds Dex to an org that was just created, as every org has it, with its
 * built-in automation (`ensureDexAutomation`). One a channel account's
 * provisional user created is a founder org, whose `bot-extras` starts with
 * `FOUNDER_DEX_TOOLS`. Skipped where Dex doesn't exist or created the org
 * itself. Never throws: an org is created whether or not Dex joins it.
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
    const founderOrg = await isProvisionalUserId(db, creatorId);
    await ensureBotExtrasRole(
      db,
      organizationId,
      founderOrg ? FOUNDER_DEX_TOOLS : [],
    );
    await addMemberIdempotent(authApi, dexId, organizationId, BOT_MEMBER_ROLE);
    await ensureDexAutomation(db, { organizationId, dexId });
  } catch (err) {
    console.error("Failed to add Dex to the new organization:", err);
  }
}
