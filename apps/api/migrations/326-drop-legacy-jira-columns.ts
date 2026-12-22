/**
 * Drops what the old Jira integration and the trigger compat layers left in
 * the schema, now that the release that stopped reading and writing them
 * (migration 325's) is the previous one:
 *
 * - `org_jira_integrations.webhook_secret` (the old per-org webhook URL's
 *   path secret), `webhook_signed_at`, `enabled`, `board_id` and
 *   `board_name`. The boards a Jira integration reads are its channel
 *   connection's board conversations; its webhook is the native channel
 *   route, signed with `webhook_signing_secret`.
 * - `channel_message` and `jira_transition` from `chk_trigger_type`, after
 *   deleting any such row again (none is written since 325's release).
 *
 * The allowed types are read back from the constraint, as in migration 323.
 */
import { type Kysely, sql } from "kysely";

const RETIRED = ["channel_message", "jira_transition"];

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
    DELETE FROM automation_triggers
     WHERE type IN (${sql.join(RETIRED.map((type) => sql.lit(type)))})
  `.execute(db);
  const types = await triggerTypes(db);
  if (RETIRED.some((type) => types.has(type))) {
    for (const type of RETIRED) types.delete(type);
    await setTriggerTypes(db, types);
  }
  await sql`
    ALTER TABLE org_jira_integrations
      DROP COLUMN IF EXISTS webhook_secret,
      DROP COLUMN IF EXISTS webhook_signed_at,
      DROP COLUMN IF EXISTS enabled,
      DROP COLUMN IF EXISTS board_id,
      DROP COLUMN IF EXISTS board_name
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE org_jira_integrations
      ADD COLUMN IF NOT EXISTS webhook_secret text NOT NULL UNIQUE
        DEFAULT gen_random_uuid(),
      ADD COLUMN IF NOT EXISTS webhook_signed_at timestamptz,
      ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS board_id text,
      ADD COLUMN IF NOT EXISTS board_name text
  `.execute(db);
  const types = await triggerTypes(db);
  for (const type of RETIRED) types.add(type);
  await setTriggerTypes(db, types);
}
