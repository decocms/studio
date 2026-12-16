/**
 * Channel messages offered once.
 *
 * `channels.messages.offered_at`: when the message was offered to the
 * `channel_message` triggers. A batch offers a message only while this is
 * null, so a re-run or a resend still offers one stored but never offered,
 * and never one already offered. Rows stored before this release count as
 * offered (the default, evaluated once, without rewriting the table); the
 * default is then dropped, so new rows start unoffered.
 *
 * A nullable column only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channels.messages
      ADD COLUMN IF NOT EXISTS offered_at timestamptz DEFAULT now()
  `.execute(db);
  await sql`
    ALTER TABLE channels.messages ALTER COLUMN offered_at DROP DEFAULT
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE channels.messages DROP COLUMN IF EXISTS offered_at`.execute(
    db,
  );
}
