import type { Kysely } from "kysely";

/**
 * Where to say a permission request was decided: a bot that sent the link
 * (WhatsApp, Slack…) gets a POST the moment someone approves or denies, and
 * continues the conversation, instead of polling.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("permission_requests")
    .addColumn("notify_url", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("permission_requests")
    .dropColumn("notify_url")
    .execute();
}
