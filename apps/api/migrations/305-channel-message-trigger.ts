/**
 * `channel_message`: a starter that runs an automation on channel messages,
 * one Studio thread per segment of a conversation (`automations/
 * channel-message.ts`). Its config lives in `automation_triggers.params`.
 *
 * - `channel_segments`: an automation's segment of a conversation, keyed
 *   `chseg:<connection>:<conversation>:<anchor message>`, with the thread its
 *   turns go to and the last message delivered there. Deleting the
 *   automation deletes its segments; deleting the thread leaves the segment,
 *   which opens a new thread on its next turn.
 * - `channel_segment_messages`: which segment each matched message joined,
 *   for the reply chain and for what the next turn delivers. No foreign key
 *   to `channels.messages`: ingestion moves conversations between
 *   connections.
 *
 * The allowed trigger types are read back from the constraint, as in
 * migration 290. New tables, indexes and a wider CHECK: the previous release
 * still runs.
 */

import { type Kysely, sql } from "kysely";

const TYPE = "channel_message";

async function triggerTypes(db: Kysely<unknown>): Promise<Set<string>> {
  const { rows } = await sql<{ def: string }>`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conname = 'chk_trigger_type'
       AND conrelid = 'automation_triggers'::regclass
  `.execute(db);
  return new Set(
    [...(rows[0]?.def ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!),
  );
}

async function setTriggerTypes(
  db: Kysely<unknown>,
  types: Set<string>,
): Promise<void> {
  const list = sql.join([...types].map((type) => sql.lit(type)));
  await sql`
    ALTER TABLE automation_triggers DROP CONSTRAINT chk_trigger_type,
      ADD CONSTRAINT chk_trigger_type CHECK (type IN (${list}))
  `.execute(db);
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS channel_segments (
      id text PRIMARY KEY,
      organization_id text NOT NULL,
      automation_id text NOT NULL
        REFERENCES automations(id) ON DELETE CASCADE,
      trigger_id text REFERENCES automation_triggers(id) ON DELETE SET NULL,
      segment_key text NOT NULL,
      connection_id text NOT NULL,
      conversation_id text NOT NULL,
      anchor_message_id text NOT NULL,
      scope_author_id text,
      native_thread boolean NOT NULL DEFAULT false,
      thread_id text REFERENCES threads(id) ON DELETE SET NULL,
      opened_at timestamptz NOT NULL DEFAULT now(),
      last_message_at timestamptz NOT NULL,
      delivered_through_ts timestamptz,
      delivered_through_id text,
      closed_at timestamptz,
      closed_why text,
      UNIQUE (automation_id, segment_key)
    )
  `.execute(db);
  // Segmentation reads a conversation's newest segments of one automation.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segments_conversation
      ON channel_segments
        (automation_id, connection_id, conversation_id, last_message_at DESC)
  `.execute(db);
  // The foreign keys' SET NULL find their rows by these.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segments_trigger
      ON channel_segments (trigger_id) WHERE trigger_id IS NOT NULL
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segments_thread
      ON channel_segments (thread_id) WHERE thread_id IS NOT NULL
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS channel_segment_messages (
      segment_id text NOT NULL
        REFERENCES channel_segments(id) ON DELETE CASCADE,
      connection_id text NOT NULL,
      conversation_id text NOT NULL,
      message_id text NOT NULL,
      ts timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (connection_id, conversation_id, message_id, segment_id)
    )
  `.execute(db);
  // The pump reads a segment's messages in order.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channel_segment_messages_segment
      ON channel_segment_messages (segment_id, ts, message_id)
  `.execute(db);

  const types = await triggerTypes(db);
  if (types.has(TYPE)) return;
  types.add(TYPE);
  await setTriggerTypes(db, types);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM automation_triggers WHERE type = ${TYPE}`.execute(db);
  const types = await triggerTypes(db);
  types.delete(TYPE);
  await setTriggerTypes(db, types);
  await sql`DROP TABLE IF EXISTS channel_segment_messages`.execute(db);
  await sql`DROP TABLE IF EXISTS channel_segments`.execute(db);
}
