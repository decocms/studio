/**
 * An automation can call one connection tool itself when it fires, instead of
 * running an agent: `tool_call` holds `{connection_id, tool, arguments}` as
 * JSON. Nullable, so the previous release's inserts and reads are unaffected.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS tool_call text
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE automations DROP COLUMN IF EXISTS tool_call
  `.execute(db);
}
