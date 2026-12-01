import { type Kysely, sql } from "kysely";

/**
 * Permission requests: a member (a bot is a member too) asks for a permission
 * it lacks and sends someone a link to decide.
 *
 * - `temporary_grant`: on approval, Studio mints an API key owned by the
 *   requester with exactly `permissions`, expiring after `duration_seconds`.
 *   Its value is kept encrypted in `granted_key_enc` until the requester
 *   claims it once with its own credential, never through the link.
 * - `role_grant`: on approval, `permissions` are added to `target_role`, the
 *   requester's custom role at the time of the request.
 *
 * `expires_at` bounds the request itself: past it, it can't be decided.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("permission_requests")
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("requester_user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("kind", "text", (col) =>
      col.notNull().check(sql`kind IN ('temporary_grant', 'role_grant')`),
    )
    .addColumn("permissions", "jsonb", (col) => col.notNull())
    .addColumn("reason", "text", (col) => col.notNull())
    .addColumn("duration_seconds", "integer")
    .addColumn("target_role", "text")
    .addColumn("status", "text", (col) =>
      col
        .notNull()
        .defaultTo("pending")
        .check(sql`status IN ('pending', 'approved', 'denied')`),
    )
    .addColumn("expires_at", "timestamptz", (col) => col.notNull())
    .addColumn("decided_by", "text", (col) =>
      col.references("user.id").onDelete("set null"),
    )
    .addColumn("decided_at", "timestamptz")
    .addColumn("granted_key_id", "text")
    .addColumn("granted_key_enc", "text")
    .addColumn("granted_key_expires_at", "timestamptz")
    .addColumn("granted_key_claimed_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await sql`
    CREATE INDEX permission_requests_org_status
      ON permission_requests (organization_id, status, created_at DESC)
  `.execute(db);
  await sql`
    CREATE INDEX permission_requests_requester
      ON permission_requests (requester_user_id, created_at DESC)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("permission_requests").ifExists().execute();
}
