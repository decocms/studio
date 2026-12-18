import { type Kysely, sql } from "kysely";

/**
 * `channel_event`: a starter on an event of one channel connection
 * (`connection_id`, `event_type`, `params`), which its provider declares. A
 * `channel_message` trigger keeps its rows: it reads as a `channel_event` on
 * `message` when matched, so nothing is rewritten here.
 *
 * The allowed types are read back from the constraint, as in migration 290.
 * A wider CHECK: the previous release still runs.
 */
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
}
