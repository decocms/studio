import { type Kysely, sql } from "kysely";

/**
 * Per-volume settings for the org filesystem. A volume is otherwise only a
 * string on `org_fs_entry`, so a row here is optional: it exists only for a
 * volume whose settings differ from the defaults.
 *
 * `size_limit_bytes` raises the default per-volume quota; null (or no row)
 * means the default. A value below the default has no effect: the row is
 * read only once a write would exceed the default.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("org_fs_volume")
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("volume", "text", (col) => col.notNull())
    .addColumn("size_limit_bytes", "bigint", (col) =>
      col.check(sql`size_limit_bytes > 0`),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addPrimaryKeyConstraint("org_fs_volume_pk", ["organization_id", "volume"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("org_fs_volume").ifExists().execute();
}
