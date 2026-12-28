/**
 * `bot` becomes a static role: its statement now lives in code
 * (BOT_ROLE_TOOLS), and what an org granted its bot beyond that moves to the
 * org's `bot-extras` custom role. Bot members become `bot,bot-extras`.
 *
 * For each `bot` row, the extras are its `self` entries outside the snapshot
 * below plus every other key as it was; they are merged into the org's
 * `bot-extras` row (created if missing). A row whose permission can't be read
 * as a JSON object contributes no extras and is still deleted: Studio already
 * read it as granting nothing. Every org with a `bot` member gets a
 * `bot-extras` row, empty when there is nothing to carry over.
 *
 * The list is a snapshot of BOT_ROLE_TOOLS when `bot` became static, not the
 * live constant: migrations are immutable history.
 */

import { type Kysely, sql } from "kysely";

const BOT_ROLE_TOOLS_SNAPSHOT = [
  "AUTOMATION_CREATE",
  "AUTOMATION_DELETE",
  "AUTOMATION_RUN",
  "AUTOMATION_TRIGGER_ADD",
  "AUTOMATION_TRIGGER_REMOVE",
  "AUTOMATION_TRIGGER_ROTATE_TOKEN",
  "AUTOMATION_UPDATE",
  "CHANNELS_ACTION_LIST",
  "CHANNELS_ACTION_SEND",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_LABEL_LIST",
  "CHANNELS_MESSAGE_FEED",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "COLLECTION_CONNECTIONS_CREATE",
  "COLLECTION_REGISTRY_APP_FILTERS",
  "COLLECTION_REGISTRY_APP_GET",
  "COLLECTION_REGISTRY_APP_LIST",
  "COLLECTION_REGISTRY_APP_VERSIONS",
  "CUSTOMER_LAKE_QUERY",
  "MONITORING_HEATMAP",
  "MONITORING_LOGS_LIST",
  "MONITORING_LOG_GET",
  "MONITORING_STATS",
  "MONITORING_THREAD_USAGE",
  "REGISTRY_ITEM_FILTERS",
  "REGISTRY_ITEM_GET",
  "REGISTRY_ITEM_LIST",
  "REGISTRY_ITEM_SEARCH",
  "REGISTRY_ITEM_VERSIONS",
];

type Statement = Record<string, unknown>;

function parse(permission: string | null): Statement | null {
  try {
    const value: unknown = JSON.parse(permission ?? "");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Statement)
      : null;
  } catch {
    return null;
  }
}

function extrasOf(statement: Statement): Statement {
  const extras: Statement = {};
  for (const [key, value] of Object.entries(statement)) {
    if (key !== "self" || !Array.isArray(value)) {
      extras[key] = value;
      continue;
    }
    const self = value.filter(
      (tool) => !BOT_ROLE_TOOLS_SNAPSHOT.includes(tool as string),
    );
    if (self.length > 0) extras.self = self;
  }
  return extras;
}

function merge(into: Statement, from: Statement): Statement {
  const out: Statement = { ...into };
  for (const [key, value] of Object.entries(from)) {
    const current = out[key];
    out[key] =
      Array.isArray(current) && Array.isArray(value)
        ? [...new Set([...current, ...value])].sort()
        : value;
  }
  return out;
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{
    id: string;
    organizationId: string;
    permission: string | null;
  }>`
    SELECT id, "organizationId", permission FROM "organizationRole"
    WHERE role = 'bot'
    ORDER BY "createdAt", id
  `.execute(db);

  for (const row of rows) {
    const statement = parse(row.permission);
    if (!statement) {
      console.warn(
        `[migration 298] unreadable bot role ${row.id} in org ${row.organizationId}: no extras carried over`,
      );
    }
    const extras = statement ? extrasOf(statement) : {};

    const { rows: existing } = await sql<{
      id: string;
      permission: string | null;
    }>`
      SELECT id, permission FROM "organizationRole"
      WHERE "organizationId" = ${row.organizationId} AND role = 'bot-extras'
      ORDER BY "createdAt", id
      LIMIT 1
    `.execute(db);
    const target = existing[0];
    if (!target) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (gen_random_uuid()::text, ${row.organizationId}, 'bot-extras',
          ${JSON.stringify(extras)}, now())
      `.execute(db);
      continue;
    }
    if (Object.keys(extras).length === 0) continue;
    const current = parse(target.permission);
    if (!current) {
      console.warn(
        `[migration 298] unreadable bot-extras role ${target.id} in org ${row.organizationId}: replaced with the bot role's extras`,
      );
    }
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify(merge(current ?? {}, extras))},
        "updatedAt" = now()
      WHERE id = ${target.id}
    `.execute(db);
  }

  // A bot member whose org had no `bot` row held nothing and now gets the
  // static grants; its org still needs the `bot-extras` row it will name.
  await sql`
    INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
    SELECT gen_random_uuid()::text, orgs."organizationId", 'bot-extras', '{}', now()
    FROM (SELECT DISTINCT "organizationId" FROM member WHERE role = 'bot') orgs
    WHERE NOT EXISTS (
      SELECT 1 FROM "organizationRole" r
      WHERE r."organizationId" = orgs."organizationId" AND r.role = 'bot-extras'
    )
  `.execute(db);

  await sql`DELETE FROM "organizationRole" WHERE role = 'bot'`.execute(db);
  await sql`UPDATE member SET role = 'bot,bot-extras' WHERE role = 'bot'`.execute(
    db,
  );
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op, as in 291 and 296: the code before this change reads `bot` rows,
  // and the static role's grants would have to be written back into them.
}
