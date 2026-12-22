import { type Kysely, sql } from "kysely";

/**
 * Channels: a connection's policy, whose messages Studio offers to the
 * organization's automations (`tools/channels/policy.ts`).
 *
 * - `connection_policies`: one row per connection whose policy was set.
 *   `allow_scope` says who the allowlist checks (`room`, the default when
 *   null, or `author`); `addressed_only` offers only messages addressed to
 *   the account; `welcome_message` is said on first contact. No row: never
 *   set, and a deco.chat connection still reads the reply settings its
 *   credential kept before. A row with no entries: set, no rules.
 * - `connection_policy_entries`: the allowlist's and block list's entries,
 *   one per row, normalized (`email_domain` and `email` lowercase, `phone`
 *   digits with the country code). The allowlist takes domains and phones;
 *   the block list also emails. Looked up by (connection, kind, value).
 *
 * Both go with their connection. Custom roles holding every
 * `channels:manage` tool get the two policy tools too, so they keep the
 * capability, as migration 292 did for the dispatcher's switch. The list is
 * a snapshot, not the live constant. A role that grants `*` is left as it is.
 *
 * Additive only: two new tables the previous release never reads, and tool
 * names it doesn't have.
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
  const ch = db.schema.withSchema("channels");

  await ch
    .createTable("connection_policies")
    .ifNotExists()
    .addColumn("connection_id", "text", (col) =>
      col
        .primaryKey()
        .references("channels.connections.id")
        .onDelete("cascade"),
    )
    .addColumn("allow_scope", "text", (col) =>
      col.check(sql`allow_scope IN ('room', 'author')`),
    )
    .addColumn("addressed_only", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("welcome_message", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await ch
    .createTable("connection_policy_entries")
    .ifNotExists()
    .addColumn("id", "bigint", (col) =>
      col.primaryKey().generatedAlwaysAsIdentity(),
    )
    .addColumn("connection_id", "text", (col) =>
      col.notNull().references("channels.connections.id").onDelete("cascade"),
    )
    .addColumn("list", "text", (col) => col.notNull())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("value", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "connection_policy_entries_list_kind",
      sql`(list = 'allow' AND kind IN ('email_domain', 'phone'))
        OR (list = 'block' AND kind IN ('email_domain', 'email', 'phone'))`,
    )
    .addUniqueConstraint("connection_policy_entries_unique", [
      "connection_id",
      "list",
      "kind",
      "value",
    ])
    .execute();

  await ch
    .createIndex("connection_policy_entries_lookup")
    .ifNotExists()
    .on("connection_policy_entries")
    .columns(["connection_id", "kind", "value"])
    .execute();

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
  // The roles keep the tools: taking them away could cut what a role relies on.
  const ch = db.schema.withSchema("channels");
  await ch.dropTable("connection_policy_entries").ifExists().execute();
  await ch.dropTable("connection_policies").ifExists().execute();
}
