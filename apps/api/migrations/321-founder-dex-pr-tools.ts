/**
 * Provisioning now puts `FOUNDER_DEX_TOOLS` in a founder org's `bot-extras`
 * role, so Dex can open a pull request there and merge it; the founder orgs
 * already there get them here.
 *
 * A founder org is recognized as migration 319 recognizes one, by what
 * provisioning wrote: a WhatsApp account mapped to the org, whose direct chat
 * Dex's channel automation answers over Dex's virtual connection there (on
 * or paused). That holds after the founder took the org over, and never for
 * an org a person linked their account to. Dex must also be a member with
 * `bot-extras` and neither admin nor owner.
 *
 * The tools are merged into the role's `self`; every other key stays as it
 * is. A role with no row gets one; a row that can't be read as a permission
 * map is left alone. Running it again adds nothing.
 *
 * The list is a snapshot of `FOUNDER_DEX_TOOLS`: migrations are immutable
 * history.
 */

import { type Kysely, sql } from "kysely";

const DEX_EMAIL = "dex@deco.bot";

const FOUNDER_DEX_TOOLS_SNAPSHOT = [
  "CHANGE_REQUEST_MERGE",
  "CHANGE_REQUEST_OPEN",
  "REPOSITORY_COMMIT_FILES",
  "REPOSITORY_READ_FILE",
];

type Statement = Record<string, string[]>;

function parse(permission: string | null): Statement | null {
  try {
    const value: unknown = JSON.parse(permission || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    const entries = Object.entries(value);
    return entries.every(
      ([, tools]) =>
        Array.isArray(tools) && tools.every((t) => typeof t === "string"),
    )
      ? (value as Statement)
      : null;
  } catch {
    return null;
  }
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows: present } = await sql<{ present: boolean }>`
    SELECT to_regclass('public."user"') IS NOT NULL
      AND to_regclass('public.channel_accounts') IS NOT NULL
      AND to_regclass('channels.connections') IS NOT NULL AS present
  `.execute(db);
  if (!present[0]?.present) return;

  const { rows: orgs } = await sql<{ organization_id: string }>`
    SELECT DISTINCT ca.organization_id
    FROM channel_accounts ca
    JOIN channels.connections v ON v.organization_id = ca.organization_id
      AND v.virtual_origin_id IS NOT NULL
    JOIN "user" d ON d.id = v.created_by
      AND lower(d.email) = ${DEX_EMAIL} AND d."emailVerified" IS TRUE
    JOIN automations a ON a.organization_id = ca.organization_id
      AND a.created_by = d.id
    JOIN automation_triggers t ON t.automation_id = a.id
      AND t.type = 'channel_message'
      AND t.params::jsonb @> jsonb_build_object(
        'connection_ids', jsonb_build_array(v.id),
        'conversation_ids', jsonb_build_array(ca.account_id || '@s.whatsapp.net'))
    JOIN member m ON m."organizationId" = ca.organization_id
      AND m."userId" = d.id
    WHERE ca.channel = 'whatsapp'
      AND 'bot-extras' = ANY(string_to_array(m.role, ','))
      AND NOT (string_to_array(m.role, ',') && ARRAY['admin', 'owner'])
    ORDER BY ca.organization_id
  `.execute(db);

  for (const { organization_id: organizationId } of orgs) {
    const { rows: roles } = await sql<{
      id: string;
      permission: string | null;
    }>`
      SELECT id, permission FROM "organizationRole"
      WHERE "organizationId" = ${organizationId} AND role = 'bot-extras'
      ORDER BY "createdAt", id
      LIMIT 1
    `.execute(db);
    const role = roles[0];
    if (!role) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (gen_random_uuid()::text, ${organizationId}, 'bot-extras',
          ${JSON.stringify({ self: FOUNDER_DEX_TOOLS_SNAPSHOT })}, now())
      `.execute(db);
      continue;
    }
    const current = parse(role.permission);
    if (!current) {
      console.warn(
        `[migration 321] unreadable bot-extras role ${role.id}: left as it is`,
      );
      continue;
    }
    const self = [
      ...new Set([...(current.self ?? []), ...FOUNDER_DEX_TOOLS_SNAPSHOT]),
    ].sort();
    if (self.length === (current.self ?? []).length) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...current, self })},
        "updatedAt" = now()
      WHERE id = ${role.id}
    `.execute(db);
  }
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op, as in 298 and 299: tools added here can't be told from ones an
  // admin or an approved request added since.
}
