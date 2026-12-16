/**
 * Adds browsing the registry and creating connections to every org's existing
 * `bot` role, as the role's new default grants (BOT_ROLE_TOOLS): Dex finds an
 * app in the registry, creates its connection and sends the person a link to
 * authorize it. Updating and deleting connections are not granted.
 *
 * The list is a snapshot of the `registry:manage` tools plus
 * COLLECTION_CONNECTIONS_CREATE, not the live constant: migrations are
 * immutable history. A role that grants `*`, or whose permission is not a
 * JSON object with a `self` array, is left as it is.
 */

import { type Kysely, sql } from "kysely";

const TOOLS = [
  "COLLECTION_REGISTRY_APP_LIST",
  "COLLECTION_REGISTRY_APP_GET",
  "COLLECTION_REGISTRY_APP_VERSIONS",
  "COLLECTION_REGISTRY_APP_FILTERS",
  "REGISTRY_ITEM_LIST",
  "REGISTRY_ITEM_SEARCH",
  "REGISTRY_ITEM_GET",
  "REGISTRY_ITEM_VERSIONS",
  "REGISTRY_ITEM_FILTERS",
  "COLLECTION_CONNECTIONS_CREATE",
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole" WHERE role = 'bot'
  `.execute(db);

  for (const row of rows) {
    let perm: unknown;
    try {
      perm = JSON.parse(row.permission ?? "");
    } catch {
      continue;
    }
    if (!perm || typeof perm !== "object" || Array.isArray(perm)) continue;
    const self = (perm as Record<string, unknown>).self;
    if (!Array.isArray(self) || self.includes("*")) continue;
    const merged = [...new Set([...self, ...TOOLS])].sort();
    if (merged.length === new Set(self).size) continue;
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
