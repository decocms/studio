/**
 * Hourly caps for `channel_message` automations (`storage/channel-segments.ts`).
 *
 * - `channel_segment_turns`: one row per turn a segment's pump delivered (its
 *   turn message id), counted per segment, automation and organization over
 *   the last hour before the next turn goes out. Rows older than a day are
 *   pruned when a turn is claimed.
 * - `idx_channel_segments_org_opened`: new segments per organization in the
 *   last hour.
 * - `idx_channel_segment_messages_arrival`: the pump now reads a segment's
 *   messages in arrival order (`created_at`), not by the source's timestamp.
 *
 * New table and indexes only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS channel_segment_turns (
      id text PRIMARY KEY,
      segment_id text NOT NULL
        REFERENCES channel_segments(id) ON DELETE CASCADE,
      automation_id text NOT NULL,
      organization_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segment_turns_org
      ON channel_segment_turns (organization_id, created_at)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segment_turns_automation
      ON channel_segment_turns (automation_id, created_at)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segment_turns_segment
      ON channel_segment_turns (segment_id, created_at)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segments_org_opened
      ON channel_segments (organization_id, opened_at)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segment_messages_arrival
      ON channel_segment_messages (segment_id, created_at, message_id)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_channel_segment_messages_arrival`.execute(
    db,
  );
  await sql`DROP INDEX IF EXISTS idx_channel_segments_org_opened`.execute(db);
  await sql`DROP TABLE IF EXISTS channel_segment_turns`.execute(db);
}
