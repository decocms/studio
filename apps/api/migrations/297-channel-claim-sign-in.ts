import { type Kysely, sql } from "kysely";

/**
 * A connect link's claim signs in the provisional user of its account
 * (`auth/channel-claim-sign-in.ts`), so its id is a bearer credential: only
 * its SHA-256 is stored, here and on the takeover codes bound to it. Links
 * already sent keep working. Only plain tokens (`chc_…`) are hashed, so a
 * second run, or rows a pod from before this wrote meanwhile (still looked
 * up by token: `claimIdsOf`), are safe.
 *
 * `channel_account_provisional_users.verified_at`: when the account first
 * proved it holds its number, by following a link sent to it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update channel_account_claims
    set id = encode(sha256(convert_to(id, 'UTF8')), 'hex')
    where id like 'chc\_%'
  `.execute(db);
  await sql`
    update channel_account_takeover_codes
    set claim_id = encode(sha256(convert_to(claim_id, 'UTF8')), 'hex')
    where claim_id like 'chc\_%'
  `.execute(db);
  await sql`
    alter table channel_account_provisional_users
    add column if not exists verified_at timestamptz
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Code from before this refuses every provisional user's session, but only
  // when one is made: drop the ones a connect link made.
  await sql`
    delete from session
    where "userId" in (select user_id from channel_account_provisional_users)
  `.execute(db);
  await db.schema
    .alterTable("channel_account_provisional_users")
    .dropColumn("verified_at")
    .execute();
}
