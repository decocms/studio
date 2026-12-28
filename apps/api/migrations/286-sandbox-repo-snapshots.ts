import { type Kysely, sql } from "kysely";

/**
 * The last Freestyle repo snapshot that finished building for each
 * organization's repository, so every replica can start a sandbox from it
 * while the snapshot of the default branch's newest head builds. One row per
 * repository and install override (`install_command`, '' for the default
 * install, since an override builds a different tree); each finished build
 * replaces it. `repo_url` is normalized and holds no credential. Rows go away
 * with their organization.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("sandbox_repo_snapshots")
    .ifNotExists()
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("repo_url", "text", (col) => col.notNull())
    .addColumn("install_command", "text", (col) => col.notNull().defaultTo(""))
    .addColumn("base_snapshot", "text", (col) => col.notNull())
    .addColumn("snapshot_slug", "text", (col) => col.notNull())
    .addColumn("head_commit", "text", (col) => col.notNull())
    .addColumn("lockfile_hash", "text")
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("sandbox_repo_snapshots_pkey", [
      "organization_id",
      "repo_url",
      "install_command",
    ])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("sandbox_repo_snapshots").ifExists().execute();
}
