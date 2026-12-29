import { type Kysely, sql } from "kysely";

/**
 * Channels: rules on a connection that label its conversations by who takes
 * part in them (`storage/channel-label-rules.ts`).
 *
 * - `label_rules`: a participant with this email (`email`) or at exactly this
 *   domain (`email_domain`) gives the conversation this label value, and
 *   shares it through that label. Values are stored normalized.
 * - `connections.participants_trusted_at` / `_by`: who decided to believe the
 *   participants this connection's source reports, and when. Null: they are
 *   stored, but no rule acts on them.
 * - `label_rule_shares`: one row each time a rule opened a conversation to a
 *   label's readers. The rule's value and the label's text are copied, and
 *   nothing but the connection is referenced, so it outlives them.
 * - `conversation_participants`: the emails the source last said take part in
 *   a conversation, normalized, so a rule can be checked again later.
 * - `conversation_labels.rule_state`: `made`, the label is there only because
 *   of a rule; `matched`, a person or the source set it and a rule gives it
 *   too. Null: no rule gives it. A `made` row keeps `source = 'ingest'`, which
 *   the previous release already shows as kept by the system.
 * - `conversations.visibility_source`: `manual`, a person set the visibility
 *   and no rule changes it; `rule`, a rule made it external. Null: neither, or
 *   not known. Nothing recorded who set the visibility before this. An
 *   internal conversation with a label a person set was handled by someone who
 *   left it internal, so it becomes `manual`. Any other stays null and a rule
 *   may share it, which is why saving a rule asks first (`saveLabelRule`).
 *
 * Custom roles holding every `channels:share` tool get the rule tools too, so
 * they keep the capability, as migration 326 did for the policy.
 *
 * Additive only: the previous release never reads the new columns or tables.
 */

const CHANNELS_SHARE_BEFORE = [
  "CHANNELS_CONVERSATION_LABEL",
  "CHANNELS_SHARE_KEY_CREATE",
  "CHANNELS_SHARE_KEY_LIST",
  "CHANNELS_SHARE_KEY_REVOKE",
];
const RULE_TOOLS = [
  "CHANNELS_LABEL_RULE_LIST",
  "CHANNELS_LABEL_RULE_SAVE",
  "CHANNELS_LABEL_RULE_DELETE",
  "CHANNELS_LABEL_RULE_TRUST_SET",
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const ch = db.schema.withSchema("channels");
  await ch
    .createTable("label_rules")
    .ifNotExists()
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("connection_id", "text", (col) =>
      col.notNull().references("channels.connections.id").onDelete("cascade"),
    )
    .addColumn("kind", "text", (col) =>
      col.notNull().check(sql`kind IN ('email_domain', 'email')`),
    )
    .addColumn("value", "text", (col) => col.notNull())
    .addColumn("label_value_id", "text", (col) =>
      col.notNull().references("channels.label_values.id").onDelete("cascade"),
    )
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("label_rules_unique", [
      "connection_id",
      "kind",
      "value",
      "label_value_id",
    ])
    .execute();
  await ch
    .createIndex("label_rules_label_value")
    .ifNotExists()
    .on("label_rules")
    .column("label_value_id")
    .execute();

  await ch
    .createTable("conversation_participants")
    .ifNotExists()
    .addColumn("connection_id", "text", (col) => col.notNull())
    .addColumn("conversation_id", "text", (col) => col.notNull())
    .addColumn("email", "text", (col) => col.notNull())
    .addPrimaryKeyConstraint("conversation_participants_pk", [
      "connection_id",
      "conversation_id",
      "email",
    ])
    .addForeignKeyConstraint(
      "conversation_participants_conversation",
      ["connection_id", "conversation_id"],
      "channels.conversations",
      ["connection_id", "external_id"],
      (fk) => fk.onDelete("cascade"),
    )
    .execute();

  await ch
    .createTable("label_rule_shares")
    .ifNotExists()
    .addColumn("id", "bigint", (col) =>
      col.primaryKey().generatedAlwaysAsIdentity(),
    )
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("public.organization.id").onDelete("cascade"),
    )
    .addColumn("connection_id", "text", (col) =>
      col.notNull().references("channels.connections.id").onDelete("cascade"),
    )
    .addColumn("conversation_id", "text", (col) => col.notNull())
    .addColumn("rule_id", "text", (col) => col.notNull())
    .addColumn("rule_value", "text", (col) => col.notNull())
    .addColumn("label_value_id", "text", (col) => col.notNull())
    .addColumn("label", "text", (col) => col.notNull())
    .addColumn("shared_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();
  await ch
    .createIndex("label_rule_shares_connection")
    .ifNotExists()
    .on("label_rule_shares")
    .columns(["connection_id", "id"])
    .execute();

  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole"
    WHERE permission LIKE '%CHANNELS_CONVERSATION_LABEL%'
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
    if (!CHANNELS_SHARE_BEFORE.every((tool) => self.includes(tool))) continue;
    const missing = RULE_TOOLS.filter((tool) => !self.includes(tool));
    if (missing.length === 0) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...perm, self: [...self, ...missing] })}
      WHERE id = ${row.id}
    `.execute(db);
  }

  // Last, because the locks are held until the migrator commits. The checks
  // are NOT VALID so no existing row is scanned under them: the columns are
  // new, so there is nothing to validate, and every write is still checked.
  // Fail fast instead of queueing every writer behind a blocked ALTER.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    ALTER TABLE channels.connections
      ADD COLUMN IF NOT EXISTS participants_trusted_at timestamptz,
      ADD COLUMN IF NOT EXISTS participants_trusted_by text
  `.execute(db);
  await sql`
    ALTER TABLE channels.conversation_labels
      ADD COLUMN IF NOT EXISTS rule_state text,
      DROP CONSTRAINT IF EXISTS conversation_labels_rule_state_check,
      ADD CONSTRAINT conversation_labels_rule_state_check
        CHECK (rule_state IN ('made', 'matched')) NOT VALID
  `.execute(db);
  await sql`
    ALTER TABLE channels.conversations
      ADD COLUMN IF NOT EXISTS visibility_source text,
      DROP CONSTRAINT IF EXISTS conversations_visibility_source_check,
      ADD CONSTRAINT conversations_visibility_source_check
        CHECK (visibility_source IN ('manual', 'rule')) NOT VALID
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
  await sql`
    UPDATE channels.conversations c SET visibility_source = 'manual'
    FROM (SELECT DISTINCT connection_id, conversation_id
      FROM channels.conversation_labels WHERE source = 'manual') l
    WHERE c.connection_id = l.connection_id
      AND c.external_id = l.conversation_id
      AND c.visibility = 'internal' AND c.visibility_source IS NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // What a rule alone granted goes first: without the columns it would read
  // as a person's choice.
  await sql`
    UPDATE channels.conversations SET visibility = 'internal'
    WHERE visibility_source = 'rule'
  `.execute(db);
  await sql`
    DELETE FROM channels.conversation_labels WHERE rule_state = 'made'
  `.execute(db);
  const ch = db.schema.withSchema("channels");
  await ch.dropTable("conversation_participants").ifExists().execute();
  await ch.dropTable("label_rules").ifExists().execute();
  await ch.dropTable("label_rule_shares").ifExists().execute();
  await ch
    .alterTable("connections")
    .dropColumn("participants_trusted_at")
    .dropColumn("participants_trusted_by")
    .execute();
  await ch.alterTable("conversation_labels").dropColumn("rule_state").execute();
  await ch
    .alterTable("conversations")
    .dropColumn("visibility_source")
    .execute();
}
