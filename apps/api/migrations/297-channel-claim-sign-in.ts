import { type Kysely, sql } from "kysely";

/**
 * A connect link's claim signs in the provisional user of its account
 * (`auth/channel-claim-sign-in.ts`), so its id is a bearer credential: only
 * its SHA-256 is stored, here and on the takeover codes bound to it. Links
 * already sent keep working.
 *
 * `channel_account_provisional_users.verified_at`: when the account last
 * proved it holds its number, by following a link sent to it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update channel_account_claims
    set id = encode(sha256(convert_to(id, 'UTF8')), 'hex')
  `.execute(db);
  await sql`
    update channel_account_takeover_codes
    set claim_id = encode(sha256(convert_to(claim_id, 'UTF8')), 'hex')
  `.execute(db);
  await db.schema
    .alterTable("channel_account_provisional_users")
    .addColumn("verified_at", "timestamptz")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("channel_account_provisional_users")
    .dropColumn("verified_at")
    .execute();
}
