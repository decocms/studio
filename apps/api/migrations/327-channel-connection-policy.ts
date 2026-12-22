import { type Kysely, sql } from "kysely";

/**
 * Channels: a connection's policy (`policy`, JSON), whose messages Studio
 * offers to the organization's automations (`tools/channels/policy.ts`).
 * Null on every connection until someone sets one: a deco.chat connection
 * then still reads the reply settings its credential kept before
 * (`welcome_message`, `allowed_email_domains`, `allowlist_mode`).
 *
 * Custom roles holding every `channels:manage` tool get the two policy
 * tools too, so they keep the capability, as migration 292 did for the
 * dispatcher's switch. The list is a snapshot, not the live constant. A role
 * that grants `*` is left as it is.
 *
 * Additive only: a nullable column the previous release never reads, and
 * tool names it doesn't have.
 */

const CHANNELS_MANAGE_BEFORE = [
  "CHANNELS_CONNECTION_CREATE",
  "CHANNELS_CONNECTION_ADD",
  "CHANNELS_CONNECTION_ROTATE_TOKEN",
  "CHANNELS_CONNECTION_DELETE",
  "CHANNELS_ACTION_CALL",
  "CHANNELS_LABEL_CREATE",
  "CHANNELS_LABEL_DELETE",
  "CHANNELS_CONVERSATION_DISPATCHER_SET",
];
const POLICY_TOOLS = [
  "CHANNELS_CONNECTION_POLICY_GET",
  "CHANNELS_CONNECTION_POLICY_SET",
];

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .addColumn("policy", "jsonb")
    .execute();
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);

  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole"
    WHERE permission LIKE '%CHANNELS_CONVERSATION_DISPATCHER_SET%'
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
    if (!CHANNELS_MANAGE_BEFORE.every((tool) => self.includes(tool))) continue;
    const missing = POLICY_TOOLS.filter((tool) => !self.includes(tool));
    if (missing.length === 0) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...perm, self: [...self, ...missing] })}
      WHERE id = ${row.id}
    `.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .withSchema("channels")
    .alterTable("connections")
    .dropColumn("policy")
    .execute();
}
