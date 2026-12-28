import { type Kysely, sql } from "kysely";

/**
 * Auto-join is gone: an email domain no longer makes anyone a member. Rows
 * left on `auto` move to `request`, so people on the domain still find the
 * org and an admin approves them.
 *
 * `join_mode` is plain text with no check constraint, so only the data
 * changes. The previous release reads `request` fine. If one of its pods
 * writes `auto` again during the rollout, the storage layer reads it as
 * `request`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE organization_domains
       SET join_mode = 'request', updated_at = now()
     WHERE join_mode NOT IN ('off', 'request')
  `.execute(db);
}

/** Which rows were on `auto` is not recorded, so there is nothing to restore. */
export async function down(_db: Kysely<unknown>): Promise<void> {}
