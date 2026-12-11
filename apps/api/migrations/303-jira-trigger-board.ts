/**
 * A `jira_transition` trigger watches one board: the Jira channel connection
 * of its site (`channel_connection_id`) and the board's conversation on it
 * (`channel_conversation_id`, `board:<board_id>`). `connection_id` stays the
 * MCP connection of `event` triggers.
 *
 * Backfill: each trigger takes its org's integration's connection and, when
 * the integration has a board, that board. Orgs with no integration or no
 * board stay null, and a null trigger keeps reading the org's integration.
 *
 * No foreign key on the conversation: ingestion moves conversations between
 * connections, which a reference to `(connection_id, external_id)` would
 * block. Running it again changes nothing.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE automation_triggers
      ADD COLUMN IF NOT EXISTS channel_connection_id text
        REFERENCES channels.connections(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS channel_conversation_id text
  `.execute(db);
  // The trigger path lists one connection's triggers; the FK's SET NULL
  // looks them up by connection too.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_automation_triggers_channel
      ON automation_triggers (channel_connection_id, channel_conversation_id)
      WHERE channel_connection_id IS NOT NULL
  `.execute(db);

  await sql`
    UPDATE automation_triggers t
    SET channel_connection_id = j.connection_id,
        channel_conversation_id = 'board:' || j.board_id
    FROM automations a, org_jira_integrations j
    WHERE t.type = 'jira_transition'
      AND t.channel_connection_id IS NULL
      AND a.id = t.automation_id
      AND j.organization_id = a.organization_id
      AND j.connection_id IS NOT NULL
      AND j.board_id IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_automation_triggers_channel`.execute(db);
  await sql`
    ALTER TABLE automation_triggers
      DROP COLUMN IF EXISTS channel_conversation_id,
      DROP COLUMN IF EXISTS channel_connection_id
  `.execute(db);
}
