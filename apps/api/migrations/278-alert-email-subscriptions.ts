import { type Kysely, sql } from "kysely";

/**
 * Alert emails: who gets the org's new alerts by email (a row = subscribed),
 * and on each alert when it was mailed. Alerts already open are stamped, so
 * subscribing never mails the backlog.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("alert_email_subscriptions")
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("alert_email_subscriptions_pkey", [
      "organization_id",
      "user_id",
    ])
    .execute();

  await db.schema
    .alterTable("alerts")
    .addColumn("emailed_at", "timestamptz")
    .execute();
  await sql`UPDATE alerts SET emailed_at = created_at`.execute(db);
  // The sweep's work list: the few alerts not yet mailed.
  await sql`CREATE INDEX alerts_unemailed_idx ON alerts (created_at) WHERE emailed_at IS NULL`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS alerts_unemailed_idx`.execute(db);
  await db.schema.alterTable("alerts").dropColumn("emailed_at").execute();
  await db.schema.dropTable("alert_email_subscriptions").ifExists().execute();
}
