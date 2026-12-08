import { type Kysely, sql } from "kysely";

/**
 * Channels: what a dispatcher needs to answer messages addressed to a
 * channel's bot. Nothing reads them to dispatch yet.
 *
 * On `messages`, as a worker computed them:
 * - `addressed`: a DM to the sending connection's account, a mention of it,
 *   or a reply to one of its messages. Null when no sender said (the hub copy).
 * - `addressed_connection_id`: the connection whose account it was addressed
 *   to. Two connections can send the same conversation (a personal number and
 *   the bot in one group); each one's claim is about its own account. No
 *   foreign key: that connection may be deleted since.
 * - `mentions`: the source ids the message mentions, a JSON array.
 *
 * On `conversations`:
 * - `dispatcher_enabled`: the per-conversation switch.
 * - `dispatched_through_ts`, `dispatched_through_id`: the last message handed
 *   to an agent, by (ts, id).
 *
 * Custom roles holding every `channels:manage` tool get the new switch tool
 * too, so they keep the capability. The list is a snapshot, not the live
 * constant: migrations are immutable history. A role that grants `*` is left
 * as it is.
 *
 * Additive only: nullable columns and one with a default, which the previous
 * release never reads, and a tool name it doesn't have.
 */

const CHANNELS_MANAGE_BEFORE = [
  "CHANNELS_CONNECTION_CREATE",
  "CHANNELS_CONNECTION_ADD",
  "CHANNELS_CONNECTION_ROTATE_TOKEN",
  "CHANNELS_CONNECTION_DELETE",
  "CHANNELS_ACTION_CALL",
  "CHANNELS_LABEL_CREATE",
  "CHANNELS_LABEL_DELETE",
];
const DISPATCHER_TOOL = "CHANNELS_CONVERSATION_DISPATCHER_SET";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  // Conversations before messages: the order ingestion takes their locks in.
  const ch = db.schema.withSchema("channels");
  await ch
    .alterTable("conversations")
    .addColumn("dispatcher_enabled", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("dispatched_through_ts", "timestamptz")
    .addColumn("dispatched_through_id", "text")
    .execute();
  await ch
    .alterTable("messages")
    .addColumn("addressed", "boolean")
    .addColumn("addressed_connection_id", "text")
    .addColumn("mentions", "jsonb")
    .execute();
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);

  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole"
    WHERE permission LIKE '%CHANNELS_LABEL_DELETE%'
  `.execute(db);
  for (const row of rows) {
    let perm: Record<string, unknown>;
    try {
      perm = JSON.parse(row.permission ?? "");
    } catch {
      continue;
    }
    const self = perm.self;
    if (!Array.isArray(self) || self.includes("*")) continue;
    if (self.includes(DISPATCHER_TOOL)) continue;
    if (!CHANNELS_MANAGE_BEFORE.every((tool) => self.includes(tool))) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...perm, self: [...self, DISPATCHER_TOOL] })}
      WHERE id = ${row.id}
    `.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The roles keep the tool: taking it away could cut what a role relies on.
  const ch = db.schema.withSchema("channels");
  await ch
    .alterTable("conversations")
    .dropColumn("dispatched_through_id")
    .dropColumn("dispatched_through_ts")
    .dropColumn("dispatcher_enabled")
    .execute();
  await ch
    .alterTable("messages")
    .dropColumn("mentions")
    .dropColumn("addressed_connection_id")
    .dropColumn("addressed")
    .execute();
}
