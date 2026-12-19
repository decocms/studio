import { type Kysely, sql } from "kysely";

/**
 * `channel_account_own_orgs`: the org Studio made for a channel account that
 * a real user already held (`provisionChannelAccount` with `ownOrg`), for
 * its direct chat with the deployment's number. `channel_accounts` keeps
 * saying where the user connected the account; nothing else tells this org
 * from the others the user owns. Only for `user_id`: the account connected by
 * someone else since gets an org of theirs.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("channel_account_own_orgs")
    .addColumn("channel", "text", (col) => col.notNull())
    .addColumn("account_id", "text", (col) => col.notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("channel_account_own_orgs_pkey", [
      "channel",
      "account_id",
    ])
    .execute();

  // The cascades' lookups.
  for (const column of ["user_id", "organization_id"]) {
    await db.schema
      .createIndex(`channel_account_own_orgs_${column}`)
      .on("channel_account_own_orgs")
      .column(column)
      .execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("channel_account_own_orgs").ifExists().execute();
}
