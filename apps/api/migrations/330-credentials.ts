import { type Kysely, sql } from "kysely";

/**
 * One shared table for credentials (`src/storage/credentials.ts`).
 *
 * - `credentials`: one row per secret. `secret` is an API token, an OAuth
 *   access token or a webhook signing secret, as `type` says. It is encrypted
 *   by the credential vault, like `refresh_token` and `client_secret`.
 * - `channels.credential_links`: which credential a channel connection uses
 *   for what (`purpose`). Several connections may share one.
 *
 * New tables only: the previous release still runs.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS credentials (
      id text PRIMARY KEY,
      organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
      type text NOT NULL CHECK (type IN ('token', 'oauth', 'webhook')),
      secret text NOT NULL,
      refresh_token text,
      client_id text,
      client_secret text,
      token_endpoint text,
      scope text,
      expires_at timestamptz,
      created_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS credentials_organization
      ON credentials (organization_id)
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS channels.credential_links (
      connection_id text NOT NULL
        REFERENCES channels.connections(id) ON DELETE CASCADE,
      purpose text NOT NULL,
      credential_id text NOT NULL
        REFERENCES public.credentials(id) ON DELETE CASCADE,
      PRIMARY KEY (connection_id, purpose)
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS credential_links_credential
      ON channels.credential_links (credential_id)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS channels.credential_links`.execute(db);
  await sql`DROP TABLE IF EXISTS credentials`.execute(db);
}
