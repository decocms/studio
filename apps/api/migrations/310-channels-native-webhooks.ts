import { type Kysely, sql } from "kysely";

/**
 * Channels: what a native source needs to receive webhooks
 * (`api/routes/channels-native-webhook.ts`).
 *
 * - `connection_credentials`: one credential per native connection (a
 *   webhook signing secret, a bot token, an installer's OAuth token), a JSON
 *   object of named secrets encrypted by the credential vault. Goes with its
 *   connection.
 * - `webhook_deliveries`: the deliveries a connection already took in, by
 *   the id its source gives each one, so a redelivery is acknowledged and
 *   dropped. A connection's rows older than a week are pruned when it takes
 *   in the next one.
 *
 * Two new tables: the previous release never reads them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");

  await ch
    .createTable("connection_credentials")
    .ifNotExists()
    .addColumn("connection_id", "text", (col) =>
      col
        .primaryKey()
        .references("channels.connections.id")
        .onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("encrypted_value", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await ch
    .createTable("webhook_deliveries")
    .ifNotExists()
    .addColumn("connection_id", "text", (col) =>
      col.notNull().references("channels.connections.id").onDelete("cascade"),
    )
    .addColumn("delivery_id", "text", (col) => col.notNull())
    .addColumn("received_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("webhook_deliveries_pk", [
      "connection_id",
      "delivery_id",
    ])
    .execute();

  await ch
    .createIndex("webhook_deliveries_received")
    .ifNotExists()
    .on("webhook_deliveries")
    .columns(["connection_id", "received_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");
  await ch.dropTable("webhook_deliveries").ifExists().execute();
  await ch.dropTable("connection_credentials").ifExists().execute();
}
