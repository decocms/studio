import type { Kysely } from "kysely";

/**
 * Channels: a conversation follows the connection that answers for it. When
 * the same conversation of a source starts arriving under another connection
 * of the organization, ingestion moves the stored one instead of keeping a
 * second copy (see `ChannelsStorage.ingest`).
 *
 * - `moved_at`: when it last changed connection, or when a move was last
 *   put off. While recent, the conversation stays where it is.
 * - `moved_from`: the connection it left. No foreign key: that connection
 *   may be deleted since.
 *
 * Both null on a conversation that never moved. Additive only: the previous
 * release never reads them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("conversations")
    .addColumn("moved_at", "timestamptz")
    .addColumn("moved_from", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("conversations")
    .dropColumn("moved_at")
    .dropColumn("moved_from")
    .execute();
}
