/**
 * `channel_connect_waits`: a connect link an automation sent from a channel
 * conversation's segment, and what it waits for: one MCP connection
 * (`connection_id`), or the organization's next WordPress or repository,
 * which has no id until it is connected. Once that is authorized the
 * segment's thread is told and `resumed_at` is set; the row stays until
 * `expires_at`, so a repeated authorization is known as answered. One row
 * per segment and target: a newer link renews it.
 *
 * New table only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS channel_connect_waits (
      id text PRIMARY KEY,
      organization_id text NOT NULL
        REFERENCES organization(id) ON DELETE CASCADE,
      segment_id text NOT NULL
        REFERENCES channel_segments(id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind IN ('connection', 'wordpress', 'repository')),
      connection_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      resumed_at timestamptz,
      CHECK ((kind = 'connection') = (connection_id IS NOT NULL))
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_connect_waits_target
      ON channel_connect_waits (segment_id, kind, (coalesce(connection_id, '')))
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_connect_waits_organization
      ON channel_connect_waits (organization_id)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS channel_connect_waits`.execute(db);
}
