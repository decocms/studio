/**
 * When a channel message was read at its source.
 *
 * `channels.messages.observed_at`: the latest reading time its source sent.
 * A copy read before it changes nothing (`ChannelsStorage.ingest`). Null
 * when the source sent none.
 *
 * A nullable column only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channels.messages
      ADD COLUMN IF NOT EXISTS observed_at timestamptz
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE channels.messages DROP COLUMN IF EXISTS observed_at`.execute(
    db,
  );
}
