/**
 * Dex joins every organization, as new orgs now get it on creation.
 *
 * With no verified Dex user (dev, CI, self-hosted) nothing happens. Otherwise
 * every org that is not archived and has no Dex membership, in any role, gets
 * an empty `bot-extras` role if it has none, and Dex as `bot,bot-extras`.
 * Unreadable metadata reads as not archived, as `parseOrgMetadata` reads it.
 * Running it again adds nothing.
 */

import { type Kysely, sql } from "kysely";

const DEX_EMAIL = "dex@deco.bot";

function parseMetadata(raw: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw ?? "");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows: dex } = await sql<{ id: string }>`
    SELECT id FROM "user"
    WHERE lower(email) = ${DEX_EMAIL} AND "emailVerified" IS TRUE
    ORDER BY "createdAt", id
    LIMIT 1
  `.execute(db);
  const dexId = dex[0]?.id;
  if (!dexId) return;

  const { rows: candidates } = await sql<{
    id: string;
    metadata: string | null;
  }>`
    SELECT o.id, o.metadata FROM organization o
    WHERE NOT EXISTS (
      SELECT 1 FROM member m
      WHERE m."organizationId" = o.id AND m."userId" = ${dexId}
    )
  `.execute(db);
  const orgIds = candidates
    .filter((org) => parseMetadata(org.metadata).archived !== true)
    .map((org) => org.id);
  if (orgIds.length === 0) return;

  await sql`
    INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
    SELECT gen_random_uuid()::text, o.id, 'bot-extras', '{}', now()
    FROM unnest(${orgIds}::text[]) AS o(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM "organizationRole" r
      WHERE r."organizationId" = o.id AND r.role = 'bot-extras'
    )
  `.execute(db);
  await sql`
    INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
    SELECT gen_random_uuid()::text, o.id, ${dexId}, 'bot,bot-extras', now()
    FROM unnest(${orgIds}::text[]) AS o(id)
  `.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op, as in 291, 296 and 298: the memberships added here can't be told
  // from ones made or edited since.
}
