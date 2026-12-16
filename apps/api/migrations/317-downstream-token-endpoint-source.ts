import type { Kysely } from "kysely";

/**
 * Where a downstream grant's token endpoint came from: `proxy_pinned`,
 * `server_discovered` or `client_supplied`. Only server code sets it. Rows
 * saved before this column stay NULL and are treated as client-supplied, so
 * a client secret only goes to their endpoint after a fresh discovery
 * confirms it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("downstream_tokens")
    .addColumn("tokenEndpointSource", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("downstream_tokens")
    .dropColumn("tokenEndpointSource")
    .execute();
}
