import type { Kysely } from "kysely";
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
   * Replace a custom role's permissions with `change(current)`. The row is
   * locked meanwhile, so two edits of the same role can't drop each other's
   * changes. Null when the role doesn't exist.
   */
  async updatePermission(
    organizationId: string,
    role: string,
    change: (current: Permission) => Permission,
  ): Promise<{ before: OrganizationRoleView; after: Permission } | null> {
    return this.db.transaction().execute(async (trx) => {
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
        .set({ permission: JSON.stringify(after) })
        .where("id", "=", row.id)
        .where("organizationId", "=", organizationId)
        .execute();
      return { before, after };
    });
  }
}
