import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import type {
  Database,
  Permission,
  PermissionRequestKind,
  PermissionRequestStatus,
} from "./types";

/**
 * Permission requests (migration 280): a member asks for permissions it
 * lacks, and someone who holds them decides through a link. Every read and
 * write is scoped by organization.
 */

export interface PermissionRequestView {
  id: string;
  kind: PermissionRequestKind;
  permissions: Permission;
  reason: string;
  duration_seconds: number | null;
  target_role: string | null;
  /** `expired`: still pending, but past `expires_at`; it can't be decided. */
  status: PermissionRequestStatus | "expired";
  expires_at: string;
  created_at: string;
  decided_at: string | null;
  requester: { id: string; name: string | null; email: string | null };
  decided_by: { id: string; name: string | null } | null;
  granted_key: {
    id: string;
    expires_at: string | null;
    claimed: boolean;
  } | null;
}

/** Union of two permission maps, each resource's tools sorted and distinct. */
export function mergePermissions(a: Permission, b: Permission): Permission {
  const out: Permission = {};
  for (const map of [a, b]) {
    for (const [resource, tools] of Object.entries(map)) {
      out[resource] = [...new Set([...(out[resource] ?? []), ...tools])].sort();
    }
  }
  return out;
}

const iso = (d: Date | string) => new Date(d).toISOString();

/** A grant ending sooner than this is renewed when the connection is connected again. */
const KEEP_GRANT_MIN_MS = 24 * 60 * 60_000;

/**
 * How to take back a connection grant whose key wasn't minted: delete the
 * request it made, or put back the pending request it approved.
 */
export type ConnectionGrantUndo =
  | "delete"
  | { permissions: Permission; durationSeconds: number | null }
  | null;

/** A stored role's permission JSON, as Better Auth keeps it. */
const StoredPermissionSchema = z.record(z.string(), z.array(z.string()));

export class PermissionRequestStorage {
  constructor(private readonly db: Kysely<Database>) {}

  async create(input: {
    organizationId: string;
    requesterUserId: string;
    kind: PermissionRequestKind;
    permissions: Permission;
    reason: string;
    durationSeconds: number | null;
    targetRole: string | null;
    expiresAt: Date;
  }): Promise<string> {
    const id = generatePrefixedId("prq");
    await this.db
      .insertInto("permission_requests")
      .values({
        id,
        organization_id: input.organizationId,
        requester_user_id: input.requesterUserId,
        kind: input.kind,
        permissions: JSON.stringify(input.permissions),
        reason: input.reason,
        duration_seconds: input.durationSeconds,
        target_role: input.targetRole,
        expires_at: input.expiresAt,
        decided_by: null,
        granted_key_id: null,
        granted_key_enc: null,
      })
      .execute();
    return id;
  }

  async get(
    organizationId: string,
    id: string,
  ): Promise<PermissionRequestView | null> {
    const row = await this.db
      .selectFrom("permission_requests as r")
      .innerJoin("user as u", "u.id", "r.requester_user_id")
      .leftJoin("user as d", "d.id", "r.decided_by")
      .select([
        "r.id",
        "r.kind",
        "r.permissions",
        "r.reason",
        "r.duration_seconds",
        "r.target_role",
        "r.status",
        "r.expires_at",
        "r.created_at",
        "r.decided_at",
        "r.requester_user_id",
        "u.name as requester_name",
        "u.email as requester_email",
        "r.decided_by",
        "d.name as decider_name",
        "r.granted_key_id",
        "r.granted_key_expires_at",
        "r.granted_key_claimed_at",
        "r.granted_key_enc",
      ])
      .where("r.organization_id", "=", organizationId)
      .where("r.id", "=", id)
      .executeTakeFirst();
    if (!row) return null;
    const expired =
      row.status === "pending" && new Date(row.expires_at) <= new Date();
    return {
      id: row.id,
      kind: row.kind,
      permissions: row.permissions,
      reason: row.reason,
      duration_seconds: row.duration_seconds,
      target_role: row.target_role,
      status: expired ? "expired" : row.status,
      expires_at: iso(row.expires_at),
      created_at: iso(row.created_at),
      decided_at: row.decided_at ? iso(row.decided_at) : null,
      requester: {
        id: row.requester_user_id,
        name: row.requester_name ?? null,
        email: row.requester_email ?? null,
      },
      decided_by: row.decided_by
        ? { id: row.decided_by, name: row.decider_name ?? null }
        : null,
      granted_key: row.granted_key_id
        ? {
            id: row.granted_key_id,
            expires_at: row.granted_key_expires_at
              ? iso(row.granted_key_expires_at)
              : null,
            claimed:
              row.granted_key_claimed_at !== null ||
              row.granted_key_enc === null,
          }
        : null,
    };
  }

  /**
   * Request ids, newest first: the caller's own (`mine`), or others' still
   * pending and unexpired (`others`, for deciding).
   */
  async listIds(
    organizationId: string,
    userId: string,
    scope: "mine" | "others",
    limit: number,
  ): Promise<string[]> {
    let q = this.db
      .selectFrom("permission_requests")
      .select("id")
      .where("organization_id", "=", organizationId);
    q =
      scope === "mine"
        ? q.where("requester_user_id", "=", userId)
        : q
            .where("requester_user_id", "!=", userId)
            .where("status", "=", "pending")
            .where("expires_at", ">", new Date());
    const rows = await q.orderBy("created_at", "desc").limit(limit).execute();
    return rows.map((r) => r.id);
  }

  /**
   * Record a decision on a pending, unexpired request. Returns false when
   * someone else decided first or it expired: only one decision ever lands.
   */
  async decide(
    organizationId: string,
    id: string,
    decision: { status: "approved" | "denied"; decidedBy: string },
  ): Promise<boolean> {
    const res = await this.db
      .updateTable("permission_requests")
      .set({
        status: decision.status,
        decided_by: decision.decidedBy,
        decided_at: new Date(),
      })
      .where("organization_id", "=", organizationId)
      .where("id", "=", id)
      .where("status", "=", "pending")
      .where("expires_at", ">", new Date())
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0;
  }

  /**
   * What granting a connection's creator on connect checks: who made it and
   * their role in the org, and its type and status.
   */
  async connectionForGrant(
    organizationId: string,
    connectionId: string,
  ): Promise<{
    createdBy: string;
    creatorRole: string | null;
    type: string;
    status: string;
  } | null> {
    const row = await this.db
      .selectFrom("connections as c")
      .leftJoin("member as m", (join) =>
        join
          .onRef("m.userId", "=", "c.created_by")
          .on("m.organizationId", "=", organizationId),
      )
      .select(["c.created_by", "c.connection_type", "c.status", "m.role"])
      .where("c.organization_id", "=", organizationId)
      .where("c.id", "=", connectionId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      createdBy: row.created_by,
      creatorRole: row.role ?? null,
      type: row.connection_type,
      status: row.status,
    };
  }

  /**
   * Whether this Studio issued the OAuth access token: a connection to
   * Studio itself would carry the person's own Studio access.
   */
  async isStudioAccessToken(accessToken: string): Promise<boolean> {
    const { rows } = await sql`
      SELECT 1 FROM "oauthAccessToken" WHERE "accessToken" = ${accessToken}
    `.execute(this.db);
    return rows.length > 0;
  }

  /**
   * Approve the requester's grant of every tool of one connection for
   * `durationSeconds`, at most once at a time. Under a lock per requester and
   * connection: a grant still in force for more than a day (or being minted)
   * is kept; else the newest pending temporary_grant for that connection
   * alone is approved, widened to the whole connection and the duration;
   * else an approved one is made. `undo`: when `mint`, the caller mints its
   * key and passes `undo` to `undoConnectionGrant` if that fails.
   */
  async approveConnectionGrant(input: {
    organizationId: string;
    requesterUserId: string;
    connectionId: string;
    decidedBy: string;
    reason: string;
    durationSeconds: number;
    expiresAt: Date;
  }): Promise<{ id: string; mint: boolean; undo: ConnectionGrantUndo }> {
    const { organizationId, requesterUserId, connectionId } = input;
    const permissions = { [connectionId]: ["*"] };
    return this.db.transaction().execute(async (trx) => {
      const lock = `permission-grant:${organizationId}:${requesterUserId}:${connectionId}`;
      await sql`select pg_advisory_xact_lock(hashtext(${lock})::bigint)`.execute(
        trx,
      );
      const now = new Date();
      const mine = trx
        .selectFrom("permission_requests as r")
        .where("r.organization_id", "=", organizationId)
        .where("r.requester_user_id", "=", requesterUserId)
        .where("r.kind", "=", "temporary_grant");

      const inForce = await mine
        .select("r.id")
        .where("r.status", "=", "approved")
        .where(
          sql<boolean>`r.permissions @> ${JSON.stringify(permissions)}::jsonb`,
        )
        .where((eb) =>
          eb.or([
            // Approved a moment ago; its key is being minted.
            eb.and([
              eb("r.granted_key_id", "is", null),
              eb("r.decided_at", ">", new Date(now.getTime() - 5 * 60_000)),
            ]),
            eb.and([
              eb.or([
                eb("r.granted_key_expires_at", "is", null),
                eb(
                  "r.granted_key_expires_at",
                  ">",
                  new Date(now.getTime() + KEEP_GRANT_MIN_MS),
                ),
              ]),
              sql<boolean>`exists (select 1 from apikey a where a.id = r.granted_key_id)`,
            ]),
          ]),
        )
        .executeTakeFirst();
      if (inForce) return { id: inForce.id, mint: false, undo: null };

      const decision = {
        status: "approved" as const,
        decided_by: input.decidedBy,
        decided_at: now,
        permissions: JSON.stringify(permissions),
        duration_seconds: input.durationSeconds,
      };
      const pending = await mine
        .select(["r.id", "r.permissions", "r.duration_seconds"])
        .where("r.status", "=", "pending")
        .where("r.expires_at", ">", now)
        .where(sql<boolean>`r.permissions -> ${connectionId} is not null`)
        .where(sql<boolean>`r.permissions - ${connectionId} = '{}'::jsonb`)
        .orderBy("r.created_at", "desc")
        .forUpdate()
        .executeTakeFirst();
      if (pending) {
        await trx
          .updateTable("permission_requests")
          .set(decision)
          .where("id", "=", pending.id)
          .execute();
        return {
          id: pending.id,
          mint: true,
          undo: {
            permissions: pending.permissions,
            durationSeconds: pending.duration_seconds,
          },
        };
      }

      const id = generatePrefixedId("prq");
      await trx
        .insertInto("permission_requests")
        .values({
          id,
          organization_id: organizationId,
          requester_user_id: requesterUserId,
          kind: "temporary_grant",
          reason: input.reason,
          target_role: null,
          expires_at: input.expiresAt,
          granted_key_id: null,
          granted_key_enc: null,
          ...decision,
        })
        .execute();
      return { id, mint: true, undo: "delete" };
    });
  }

  /**
   * A connection grant whose key couldn't be minted: one it made is
   * dropped, and a request it approved is pending again, as it was asked.
   */
  async undoConnectionGrant(
    organizationId: string,
    id: string,
    undo: ConnectionGrantUndo,
  ): Promise<void> {
    if (undo === null) return;
    if (undo === "delete") {
      await this.db
        .deleteFrom("permission_requests")
        .where("organization_id", "=", organizationId)
        .where("id", "=", id)
        .where("granted_key_id", "is", null)
        .execute();
      return;
    }
    await this.db
      .updateTable("permission_requests")
      .set({
        status: "pending",
        decided_by: null,
        decided_at: null,
        permissions: JSON.stringify(undo.permissions),
        duration_seconds: undo.durationSeconds,
      })
      .where("organization_id", "=", organizationId)
      .where("id", "=", id)
      .where("granted_key_id", "is", null)
      .execute();
  }

  /** Undo an approval whose grant failed, so it can be decided again. */
  async reopen(organizationId: string, id: string): Promise<void> {
    await this.db
      .updateTable("permission_requests")
      .set({ status: "pending", decided_by: null, decided_at: null })
      .where("organization_id", "=", organizationId)
      .where("id", "=", id)
      .where("granted_key_id", "is", null)
      .execute();
  }

  /** Keep the minted key (encrypted) until the requester claims it. */
  async attachKey(
    organizationId: string,
    id: string,
    key: { id: string; encrypted: string; expiresAt: Date | null },
  ): Promise<void> {
    await this.db
      .updateTable("permission_requests")
      .set({
        granted_key_id: key.id,
        granted_key_enc: key.encrypted,
        granted_key_expires_at: key.expiresAt,
      })
      .where("organization_id", "=", organizationId)
      .where("id", "=", id)
      .execute();
  }

  /** Revoke a key minted for a request whose grant then failed. */
  async revokeKey(keyId: string): Promise<void> {
    await sql`DELETE FROM apikey WHERE id = ${keyId}`.execute(this.db);
  }

  /**
   * Drop the encrypted copies of keys that expired unclaimed: nothing can use
   * them, and a bearer secret shouldn't outlive its key.
   */
  async purgeExpiredKeys(organizationId: string): Promise<void> {
    await this.db
      .updateTable("permission_requests")
      .set({ granted_key_enc: null })
      .where("organization_id", "=", organizationId)
      .where("granted_key_enc", "is not", null)
      .where("granted_key_expires_at", "<", new Date())
      .execute();
  }

  /**
   * Hand the encrypted key to its requester exactly once: the stored copy is
   * cleared in the same statement that returns it.
   */
  async claimKey(
    organizationId: string,
    id: string,
    requesterUserId: string,
  ): Promise<string | null> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("permission_requests")
        .select("granted_key_enc")
        .where("organization_id", "=", organizationId)
        .where("id", "=", id)
        .where("requester_user_id", "=", requesterUserId)
        .where("granted_key_enc", "is not", null)
        .where((eb) =>
          eb.or([
            eb("granted_key_expires_at", "is", null),
            eb("granted_key_expires_at", ">", new Date()),
          ]),
        )
        .forUpdate()
        .executeTakeFirst();
      if (!row?.granted_key_enc) return null;
      await trx
        .updateTable("permission_requests")
        .set({ granted_key_enc: null, granted_key_claimed_at: new Date() })
        .where("id", "=", id)
        .execute();
      return row.granted_key_enc;
    });
  }

  /** The member's role string in an org (comma-joined when several), or null. */
  async memberRole(
    organizationId: string,
    userId: string,
  ): Promise<string | null> {
    const row = await this.db
      .selectFrom("member")
      .select("role")
      .where("organizationId", "=", organizationId)
      .where("userId", "=", userId)
      .executeTakeFirst();
    return row?.role ?? null;
  }

  /** Whether a custom role (a row in organizationRole) exists in the org. */
  async customRoleExists(
    organizationId: string,
    role: string,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("organizationRole")
      .select("id")
      .where("organizationId", "=", organizationId)
      .where("role", "=", role)
      .executeTakeFirst();
    return !!row;
  }

  /** A custom role's current permissions, or null when it doesn't exist. */
  async rolePermissions(
    organizationId: string,
    role: string,
  ): Promise<Permission | null> {
    const row = await this.db
      .selectFrom("organizationRole")
      .select("permission")
      .where("organizationId", "=", organizationId)
      .where("role", "=", role)
      .executeTakeFirst();
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.permission || "{}");
    } catch {
      return null;
    }
    const current = StoredPermissionSchema.safeParse(parsed);
    return current.success ? current.data : null;
  }

  /**
   * Add permissions to a custom role, keeping what it has. Locked, so two
   * approvals for the same role can't drop each other's additions.
   */
  async addToRole(
    organizationId: string,
    role: string,
    permissions: Permission,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("organizationRole")
        .select(["id", "permission"])
        .where("organizationId", "=", organizationId)
        .where("role", "=", role)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.permission || "{}");
      } catch {
        parsed = undefined;
      }
      const current = StoredPermissionSchema.safeParse(parsed);
      if (!current.success) {
        throw new Error(`The role "${role}" has unreadable permissions.`);
      }
      await trx
        .updateTable("organizationRole")
        .set({
          permission: JSON.stringify(
            mergePermissions(current.data, permissions),
          ),
        })
        .where("id", "=", row.id)
        .execute();
      return true;
    });
  }
}
