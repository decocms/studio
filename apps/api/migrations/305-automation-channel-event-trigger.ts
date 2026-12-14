/**
 * `channel_event`: a starter that fires on a channel conversation's new
 * messages. The trigger names the channel connection it watches
 * (`channel_connection_id`) and, optionally, one of its conversations
 * (`channel_conversation_id`; null watches all of them). `connection_id`
 * stays the MCP connection of `event` triggers.
 *
 * Deleting the channel connection leaves the trigger with a null connection,
 * which matches nothing. No foreign key on the conversation: ingestion moves
 * conversations between connections, which a reference to
 * `(connection_id, external_id)` would block.
 *
 * The allowed types are read back from the constraint, as in migration 290.
 * Two nullable columns and a wider CHECK: the previous release still runs.
 */

import { type Kysely, sql } from "kysely";

const TYPE = "channel_event";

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
    ALTER TABLE automation_triggers
      ADD COLUMN IF NOT EXISTS channel_connection_id text
        REFERENCES channels.connections(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS channel_conversation_id text
  `.execute(db);
  // Ingestion looks up a batch's connections' triggers; the FK's SET NULL
  // finds them by connection too.
  await sql`
    CREATE INDEX IF NOT EXISTS idx_automation_triggers_channel
      ON automation_triggers (channel_connection_id, channel_conversation_id)
      WHERE channel_connection_id IS NOT NULL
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
  await sql`DROP INDEX IF EXISTS idx_automation_triggers_channel`.execute(db);
  await sql`
    ALTER TABLE automation_triggers
      DROP COLUMN IF EXISTS channel_conversation_id,
      DROP COLUMN IF EXISTS channel_connection_id
  `.execute(db);
}
