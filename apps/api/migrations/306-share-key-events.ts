/**
 * A channels share key can start the `channel_message` automations of the
 * organization that added it (`channelsScope.events`). Keys created before
 * have no such option and keep not starting them, except the keys Studio
 * minted for a provisioned account's direct chat (`shareDmChannel`), which
 * now get it at creation: those already minted get it here. One is
 * recognized by everything `shareDmChannel` writes: issued by Dex, with
 * exactly the read, send and feed tools, a key that sends, named
 * `DM <value>`, whose only label value is that value of the issuing
 * organization's `channel-account` label.
 *
 * Also indexes the virtual connections by the connection they read, which
 * every ingested batch now looks up.
 *
 * The previous release ignores the new metadata field and the index.
 */

import { type Kysely, sql } from "kysely";

const DM_LABEL_KEY = "channel-account";
const DEX_EMAIL = "dex@deco.bot";
/** The tools `shareDmChannel` gives the key, in any order. */
const DM_KEY_TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_LABEL_LIST",
  "CHANNELS_ACTION_SEND",
  "CHANNELS_MESSAGE_FEED",
].sort();

/** Exactly `{ self: DM_KEY_TOOLS }`. */
function isDmKeyPermissions(raw: unknown): boolean {
  const { value } = decode(raw);
  if (!isRecord(value) || Object.keys(value).length !== 1) return false;
  const self = value.self;
  if (!Array.isArray(self)) return false;
  const tools = [...self].sort();
  return (
    tools.length === DM_KEY_TOOLS.length &&
    tools.every((t, i) => t === DM_KEY_TOOLS[i])
  );
}

/** Better Auth stores metadata as JSON text, possibly encoded twice. */
function decode(raw: unknown): { value: unknown; depth: number } {
  let value = raw;
  let depth = 0;
  while (depth < 2 && typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { value: null, depth };
    }
    depth++;
  }
  return { value, depth };
}

function encode(value: unknown, depth: number): unknown {
  let out = value;
  for (let i = 0; i < depth; i++) out = JSON.stringify(out);
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS idx_channels_connections_virtual_origin
      ON channels.connections (virtual_origin_id)
      WHERE virtual_origin_id IS NOT NULL
  `.execute(db);

  const { rows: present } = await sql<{ present: boolean }>`
    SELECT to_regclass('public.apikey') IS NOT NULL AS present
  `.execute(db);
  if (!present[0]?.present) return;

  const { rows } = await sql<{
    id: string;
    name: string | null;
    metadata: unknown;
    permissions: unknown;
  }>`
    SELECT a.id, a.name, a.metadata, a.permissions FROM apikey a
    JOIN "user" u ON u.id = a."userId"
    WHERE a.name LIKE 'DM %'
      AND lower(u.email) = ${DEX_EMAIL} AND u."emailVerified" IS TRUE
  `.execute(db);
  for (const row of rows) {
    if (!isDmKeyPermissions(row.permissions)) continue;
    const { value, depth } = decode(row.metadata);
    if (!isRecord(value) || depth === 0) continue;
    const scope = value.channelsScope;
    const organization = value.organization;
    if (!isRecord(scope) || !isRecord(organization)) continue;
    if (scope.canSend !== true || scope.events === true) continue;
    const labelValueIds = scope.labelValueIds;
    if (
      !Array.isArray(labelValueIds) ||
      labelValueIds.length !== 1 ||
      typeof labelValueIds[0] !== "string" ||
      typeof organization.id !== "string"
    ) {
      continue;
    }
    const { rows: labels } = await sql<{ value: string }>`
      SELECT v.value FROM channels.label_values v
      JOIN channels.label_keys k ON k.id = v.key_id
      WHERE v.id = ${labelValueIds[0]}
        AND v.organization_id = ${organization.id}
        AND k.key = ${DM_LABEL_KEY}
    `.execute(db);
    const label = labels[0];
    if (!label || row.name !== `DM ${label.value}`.slice(0, 64)) continue;
    const metadata = encode(
      { ...value, channelsScope: { ...scope, events: true } },
      depth,
    );
    await sql`UPDATE apikey SET metadata = ${metadata} WHERE id = ${row.id}`.execute(
      db,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS channels.idx_channels_connections_virtual_origin
  `.execute(db);
}
