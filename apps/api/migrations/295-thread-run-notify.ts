import { type Kysely, sql } from "kysely";

/**
 * Where to tell a caller that its run on a thread has ended (the messages
 * POST's optional `notify`). One row per run (thread and fence): the thread
 * gate writes it when the run claims its fence, and the run's projector
 * deletes it as it fires. The secret is encrypted with the credential vault.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("thread_run_notify")
    .addColumn("thread_id", "text", (col) =>
      col.notNull().references("threads.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("message_id", "text", (col) => col.notNull())
    .addColumn("fence_token", "text", (col) => col.notNull())
    .addColumn("url", "text", (col) => col.notNull())
    .addColumn("encrypted_secret", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("thread_run_notify_pkey", [
      "thread_id",
      "fence_token",
    ])
    .execute();

  // The sweep of targets whose run never reached its end.
  await db.schema
    .createIndex("thread_run_notify_created_at")
    .on("thread_run_notify")
    .column("created_at")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("thread_run_notify").ifExists().execute();
}
