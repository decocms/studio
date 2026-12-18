/**
 * `channel_follow_ups`: a message an agent said it would send to a channel
 * conversation later (`CHANNELS_FOLLOW_UP_SCHEDULE`). A one-off one runs its
 * automation once, at `fire_at`, in a new thread whose first turn carries the
 * conversation's latest messages. A recurring one (`cron`) runs on its
 * automation's cron trigger instead: its row only counts toward the
 * conversation's caps. Deleting the automation drops it.
 *
 * New table only: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS channel_follow_ups (
      id text PRIMARY KEY,
      organization_id text NOT NULL,
      automation_id text NOT NULL
        REFERENCES automations(id) ON DELETE CASCADE,
      connection_id text NOT NULL,
      conversation_id text NOT NULL,
      fire_at timestamptz NOT NULL,
      cron text,
      fired_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_follow_ups_due
      ON channel_follow_ups (fire_at) WHERE fired_at IS NULL AND cron IS NULL
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_follow_ups_conversation
      ON channel_follow_ups (organization_id, connection_id, conversation_id)
      WHERE fired_at IS NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS channel_follow_ups`.execute(db);
}
