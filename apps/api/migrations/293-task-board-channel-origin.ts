import type { Kysely } from "kysely";

/**
 * The channel message a card was opened for (`{conn, conv, msg, author,
 * thread}`), where the card's result is posted back. A column rather than a
 * marker in the description: anyone who can edit a card can rewrite its
 * description or move it under another conversation's epic, and no tool
 * writes this column. Null for every card a channel did not open.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("task_board_items")
    .addColumn("channel_origin", "jsonb")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("task_board_items")
    .dropColumn("channel_origin")
    .execute();
}
