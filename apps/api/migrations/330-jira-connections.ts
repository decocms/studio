import { type Kysely, sql } from "kysely";

/**
 * - `channels.jira_connections`: a Jira connection's site and account.
 * - `channels.connections.webhook_verified_at`: when a native source first
 *   proved it calls Studio's webhook.
 *
 * Copies each `org_jira_integrations` row that has a connection. The secrets
 * go to `credentials` as they are: the vault binds nothing of a row to them.
 * The old table stays, for a rollback.
 *
 * A new table and a nullable column: the previous release still runs.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channels.connections
      ADD COLUMN IF NOT EXISTS webhook_verified_at timestamptz
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS channels.jira_connections (
      connection_id text PRIMARY KEY
        REFERENCES channels.connections(id) ON DELETE CASCADE,
      site_url text NOT NULL,
      email text NOT NULL
    )
  `.execute(db);
  await sql`
    INSERT INTO channels.jira_connections (connection_id, site_url, email)
    SELECT connection_id, site_url, email FROM org_jira_integrations
     WHERE connection_id IS NOT NULL
    ON CONFLICT DO NOTHING
  `.execute(db);
  await sql`
    WITH secrets AS (
      SELECT 'cred_' || md5(j.connection_id || ':' || s.purpose) AS id,
             j.organization_id, j.connection_id, j.created_by, s.*
        FROM org_jira_integrations j
        CROSS JOIN LATERAL (VALUES
          ('api', 'token', j.api_token),
          ('webhook', 'webhook', j.webhook_signing_secret)
        ) s (purpose, type, secret)
       WHERE j.connection_id IS NOT NULL AND s.secret IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM channels.credential_links l
            WHERE l.connection_id = j.connection_id AND l.purpose = s.purpose)
    ), saved AS (
      INSERT INTO credentials (id, organization_id, type, secret, created_by)
      SELECT id, organization_id, type, secret, created_by FROM secrets
    )
    INSERT INTO channels.credential_links (connection_id, purpose, credential_id)
    SELECT connection_id, purpose, id FROM secrets
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS channels.jira_connections`.execute(db);
  await sql`
    ALTER TABLE channels.connections DROP COLUMN IF EXISTS webhook_verified_at
  `.execute(db);
}
