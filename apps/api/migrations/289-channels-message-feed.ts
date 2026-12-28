import { type Kysely, sql } from "kysely";

/**
 * Channels: the message feed (CHANNELS_MESSAGE_FEED), messages across an
 * organization's conversations in time order.
 *
 * - `messages_org_ts`: walks an organization's messages by time, so a page
 *   of a wide or open window reads its rows in order and stops at the limit
 *   instead of sorting every match. `messages_conversation_ts` still serves
 *   one conversation, and a narrow window over few conversations.
 * - `messages_conversation_thread`: finds a reply's thread (the feed's
 *   `replies_only` and `include_thread_context`). Partial: most messages
 *   carry no thread. Created only if missing, as the thread view creates the
 *   same index.
 * - Custom roles that read messages (CHANNELS_MESSAGE_LIST) also get the
 *   feed, which reads the same messages: a role saves its tools by name, and
 *   would otherwise lose `channels:read` until saved again. The built-in
 *   roles take it from the capability list at runtime.
 *
 * Additive only: the previous release never reads the indexes and ignores
 * a tool name it doesn't have.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS messages_org_ts ON channels.messages
      (organization_id, ts)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS messages_conversation_thread ON channels.messages
      (connection_id, conversation_id, thread_id)
      WHERE thread_id IS NOT NULL
  `.execute(db);

  const roles = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole"
    WHERE permission LIKE '%CHANNELS_MESSAGE_LIST%'
  `.execute(db);
  for (const row of roles.rows) {
    if (!row.permission) continue;
    let permission: Record<string, unknown>;
    try {
      permission = JSON.parse(row.permission);
    } catch {
      continue;
    }
    const self = permission.self;
    if (!Array.isArray(self) || !self.includes("CHANNELS_MESSAGE_LIST")) {
      continue;
    }
    if (self.includes("CHANNELS_MESSAGE_FEED")) continue;
    permission.self = [...self, "CHANNELS_MESSAGE_FEED"];
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify(permission)}
      WHERE id = ${row.id}
    `.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The thread index is the thread view's too, and the roles keep the feed:
  // taking it away would cut reads members rely on.
  await sql`DROP INDEX IF EXISTS channels.messages_org_ts`.execute(db);
}
