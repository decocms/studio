import { type Kysely, sql } from "kysely";

/**
 * Channels: what a dispatcher needs to answer messages addressed to the
 * channel's bot. Nothing reads them to dispatch yet.
 *
 * On `messages`, as the worker computed them:
 * - `addressed`: a DM to the bot's account, a mention of it, or a reply to
 *   one of its messages. Null when the sender didn't say (the hub copy).
 * - `mentions`: the source ids the message mentions, a JSON array.
 *
 * On `conversations`:
 * - `dispatcher_enabled`: the per-conversation switch.
 * - `dispatched_through_ts`, `dispatched_through_id`: the last message handed
 *   to an agent, by (ts, id).
 * - `dispatcher_thread_id`: the Studio thread the dispatcher answers in. Set
 *   null when that thread is deleted; the partial index keeps that delete
 *   from scanning every conversation.
 *
 * Additive only: nullable columns and one with a default, which the previous
 * release never reads.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");
  await ch
    .alterTable("messages")
    .addColumn("addressed", "boolean")
    .addColumn("mentions", "jsonb")
    .execute();
  await ch
    .alterTable("conversations")
    .addColumn("dispatcher_enabled", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("dispatched_through_ts", "timestamptz")
    .addColumn("dispatched_through_id", "text")
    .addColumn("dispatcher_thread_id", "text", (col) =>
      col.references("public.threads.id").onDelete("set null"),
    )
    .execute();
  await sql`
    CREATE INDEX IF NOT EXISTS conversations_dispatcher_thread
      ON channels.conversations (dispatcher_thread_id)
      WHERE dispatcher_thread_id IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS channels.conversations_dispatcher_thread`.execute(
    db,
  );
  const ch = db.schema.withSchema("channels");
  await ch
    .alterTable("conversations")
    .dropColumn("dispatcher_thread_id")
    .dropColumn("dispatched_through_id")
    .dropColumn("dispatched_through_ts")
    .dropColumn("dispatcher_enabled")
    .execute();
  await ch
    .alterTable("messages")
    .dropColumn("mentions")
    .dropColumn("addressed")
    .execute();
}
