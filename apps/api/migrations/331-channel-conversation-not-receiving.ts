/**
 * When a channel conversation stopped reaching the connected account.
 *
 * `channels.conversations.not_receiving_since`: set when the source says the
 * account left it or is disconnected (`receiving` in `ChannelEventSchema`).
 * Null while the account receives it.
 *
 * A nullable column only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channels.conversations
      ADD COLUMN IF NOT EXISTS not_receiving_since timestamptz
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE channels.conversations DROP COLUMN IF EXISTS not_receiving_since`.execute(
    db,
  );
}
