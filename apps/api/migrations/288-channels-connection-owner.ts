import type { Kysely } from "kysely";

/**
 * Channels: what the hub says of a linked connection's account, copied by the
 * hub forwarder on every tick (`hub-forwarder.ts`).
 *
 * - `source_kind`: the account's kind at its worker (`indexer`, `bot`,
 *   `cloud`…). Only `bot` and `cloud` are shared accounts; any other is one
 *   person's own login (a Google or Microsoft account, a paired phone).
 * - `source_owner_email`: who connected the account at its worker. On a
 *   person's own account, only the Studio user with that verified email
 *   chooses what it ingests (`action-binding.ts`, `personal`).
 *
 * No backfill: `created_by` is whoever typed the connection into Studio, often
 * an admin setting up someone else's account, so it says nothing of the
 * account's owner. The forwarder fills both within a minute of deploy; until
 * then the owner-only actions are refused. Additive only: the previous
 * release never reads them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .addColumn("source_kind", "text")
    .addColumn("source_owner_email", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .dropColumn("source_kind")
    .dropColumn("source_owner_email")
    .execute();
}
