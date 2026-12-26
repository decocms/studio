import { type Kysely, sql } from "kysely";

/**
 * A preview URL an agent records on the card, for repositories whose change
 * requests have no CI or deployment that names one (a storefront platform that
 * builds each branch as a theme, for instance).
 *
 * `repositories.preview_host` is the one host such a URL may point at, set per
 * repository by the org. The card's URL is accepted only on that host: the
 * server probes it, so an unchecked value would let any member make Studio
 * fetch an arbitrary address.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE repositories ADD COLUMN IF NOT EXISTS preview_host text
  `.execute(db);
  await sql`
    ALTER TABLE task_board_items ADD COLUMN IF NOT EXISTS preview_url text
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE task_board_items DROP COLUMN IF EXISTS preview_url
  `.execute(db);
  await sql`
    ALTER TABLE repositories DROP COLUMN IF EXISTS preview_host
  `.execute(db);
}
