import { type Kysely, sql } from "kysely";

/**
 * Migration 339 — the built-in mentions automation is named after Dex, as the
 * org's main agent is now called everywhere people see it. Seeding names new
 * rows "Dex mentions"; this renames the rows seeded before, unless someone
 * already renamed theirs.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE automations SET name = 'Dex mentions'
     WHERE system_key = 'agent_mentions' AND name = 'Super Agent mentions'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE automations SET name = 'Super Agent mentions'
     WHERE system_key = 'agent_mentions' AND name = 'Dex mentions'
  `.execute(db);
}
