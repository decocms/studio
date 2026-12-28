/**
 * A founder DM hand-over Dex's DM automation took, by the message's claim
 * key, apart from the trigger: `automation_trigger_fires` goes with the
 * trigger (ON DELETE CASCADE), and a retry after its trigger or automation
 * was deleted must still say taken. `pump` is the pump started for it, so a
 * retry can start it again (or, with the segment gone, tell the founder).
 *
 * The previous release doesn't read the table.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS channel_handovers (
      event_key text PRIMARY KEY,
      organization_id text NOT NULL
        REFERENCES organization(id) ON DELETE CASCADE,
      trigger_id text NOT NULL,
      pump jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  // Pruned by age on read; deleted with the organization.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_handovers_created_at
      ON channel_handovers (created_at)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_handovers_organization
      ON channel_handovers (organization_id)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS channel_handovers`.execute(db);
}
