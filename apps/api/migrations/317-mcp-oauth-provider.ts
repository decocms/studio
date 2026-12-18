/**
 * Better Auth 1.7 removed the `mcp()` OAuth plugin; Studio now runs
 * `@better-auth/oauth-provider` (src/auth/mcp-oauth.ts). The provider's tables
 * come from the Better Auth migration, which runs before this one. This
 * copies what the old plugin stored into them, so MCP clients and CLIs
 * connected before the upgrade keep working without logging in again:
 *
 * - clients: `oauthApplication` → `oauthClient`. Secrets are stored the way
 *   the provider stores them (base64url SHA-256, no padding). Every client
 *   may refresh, as before; `application_type` is `native` when a redirect
 *   URI isn't plain HTTPS on a public host (loopback, app schemes).
 * - tokens: the old plugin kept an access token and a refresh token in one
 *   `oauthAccessToken` row. Live refresh tokens go to `oauthRefreshToken` and
 *   live access tokens to `oauth2AccessToken`, hashed like the provider's.
 *   Refresh tokens get `offline_access`, which the provider requires to issue
 *   the next one; the old plugin always issued it.
 * - consents: `oauthConsent` → `oauth2Consent`, with `offline_access` added,
 *   since every authorization request now asks for it
 *   (src/api/routes/mcp-oauth-compat.ts).
 *
 * It also gives an `apikey` table Better Auth 1.7 created fresh what older
 * ones have: a default for `configId` and the foreign key from `userId` to
 * the user (`defaultApiKeyConfigId`, `apiKeyUserForeignKey`).
 *
 * The old tables stay as they are: the previous release reads them during
 * the deploy and after a rollback. A database that never had them (a fresh
 * install) gets them empty, for the same reason. A later release drops them.
 *
 * Tokens the previous release issues after this runs (while old pods still
 * serve) are not copied; those clients sign in again.
 */

import { type Kysely, sql } from "kysely";

async function tableExists(db: Kysely<unknown>, name: string) {
  const { rows } = await sql<{ exists: boolean }>`
    SELECT to_regclass(${`public."${name}"`}::text) IS NOT NULL AS "exists"
  `.execute(db);
  return rows[0]?.exists === true;
}

/** The old plugin's tables, as Better Auth 1.4 created them. */
async function ensureLegacyTables(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS "oauthApplication" (
      "id" text PRIMARY KEY NOT NULL,
      "name" text NOT NULL,
      "icon" text,
      "metadata" text,
      "clientId" text NOT NULL UNIQUE,
      "clientSecret" text,
      "redirectUrls" text NOT NULL,
      "type" text NOT NULL,
      "disabled" boolean,
      "userId" text REFERENCES "user" ("id") ON DELETE CASCADE,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS "oauthAccessToken" (
      "id" text PRIMARY KEY NOT NULL,
      "accessToken" text NOT NULL UNIQUE,
      "refreshToken" text NOT NULL UNIQUE,
      "accessTokenExpiresAt" timestamptz NOT NULL,
      "refreshTokenExpiresAt" timestamptz NOT NULL,
      "clientId" text NOT NULL
        REFERENCES "oauthApplication" ("clientId") ON DELETE CASCADE,
      "userId" text REFERENCES "user" ("id") ON DELETE CASCADE,
      "scopes" text NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL
    )
  `.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS "oauthConsent" (
      "id" text PRIMARY KEY NOT NULL,
      "clientId" text NOT NULL
        REFERENCES "oauthApplication" ("clientId") ON DELETE CASCADE,
      "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
      "scopes" text NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL,
      "consentGiven" boolean NOT NULL
    )
  `.execute(db);
  for (const [table, column] of [
    ["oauthApplication", "userId"],
    ["oauthAccessToken", "clientId"],
    ["oauthAccessToken", "userId"],
    ["oauthConsent", "clientId"],
    ["oauthConsent", "userId"],
  ] as const) {
    await sql`
      CREATE INDEX IF NOT EXISTS ${sql.id(`${table}_${column}_idx`)}
        ON ${sql.table(table)} (${sql.ref(column)})
    `.execute(db);
  }
}

/** The provider's stored form of a secret or token. */
const hashed = (column: string) =>
  sql`translate(rtrim(encode(sha256(convert_to(${sql.ref(column)}, 'UTF8')), 'base64'), '='), '+/', '-_')`;

/** A space-separated scope string as a JSON array, plus `offline_access`. */
const scopesWithOfflineAccess = (column: string) => sql`
  (SELECT jsonb_agg(DISTINCT s)
     FROM unnest(string_to_array(coalesce(${sql.ref(column)}, ''), ' ')
       || ARRAY['offline_access']) AS s
    WHERE s <> '')
`;

/**
 * `apikey."configId"` (Better Auth 1.5+) is NOT NULL with a default of
 * 'default' in Better Auth's schema, but the database only gets that default
 * when the column is added to an existing table. On a table Better Auth
 * creates fresh it has none, and inserts that don't name it fail: the
 * previous release's (after a rollback) and Studio's raw SQL.
 */
async function defaultApiKeyConfigId(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'apikey'
      AND column_name = 'configId'
  `.execute(db);
  if (!rows[0]?.n) return;
  await sql`
    ALTER TABLE "apikey" ALTER COLUMN "configId" SET DEFAULT 'default'
  `.execute(db);
}

/**
 * Since 1.5 the API key's owner (`referenceId`, our `userId` column) carries no
 * foreign key, so a table Better Auth creates fresh has none, while every
 * database created before has `apikey."userId"` → `user.id` ON DELETE
 * CASCADE. Keys must go with their user, and the channel-account takeover
 * finds a user's rows through these foreign keys.
 */
async function apiKeyUserForeignKey(db: Kysely<unknown>): Promise<void> {
  if (!(await tableExists(db, "apikey")) || !(await tableExists(db, "user"))) {
    return;
  }
  const { rows } = await sql<{ n: number }>`
    SELECT count(*)::int AS n
    FROM pg_constraint k
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
    WHERE k.conrelid = 'public.apikey'::regclass
      AND k.contype = 'f'
      AND a.attname = 'userId'
  `.execute(db);
  if (rows[0]?.n) return;
  await sql`
    ALTER TABLE "apikey" ADD CONSTRAINT "apikey_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE
  `.execute(db);
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await defaultApiKeyConfigId(db);
  await apiKeyUserForeignKey(db);
  if (!(await tableExists(db, "user"))) return;
  await ensureLegacyTables(db);

  const providerTables = [
    "oauthClient",
    "oauthRefreshToken",
    "oauth2AccessToken",
    "oauth2Consent",
  ];
  for (const table of providerTables) {
    // Created by the Better Auth migration; absent only when it was skipped.
    if (!(await tableExists(db, table))) return;
  }

  await sql`
    INSERT INTO "oauthClient" (
      "id", "clientId", "clientSecret", "disabled", "userId", "createdAt",
      "updatedAt", "name", "icon", "redirectUris", "tokenEndpointAuthMethod",
      "applicationType", "grantTypes", "responseTypes",
      "clientCredentialsScopes", "metadata"
    )
    SELECT
      a."id",
      a."clientId",
      CASE
        WHEN a."type" = 'public' OR coalesce(a."clientSecret", '') = '' THEN NULL
        ELSE ${hashed("a.clientSecret")}
      END,
      coalesce(a."disabled", false),
      a."userId",
      a."createdAt",
      a."updatedAt",
      a."name",
      a."icon",
      coalesce(
        (SELECT jsonb_agg(u ORDER BY n)
           FROM unnest(string_to_array(a."redirectUrls", ','))
             WITH ORDINALITY AS r(u, n)
          WHERE u <> ''),
        '[]'::jsonb
      ),
      CASE
        WHEN a."type" = 'public' OR coalesce(a."clientSecret", '') = '' THEN 'none'
        ELSE 'client_secret_basic'
      END,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM unnest(string_to_array(a."redirectUrls", ',')) AS u
          WHERE u <> ''
            AND (u NOT ILIKE 'https://%'
              OR u ~* '^https://(localhost|127[.]0[.]0[.]1|[[]::1[]])([:/?#]|$)')
        ) THEN 'native'
        ELSE 'web'
      END,
      '["authorization_code", "refresh_token"]'::jsonb,
      '["code"]'::jsonb,
      '[]'::jsonb,
      jsonb_build_object('migratedFrom', 'oauthApplication')
    FROM "oauthApplication" a
    ON CONFLICT DO NOTHING
  `.execute(db);

  await sql`
    INSERT INTO "oauthRefreshToken" (
      "id", "token", "clientId", "userId", "scopes", "expiresAt", "createdAt"
    )
    SELECT
      t."id",
      ${hashed("t.refreshToken")},
      t."clientId",
      t."userId",
      ${scopesWithOfflineAccess("t.scopes")},
      t."refreshTokenExpiresAt",
      t."createdAt"
    FROM "oauthAccessToken" t
    JOIN "oauthClient" c ON c."clientId" = t."clientId"
    WHERE t."userId" IS NOT NULL
      AND coalesce(t."refreshToken", '') <> ''
      AND t."refreshTokenExpiresAt" > now()
    ON CONFLICT DO NOTHING
  `.execute(db);

  await sql`
    INSERT INTO "oauth2AccessToken" (
      "id", "token", "clientId", "userId", "scopes", "expiresAt", "createdAt"
    )
    SELECT
      t."id",
      ${hashed("t.accessToken")},
      t."clientId",
      t."userId",
      coalesce(
        (SELECT jsonb_agg(s)
           FROM unnest(string_to_array(coalesce(t."scopes", ''), ' ')) AS s
          WHERE s <> ''),
        '[]'::jsonb
      ),
      t."accessTokenExpiresAt",
      t."createdAt"
    FROM "oauthAccessToken" t
    JOIN "oauthClient" c ON c."clientId" = t."clientId"
    WHERE t."userId" IS NOT NULL
      AND coalesce(t."accessToken", '') <> ''
      AND t."accessTokenExpiresAt" > now()
    ON CONFLICT DO NOTHING
  `.execute(db);

  await sql`
    INSERT INTO "oauth2Consent" (
      "id", "clientId", "userId", "scopes", "createdAt", "updatedAt"
    )
    SELECT
      g."id",
      g."clientId",
      g."userId",
      ${scopesWithOfflineAccess("g.scopes")},
      g."createdAt",
      g."updatedAt"
    FROM "oauthConsent" g
    JOIN "oauthClient" c ON c."clientId" = g."clientId"
    WHERE g."consentGiven" AND g."userId" IS NOT NULL
    ON CONFLICT DO NOTHING
  `.execute(db);
}

/** Removes the copies; the old tables were never changed. */
export async function down(db: Kysely<unknown>): Promise<void> {
  for (const [target, source] of [
    ["oauth2Consent", "oauthConsent"],
    ["oauth2AccessToken", "oauthAccessToken"],
    ["oauthRefreshToken", "oauthAccessToken"],
    ["oauthClient", "oauthApplication"],
  ] as const) {
    if (!(await tableExists(db, target)) || !(await tableExists(db, source))) {
      continue;
    }
    await sql`
      DELETE FROM ${sql.table(target)}
      WHERE "id" IN (SELECT "id" FROM ${sql.table(source)})
    `.execute(db);
  }
}
