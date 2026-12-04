import type { Kysely } from "kysely";

/**
 * Channels: a connection added with another organization's share key. It
 * holds no rows of its own: reads go through the key to the connection it
 * names in the organization that issued it.
 *
 * - `virtual_key`: the share key, encrypted by the credential vault.
 * - `virtual_origin_id`: the issuing organization's connection. No foreign
 *   key: when that connection goes away this one reads empty.
 *
 * Both null on every other connection. Additive only: the previous release
 * never reads them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .addColumn("virtual_key", "text")
    .addColumn("virtual_origin_id", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .dropColumn("virtual_key")
    .dropColumn("virtual_origin_id")
    .execute();
}
