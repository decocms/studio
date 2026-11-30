import { type Kysely, sql } from "kysely";

/**
 * `github_pull_request`: a starter fed by the GitHub App webhook Studio
 * receives itself, for a pull request event on one of the org's repositories.
 *
 * It reuses the event trigger's columns: `event_type` holds the event
 * (`github.pull_request.opened`, ...) and `params` the repository as
 * `{"repo":"owner/name"}`, the same shape the `event` triggers of the legacy
 * GitHub MCP connection use. No `connection_id`.
 *
 * The allowed types are read back from the constraint, as in migration 247.
 */
const TYPE = "github_pull_request";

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
  if (!types.has(TYPE)) {
    types.add(TYPE);
    await setTriggerTypes(db, types);
  }
  await sql`
    ALTER TABLE automation_triggers
      DROP CONSTRAINT IF EXISTS chk_github_pull_request_trigger,
      ADD CONSTRAINT chk_github_pull_request_trigger CHECK (
        type != 'github_pull_request'
        OR (event_type IS NOT NULL AND params IS NOT NULL)
      )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM automation_triggers WHERE type = ${TYPE}`.execute(db);
  await sql`
    ALTER TABLE automation_triggers
      DROP CONSTRAINT IF EXISTS chk_github_pull_request_trigger
  `.execute(db);
  const types = await triggerTypes(db);
  types.delete(TYPE);
  await setTriggerTypes(db, types);
}
