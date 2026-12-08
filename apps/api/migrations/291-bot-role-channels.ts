/**
 * Adds reading and posting in channels to every org's existing `bot` role,
 * as the role's new default grants (BOT_ROLE_CAPABILITY_IDS): Dex posts what
 * it found about a Monitor alert in the org's own WhatsApp groups.
 *
 * The list is a snapshot of the `channels:read` and `channels:send` tools,
 * not the live constant: migrations are immutable history. A role that
 * grants `*` is left as it is.
 */

import { type Kysely, sql } from "kysely";

const TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_MESSAGE_FEED",
  "CHANNELS_ACTION_LIST",
  "CHANNELS_LABEL_LIST",
  "CHANNELS_ACTION_SEND",
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole" WHERE role = 'bot'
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
    const merged = [...new Set([...(self as string[]), ...TOOLS])].sort();
    if (merged.length === self.length) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...perm, self: merged })}
      WHERE id = ${row.id}
    `.execute(db);
  }
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op: a bot role may have held these before; taking them away could
  // break what it already did.
}
