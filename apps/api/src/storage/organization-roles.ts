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
   * to `rename` when given: members holding it, pending invitations and
   * invite links follow it, in the same transaction. The row is locked
   * meanwhile, so two edits of the same role can't drop each other's
   * changes. Null when the role doesn't exist. `renamedMemberUserIds` lists
   * the users whose `member.role` changed, so their cached role can go.
   */
  async updatePermission(
    organizationId: string,
    role: string,
    change: (current: Permission) => Permission,
    rename?: string,
  ): Promise<{
    before: OrganizationRoleView;
    after: Permission;
    renamedMemberUserIds: string[];
  } | null> {
    return this.db.transaction().execute(async (trx) => {
      const renaming = rename !== undefined && rename !== role;
      if (renaming) {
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
      if (renaming) await refuseHeldName(trx, organizationId, rename);
      const after = change(before.permission);
      await trx
        .updateTable("organizationRole")
        .set({ permission: JSON.stringify(after), role: rename ?? row.role })
        .where("id", "=", row.id)
        .where("organizationId", "=", organizationId)
        .execute();
      let renamedMemberUserIds: string[] = [];
      if (renaming) {
        renamedMemberUserIds = await renameHeldRole(
          trx,
          organizationId,
          row.role,
          rename,
        );
      }
      return { before, after, renamedMemberUserIds };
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

/**
 * Where a role is held by name, comma-joined like `member.role`: members,
 * pending invitations (accepting one gives its role) and invite links.
 */
const ROLE_HOLDERS = [
  { table: "member", organizationColumn: "organizationId", pending: sql`true` },
  {
    table: "invitation",
    organizationColumn: "organizationId",
    pending: sql`status = 'pending'`,
  },
  {
    table: "organization_invite_links",
    organizationColumn: "organization_id",
    pending: sql`true`,
  },
] as const;

type RoleHolder = (typeof ROLE_HOLDERS)[number];

/** Rows of `holder` in the organization whose role list includes `role`. */
async function holding(
  trx: Transaction<Database>,
  holder: RoleHolder,
  organizationId: string,
  role: string,
): Promise<{ id: string; role: string }[]> {
  // LIKE only narrows the scan (`_` matches any character); rolesOf decides.
  const { rows } = await sql<{ id: string; role: string }>`
    select id, role from ${sql.table(holder.table)}
    where ${sql.ref(holder.organizationColumn)} = ${organizationId}
      and role like ${`%${role}%`}
      and ${holder.pending}
  `.execute(trx);
  return rows.filter((row) => rolesOf(row.role).includes(role));
}

/**
 * A role must not be renamed onto a name someone already holds without a
 * role row behind it: they would get the renamed role's permissions.
 */
async function refuseHeldName(
  trx: Transaction<Database>,
  organizationId: string,
  role: string,
): Promise<void> {
  for (const holder of ROLE_HOLDERS) {
    if ((await holding(trx, holder, organizationId, role)).length > 0) {
      throw new Error(
        `The role name "${role}" is still held by a member, invitation or invite link.`,
      );
    }
  }
}

/**
 * Rename `from` to `to` wherever it is held, keeping the other roles in each
 * list. Returns the user ids of the members whose role changed.
 */
async function renameHeldRole(
  trx: Transaction<Database>,
  organizationId: string,
  from: string,
  to: string,
): Promise<string[]> {
  const renamedMemberIds: string[] = [];
  for (const holder of ROLE_HOLDERS) {
    for (const row of await holding(trx, holder, organizationId, from)) {
      const roles = rolesOf(row.role);
      const renamed = [
        ...new Set(roles.map((one) => (one === from ? to : one))),
      ].join(",");
      await sql`
        update ${sql.table(holder.table)} set role = ${renamed}
        where id = ${row.id}
          and ${sql.ref(holder.organizationColumn)} = ${organizationId}
      `.execute(trx);
      if (holder.table === "member") renamedMemberIds.push(row.id);
    }
  }
  if (renamedMemberIds.length === 0) return [];
  const members = await trx
    .selectFrom("member")
    .select("userId")
    .where("organizationId", "=", organizationId)
    .where("id", "in", renamedMemberIds)
    .execute();
  return members.map((member) => member.userId);
}
