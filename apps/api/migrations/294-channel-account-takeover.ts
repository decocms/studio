import { type Kysely, sql } from "kysely";

/**
 * Handing an org Studio provisioned for a channel account to the person who
 * holds that account.
 *
 * `channel_account_provisional_users`: the users `provisionChannelAccount`
 * made, written by it. An email in the channels domain with no `account` row
 * is not enough to tell a placeholder from a person.
 *
 * `channel_account_takeover_codes`: the code Studio sends to the account's
 * direct chat before a claim hands the org over. Only a hash is stored, bound
 * to the claim, the signed-in user and the org.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("channel_account_provisional_users")
    .addColumn("user_id", "text", (col) =>
      col.primaryKey().references("user.id").onDelete("cascade"),
    )
    .addColumn("channel", "text", (col) => col.notNull())
    .addColumn("account_id", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex("channel_account_provisional_users_account")
    .on("channel_account_provisional_users")
    .columns(["channel", "account_id"])
    .unique()
    .execute();

  // Users provisioned before this table: the mapping still points at a user
  // with the account's address and no login.
  const { rows } = await sql<{ present: boolean }>`
    select to_regclass('public.account') is not null as present
  `.execute(db);
  if (rows[0]?.present) {
    await sql`
      insert into channel_account_provisional_users (user_id, channel, account_id)
      select ca.user_id, ca.channel, ca.account_id
      from channel_accounts ca
      join "user" u on u.id = ca.user_id
      where u.email = ca.channel || '.' || ca.account_id || '@channels.deco.bot'
        and not exists (select 1 from account a where a."userId" = u.id)
      on conflict do nothing
    `.execute(db);
  }

  await db.schema
    .createTable("channel_account_takeover_codes")
    .addColumn("id", "text", (col) => col.primaryKey())
    // No foreign key: a claim's row is replaced, id and all, when the
    // channels service opens a new link for the account.
    .addColumn("claim_id", "text", (col) => col.notNull())
    .addColumn("channel", "text", (col) => col.notNull())
    .addColumn("account_id", "text", (col) => col.notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("code_hash", "text", (col) => col.notNull())
    .addColumn("attempts", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("sends", "integer", (col) => col.notNull().defaultTo(1))
    .addColumn("sent_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("expires_at", "timestamptz", (col) => col.notNull())
    .addColumn("consumed_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex("channel_account_takeover_codes_claim_user")
    .on("channel_account_takeover_codes")
    .columns(["claim_id", "user_id"])
    .unique()
    .execute();

  await db.schema
    .createIndex("channel_account_takeover_codes_user")
    .on("channel_account_takeover_codes")
    .column("user_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .dropTable("channel_account_takeover_codes")
    .ifExists()
    .execute();
  await db.schema
    .dropTable("channel_account_provisional_users")
    .ifExists()
    .execute();
}
