/**
 * `permission_requests.channel_segment_id`: the channel conversation where
 * the run that made the request sent its link. Its thread is told once
 * someone decides the request on its page. Null for any other request.
 *
 * A nullable column: the previous release still runs. The index is for the
 * foreign key, when segments are deleted.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE permission_requests
      ADD COLUMN IF NOT EXISTS channel_segment_id text
        REFERENCES channel_segments(id) ON DELETE SET NULL
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_permission_requests_channel_segment
      ON permission_requests (channel_segment_id)
      WHERE channel_segment_id IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE permission_requests DROP COLUMN IF EXISTS channel_segment_id
  `.execute(db);
}
