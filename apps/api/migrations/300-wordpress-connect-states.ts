import { type Kysely, sql } from "kysely";

/**
 * Single-use proof that a WordPress authorize-application redirect was
 * started by this org+user for this site. WordPress echoes the id back in the
 * success URL's query; the row is consumed by the callback and pruned by
 * expiry. `site_url` is the WordPress address WordPress echoes back
 * (`siteurl`); `home_url` is the site address its REST API answers on.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS wordpress_connect_states (
      id text PRIMARY KEY,
      organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      site_url text NOT NULL,
      home_url text NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_wordpress_connect_states_org_expires
      ON wordpress_connect_states (organization_id, expires_at)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS wordpress_connect_states`.execute(db);
}
