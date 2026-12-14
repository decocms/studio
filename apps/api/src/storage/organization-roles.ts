import { rolesOf } from "@decocms/shared/auth/roles";
import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import type { Database, Permission } from "./types";

/**
 * An organization's custom roles: the `organizationRole` rows Better Auth's
 * dynamic access control keeps, one per role name in each organization. Every
 * read and write is scoped by organization.
 */

export interface OrganizationRoleView {
  id: string;
  role: string;
  permission: Permission;
}

/** The most custom roles one organization can have. */
export const MAX_ROLES_PER_ORGANIZATION = 500;

/** A stored role's permission JSON, as Better Auth keeps it. */
const StoredPermissionSchema = z.record(z.string(), z.array(z.string()));

function parsePermission(role: string, raw: string | null): Permission {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    parsed = undefined;
  }
  const result = StoredPermissionSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`The role "${role}" has unreadable permissions.`);
  }
  return result.data;
}

export class OrganizationRoleStorage {
  constructor(private readonly db: Kysely<Database>) {}

  async get(
    organizationId: string,
    role: string,
  ): Promise<OrganizationRoleView | null> {
    const row = await this.db
      .selectFrom("organizationRole")
      .select(["id", "role", "permission"])
      .where("organizationId", "=", organizationId)
      .where("role", "=", role)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      role: row.role,
      permission: parsePermission(row.role, row.permission),
    };
  }

  /**
   * Add a custom role. Throws when the organization already has a role of
   * that name or has reached MAX_ROLES_PER_ORGANIZATION.
   */
  async create(
    organizationId: string,
    role: string,
    permission: Permission,
  ): Promise<OrganizationRoleView> {
    return this.db.transaction().execute(async (trx) => {
      await lockRoleNames(trx, organizationId);
      const { count } = await trx
        .selectFrom("organizationRole")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("organizationId", "=", organizationId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= MAX_ROLES_PER_ORGANIZATION) {
        throw new Error(
          `An organization can have at most ${MAX_ROLES_PER_ORGANIZATION} custom roles.`,
        );
      }
      await refuseTakenName(trx, organizationId, role);
      const id = crypto.randomUUID();
      await trx
        .insertInto("organizationRole")
        .values({
          id,
          organizationId,
          role,
          permission: JSON.stringify(permission),
          createdAt: new Date().toISOString(),
        })
        .execute();
      return { id, role, permission };
    });
  }

  /**
   * Replace a custom role's permissions with `change(current)`, and rename it
   * to `rename` when given, members holding it included. The row is locked
   * meanwhile, so two edits of the same role can't drop each other's
   * changes. Null when the role doesn't exist.
   */
  async updatePermission(
    organizationId: string,
    role: string,
    change: (current: Permission) => Permission,
    rename?: string,
  ): Promise<{ before: OrganizationRoleView; after: Permission } | null> {
    return this.db.transaction().execute(async (trx) => {
      if (rename !== undefined && rename !== role) {
        await lockRoleNames(trx, organizationId);
        await refuseTakenName(trx, organizationId, rename);
      }
      const row = await trx
        .selectFrom("organizationRole")
        .select(["id", "role", "permission"])
        .where("organizationId", "=", organizationId)
        .where("role", "=", role)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return null;
      const before: OrganizationRoleView = {
        id: row.id,
        role: row.role,
        permission: parsePermission(row.role, row.permission),
      };
      const after = change(before.permission);
      await trx
        .updateTable("organizationRole")
        .set({ permission: JSON.stringify(after), role: rename ?? row.role })
        .where("id", "=", row.id)
        .where("organizationId", "=", organizationId)
        .execute();
      if (rename !== undefined && rename !== row.role) {
        await renameMemberRoles(trx, organizationId, row.role, rename);
      }
      return { before, after };
    });
  }
}

/**
 * Serialize writes that pick a role name in one organization: the table has
 * no unique (organizationId, role) index.
 */
async function lockRoleNames(
  trx: Transaction<Database>,
  organizationId: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${`organization-role-names:${organizationId}`})::bigint)`.execute(
    trx,
  );
}

async function refuseTakenName(
  trx: Transaction<Database>,
  organizationId: string,
  role: string,
): Promise<void> {
  const taken = await trx
    .selectFrom("organizationRole")
    .select("id")
    .where("organizationId", "=", organizationId)
    .where("role", "=", role)
    .executeTakeFirst();
  if (taken) throw new Error(`A role named "${role}" already exists.`);
}

/** Members hold roles by name, comma-joined; keep their other roles as they are. */
async function renameMemberRoles(
  trx: Transaction<Database>,
  organizationId: string,
  from: string,
  to: string,
): Promise<void> {
  const members = await trx
    .selectFrom("member")
    .select(["id", "role"])
    .where("organizationId", "=", organizationId)
    .where("role", "like", `%${from}%`)
    .execute();
  for (const member of members) {
    const roles = rolesOf(member.role);
    if (!roles.includes(from)) continue;
    await trx
      .updateTable("member")
      .set({
        role: [...new Set(roles.map((one) => (one === from ? to : one)))].join(
          ",",
        ),
      })
      .where("id", "=", member.id)
      .where("organizationId", "=", organizationId)
      .execute();
  }
}
