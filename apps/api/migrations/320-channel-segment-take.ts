/**
 * Segment turns that can be taken again.
 *
 * `channel_segments.taken_at`, `taken_after_ts`, `taken_after_id`: a turn
 * that took its messages (`delivered_through` moved) and hasn't finished.
 * The next turn takes the same range again, so one stopped after its take
 * loses nothing.
 *
 * Nullable columns with no default, so no row is rewritten and the previous
 * release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channel_segments
      ADD COLUMN IF NOT EXISTS taken_at timestamptz,
      ADD COLUMN IF NOT EXISTS taken_after_ts timestamptz,
      ADD COLUMN IF NOT EXISTS taken_after_id text
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE channel_segments
      DROP COLUMN IF EXISTS taken_after_id,
      DROP COLUMN IF EXISTS taken_after_ts,
      DROP COLUMN IF EXISTS taken_at
  `.execute(db);
}
