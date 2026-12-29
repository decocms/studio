import { BOT_EXTRAS_ROLE } from "@decocms/shared/auth/roles";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import { MCP_OAUTH_TABLES } from "../auth/mcp-oauth";
import { hashOAuthToken } from "../auth/mcp-session";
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

/**
 * In a connection's metadata: when `bot-extras` last got tools of it. With
 * the role no longer holding it, someone took it away.
 */
const BOT_GRANTED_AT = "botExtrasGrantedAt";

const iso = (d: Date | string) => new Date(d).toISOString();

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
   * Keep the channel conversation where these requests' links were just
   * sent, when the thread `threadId` is a segment's and `requesterUserId`
   * made them. A link sent again moves its request to the latest one.
   */
  async keepConversation(input: {
    organizationId: string;
    requesterUserId: string;
    threadId: string;
    ids: string[];
  }): Promise<void> {
    await this.db
      .updateTable("permission_requests as r")
      .from((eb) =>
        eb
          .selectFrom("channel_segments")
          .select("id")
          .where("organization_id", "=", input.organizationId)
          .where("thread_id", "=", input.threadId)
          .orderBy("last_message_at", "desc")
          .limit(1)
          .as("s"),
      )
      .set((eb) => ({ channel_segment_id: eb.ref("s.id") }))
      .where("r.organization_id", "=", input.organizationId)
      .where("r.requester_user_id", "=", input.requesterUserId)
      .where("r.id", "in", input.ids)
      .where("r.status", "=", "pending")
      .execute();
  }

  /** The segment of the channel conversation the request's link was sent
   *  to; null when it was sent to none. */
  async conversationSegment(
    organizationId: string,
    id: string,
  ): Promise<string | null> {
    const row = await this.db
      .selectFrom("permission_requests")
      .select("channel_segment_id")
      .where("organization_id", "=", organizationId)
      .where("id", "=", id)
      .executeTakeFirst();
    return row?.channel_segment_id ?? null;
  }

  /**
   * What granting a connection's creator on connect checks: who made it and
   * their role in the org, its type and status, and whether `bot-extras` was
   * ever given it (false for grants made before that was recorded).
   */
  async connectionForGrant(
    organizationId: string,
    connectionId: string,
  ): Promise<{
    createdBy: string;
    creatorName: string | null;
    creatorRole: string | null;
    type: string;
    status: string;
    grantedToBotBefore: boolean;
  } | null> {
    const row = await this.db
      .selectFrom("connections as c")
      .leftJoin("member as m", (join) =>
        join
          .onRef("m.userId", "=", "c.created_by")
          .on("m.organizationId", "=", organizationId),
      )
      .leftJoin("user as u", "u.id", "c.created_by")
      .select([
        "c.created_by",
        "c.connection_type",
        "c.status",
        "m.role",
        "u.name",
        sql<boolean>`coalesce(c.metadata::jsonb ->> ${BOT_GRANTED_AT}, '') <> ''`.as(
          "granted_before",
        ),
      ])
      .where("c.organization_id", "=", organizationId)
      .where("c.id", "=", connectionId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      createdBy: row.created_by,
      creatorName: row.name ?? null,
      creatorRole: row.role ?? null,
      type: row.connection_type,
      status: row.status,
      grantedToBotBefore: row.granted_before,
    };
  }

  /**
   * Whether this Studio issued the OAuth access token: a connection to
   * Studio itself would carry the person's own Studio access.
   */
  async isStudioAccessToken(accessToken: string): Promise<boolean> {
    // The OAuth provider stores a hash of each token (auth/mcp-session.ts).
    const { rows } = await sql`
      SELECT 1 FROM ${sql.table(MCP_OAUTH_TABLES.accessToken)}
        WHERE "token" = ${hashOAuthToken(accessToken)}
    `.execute(this.db);
    return rows.length > 0;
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
   * approvals for the same role can't drop each other's additions. For
   * `bot-extras`, each connection also records that it was given
   * (`BOT_GRANTED_AT`).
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
      const connections = Object.keys(permissions).filter((r) => r !== "self");
      if (role === BOT_EXTRAS_ROLE && connections.length > 0) {
        const mark = JSON.stringify({
          [BOT_GRANTED_AT]: new Date().toISOString(),
        });
        await sql`
          UPDATE connections SET metadata = (
            CASE WHEN jsonb_typeof(metadata::jsonb) = 'object'
              THEN metadata::jsonb ELSE '{}'::jsonb END || ${mark}::jsonb
          )::text
          WHERE organization_id = ${organizationId}
            AND connection_type <> 'VIRTUAL'
            AND id IN (${sql.join(connections)})
        `.execute(trx);
      }
      return true;
    });
  }
}
