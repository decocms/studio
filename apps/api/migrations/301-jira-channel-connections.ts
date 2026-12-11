/**
 * Jira becomes a native channel source: one `channels.connections` row per
 * Jira site an org connected (`source 'jira'`, `kind 'api_token'`), linked
 * from the start since the credential is the org's own, and one conversation
 * per board (`board:<board_id>`). The credential stays in
 * `org_jira_integrations`, which now points at its connection.
 *
 * `external_id` is the site's host, lowercased, without scheme, path or
 * trailing slash. The connection's token hash hashes no token Studio ever
 * issued, so nothing can be ingested into it. `created_by` is kept only
 * while that user exists (the integration's column has no foreign key).
 * `channels_enabled` is left as it is. Running it again adds nothing.
 *
 * `UNIQUE (organization_id)` stays: the previous release still upserts on
 * it. It goes in a later migration, once no running release relies on it.
 */

import { type Kysely, sql } from "kysely";

const host = (column: string) =>
  sql`lower(regexp_replace(regexp_replace(btrim(${sql.ref(column)}), '^[a-z][a-z0-9+.-]*://', '', 'i'), '/.*$', ''))`;

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE org_jira_integrations
      ADD COLUMN IF NOT EXISTS connection_id text
        REFERENCES channels.connections(id) ON DELETE SET NULL
  `.execute(db);
  // One credential per connection.
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS org_jira_integrations_connection_id
      ON org_jira_integrations (connection_id)
  `.execute(db);

  await sql`
    INSERT INTO channels.connections
      (id, organization_id, source, external_id, name, kind, token_hash,
       created_by, source_linked_at, source_linked_by)
    SELECT DISTINCT ON (j.organization_id, ${host("j.site_url")})
      'chan_' || replace(gen_random_uuid()::text, '-', ''),
      j.organization_id, 'jira', ${host("j.site_url")}, ${host("j.site_url")},
      'api_token',
      encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 'hex'),
      (SELECT u.id FROM "user" u WHERE u.id = j.created_by),
      now(), j.created_by
    FROM org_jira_integrations j
    WHERE j.connection_id IS NULL AND ${host("j.site_url")} <> ''
    ORDER BY j.organization_id, ${host("j.site_url")}, j.created_at
    ON CONFLICT (organization_id, source, external_id) DO NOTHING
  `.execute(db);

  await sql`
    UPDATE org_jira_integrations j
    SET connection_id = c.id
    FROM channels.connections c
    WHERE j.connection_id IS NULL
      AND c.organization_id = j.organization_id
      AND c.source = 'jira'
      AND c.external_id = ${host("j.site_url")}
  `.execute(db);

  // The board's type (its kind) is read later, by ingestion.
  await sql`
    INSERT INTO channels.conversations
      (connection_id, organization_id, external_id, title)
    SELECT j.connection_id, j.organization_id, 'board:' || j.board_id, j.board_name
    FROM org_jira_integrations j
    WHERE j.connection_id IS NOT NULL AND j.board_id IS NOT NULL
    ON CONFLICT (connection_id, external_id) DO NOTHING
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM channels.connections WHERE source = 'jira'`.execute(db);
  await sql`DROP INDEX IF EXISTS org_jira_integrations_connection_id`.execute(
    db,
  );
  await sql`
    ALTER TABLE org_jira_integrations DROP COLUMN IF EXISTS connection_id
  `.execute(db);
}
