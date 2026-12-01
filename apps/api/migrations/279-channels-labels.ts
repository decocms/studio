import { type Kysely, sql } from "kysely";

/**
 * Channels: who else may read a conversation, decided by the org that owns it.
 *
 * - `conversations.visibility`: `internal` (only the owning org) or `external`
 *   (also whoever holds a share key for one of its labels). Born internal.
 * - Labels are the owning org's own vocabulary (`account` = `acme`), kept as
 *   entities so a key or value is picked, never retyped: `label_keys` per
 *   org, `label_values` per key, and `conversation_labels` tying a value to a
 *   conversation. `source` tells a label the ingestion keeps in step
 *   (`ingest`) from one a person set (`manual`), which ingestion never touches.
 * - `connections.source_linked_at` / `source_linked_by`: a deployment admin
 *   tied the connection to its account in the channels hub. The hub forwarder
 *   copies only linked connections, so no org can claim a hub account by
 *   naming its id.
 *
 * Additive only: the previous release never reads the new columns or tables.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");

  await ch
    .alterTable("conversations")
    .addColumn("visibility", "text", (col) =>
      col
        .notNull()
        .defaultTo("internal")
        .check(sql`visibility IN ('internal', 'external')`),
    )
    .execute();

  await ch
    .alterTable("connections")
    .addColumn("source_linked_at", "timestamptz")
    .addColumn("source_linked_by", "text")
    .execute();

  await ch
    .createTable("label_keys")
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("key", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("label_keys_org_key", ["organization_id", "key"])
    .execute();

  await ch
    .createTable("label_values")
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("key_id", "text", (col) =>
      col.notNull().references("channels.label_keys.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("value", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("label_values_key_value", ["key_id", "value"])
    .execute();

  await ch
    .createTable("conversation_labels")
    .addColumn("connection_id", "text", (col) => col.notNull())
    .addColumn("conversation_id", "text", (col) => col.notNull())
    .addColumn("label_value_id", "text", (col) =>
      col.notNull().references("channels.label_values.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("source", "text", (col) =>
      col.notNull().check(sql`source IN ('ingest', 'manual')`),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("conversation_labels_pk", [
      "connection_id",
      "conversation_id",
      "label_value_id",
    ])
    .addForeignKeyConstraint(
      "conversation_labels_conversation",
      ["connection_id", "conversation_id"],
      "channels.conversations",
      ["connection_id", "external_id"],
      (fk) => fk.onDelete("cascade"),
    )
    .execute();

  // A share key reads by label value: find its conversations without a scan.
  await sql`
    CREATE INDEX conversation_labels_value ON channels.conversation_labels (label_value_id)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");
  await ch.dropTable("conversation_labels").ifExists().execute();
  await ch.dropTable("label_values").ifExists().execute();
  await ch.dropTable("label_keys").ifExists().execute();
  await ch
    .alterTable("connections")
    .dropColumn("source_linked_at")
    .dropColumn("source_linked_by")
    .execute();
  await ch.alterTable("conversations").dropColumn("visibility").execute();
}
