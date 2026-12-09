import { type Kysely, sql } from "kysely";

/**
 * Where to tell a caller that its run on a thread has ended (the messages
 * POST's optional `notify`). One row per thread: the thread gate writes it
 * when the run starts, and the run's terminal writer deletes it as it fires.
 * The secret is encrypted with the credential vault.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("thread_run_notify")
    .addColumn("thread_id", "text", (col) =>
      col.primaryKey().references("threads.id").onDelete("cascade"),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("message_id", "text", (col) => col.notNull())
    // The run's fence: a row left by a run whose end was missed must not fire
    // for a later run on the thread.
    .addColumn("fence_token", "text", (col) => col.notNull())
    .addColumn("url", "text", (col) => col.notNull())
    .addColumn("encrypted_secret", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("thread_run_notify").ifExists().execute();
}
