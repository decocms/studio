/**
 * Migration 318 copies the removed mcp() plugin's clients, live tokens and
 * consents into the OAuth provider's tables, hashed the way the provider
 * looks them up.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import { hashOAuthToken } from "../src/auth/mcp-session";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { up as up318 } from "./318-mcp-oauth-provider";

const USER = "user_1";
const HOUR = 60 * 60 * 1000;

describe("migration 318 — MCP OAuth provider", () => {
  let database: StudioDatabase;

  const app = async (
    clientId: string,
    redirectUrls: string,
    type: string,
    clientSecret = "",
  ) => {
    await sql`
      INSERT INTO "oauthApplication"
        (id, name, "clientId", "clientSecret", "redirectUrls", type, disabled, "userId", "createdAt", "updatedAt")
      VALUES (${`app_${clientId}`}, ${clientId}, ${clientId}, ${clientSecret},
        ${redirectUrls}, ${type}, false, ${USER}, now(), now())
    `.execute(database.db);
  };

  const token = async (
    id: string,
    clientId: string,
    accessExpiresIn: number,
    refreshExpiresIn: number,
  ) => {
    await sql`
      INSERT INTO "oauthAccessToken"
        (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt",
         "clientId", "userId", scopes, "createdAt", "updatedAt")
      VALUES (${id}, ${`at_${id}`}, ${`rt_${id}`},
        ${new Date(Date.now() + accessExpiresIn)}, ${new Date(Date.now() + refreshExpiresIn)},
        ${clientId}, ${USER}, 'openid profile', now(), now())
    `.execute(database.db);
  };

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("copies clients with hashed secrets, their redirect URIs and kind", async () => {
    await app("cli", "http://127.0.0.1:53682/", "public");
    await app(
      "hosted",
      "https://client.example/cb,https://client.example/cb2",
      "web",
      "s3cret",
    );
    await app(
      "cursor",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "public",
    );

    await up318(database.db as unknown as Kysely<unknown>);

    const { rows } = await sql<{
      clientId: string;
      clientSecret: string | null;
      redirectUris: string[];
      tokenEndpointAuthMethod: string;
      applicationType: string;
      grantTypes: string[];
    }>`
      SELECT "clientId", "clientSecret", "redirectUris", "tokenEndpointAuthMethod",
        "applicationType", "grantTypes"
      FROM "oauthClient" ORDER BY "clientId"
    `.execute(database.db);

    expect(rows).toEqual([
      {
        clientId: "cli",
        clientSecret: null,
        redirectUris: ["http://127.0.0.1:53682/"],
        tokenEndpointAuthMethod: "none",
        applicationType: "native",
        grantTypes: ["authorization_code", "refresh_token"],
      },
      {
        clientId: "cursor",
        clientSecret: null,
        redirectUris: ["cursor://anysphere.cursor-mcp/oauth/callback"],
        tokenEndpointAuthMethod: "none",
        applicationType: "native",
        grantTypes: ["authorization_code", "refresh_token"],
      },
      {
        clientId: "hosted",
        clientSecret: hashOAuthToken("s3cret"),
        redirectUris: [
          "https://client.example/cb",
          "https://client.example/cb2",
        ],
        tokenEndpointAuthMethod: "client_secret_basic",
        applicationType: "web",
        grantTypes: ["authorization_code", "refresh_token"],
      },
    ]);
  });

  it("copies live tokens hashed, and refresh tokens with offline_access", async () => {
    await app("cli", "http://127.0.0.1:53682/", "public");
    await token("live", "cli", HOUR, 7 * 24 * HOUR);
    await token("refresh_only", "cli", -HOUR, 24 * HOUR);
    await token("dead", "cli", -2 * HOUR, -HOUR);

    await up318(database.db as unknown as Kysely<unknown>);

    const refresh = await sql<{ token: string; scopes: string[] }>`
      SELECT token, scopes FROM "oauthRefreshToken" ORDER BY id
    `.execute(database.db);
    expect(refresh.rows.map((r) => r.token).sort()).toEqual(
      [hashOAuthToken("rt_live"), hashOAuthToken("rt_refresh_only")].sort(),
    );
    for (const row of refresh.rows) {
      expect([...row.scopes].sort()).toEqual([
        "offline_access",
        "openid",
        "profile",
      ]);
    }

    const access = await sql<{ token: string; scopes: string[] }>`
      SELECT token, scopes FROM "oauth2AccessToken"
    `.execute(database.db);
    expect(access.rows).toEqual([
      { token: hashOAuthToken("at_live"), scopes: ["openid", "profile"] },
    ]);
  });

  it("copies given consents only", async () => {
    await app("cli", "http://127.0.0.1:53682/", "public");
    for (const [id, given] of [
      ["given", true],
      ["refused", false],
    ] as const) {
      await sql`
        INSERT INTO "oauthConsent"
          (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "consentGiven")
        VALUES (${id}, 'cli', ${USER}, 'openid', now(), now(), ${given})
      `.execute(database.db);
    }

    await up318(database.db as unknown as Kysely<unknown>);

    const { rows } = await sql<{ id: string; scopes: string[] }>`
      SELECT id, scopes FROM "oauth2Consent"
    `.execute(database.db);
    expect(rows.map((r) => r.id)).toEqual(["given"]);
    expect([...rows[0]!.scopes].sort()).toEqual(["offline_access", "openid"]);
  });

  it("lets an insert that doesn't name apikey.configId through", async () => {
    await up318(database.db as unknown as Kysely<unknown>);
    const now = new Date();
    await sql`
      INSERT INTO apikey (id, key, "userId", "createdAt", "updatedAt")
      VALUES ('k_raw', 'hash-k_raw', ${USER}, ${now}, ${now})
    `.execute(database.db);
    const { rows } = await sql<{ configId: string }>`
      SELECT "configId" FROM apikey WHERE id = 'k_raw'
    `.execute(database.db);
    expect(rows[0]?.configId).toBe("default");
  });

  it("runs twice without copying anything twice", async () => {
    await app("cli", "http://127.0.0.1:53682/", "public");
    await token("live", "cli", HOUR, HOUR);
    await up318(database.db as unknown as Kysely<unknown>);
    await up318(database.db as unknown as Kysely<unknown>);
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM "oauthRefreshToken"
    `.execute(database.db);
    expect(rows[0]?.n).toBe(1);
  });
});
