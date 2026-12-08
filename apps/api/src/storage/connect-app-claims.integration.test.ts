import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import {
  CONNECT_APP_ATTEMPT_TTL_SECONDS,
  claimStatus,
  type ConnectAppAttempt,
  ConnectAppClaimStorage,
} from "./connect-app-claims";

const attempt = (nonce: string): ConnectAppAttempt => ({
  nonce,
  codeVerifier: `verifier-${nonce}`,
  clientId: "client-1",
  clientSecret: "client-secret",
  tokenEndpoint: "https://auth.example.com/token",
  redirectUri: "https://app.example.com/oauth/callback",
  resource: "https://mcp.example.com/mcp",
});

describe("ConnectAppClaimStorage", () => {
  let database: StudioDatabase;
  let claims: ConnectAppClaimStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    claims = new ConnectAppClaimStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
    );
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const now = new Date().toISOString();
    await sql`
      INSERT INTO connections (id, organization_id, created_by, title, connection_type, connection_url, status, created_at, updated_at)
      VALUES ('conn_app', 'org_test', 'user_test', 'Webflow', 'HTTP', 'https://mcp.example.com/mcp', 'active', ${now}, ${now})
    `.execute(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const open = () =>
    claims.create({
      organizationId: "org_test",
      connectionId: "conn_app",
      botName: "Dex",
      botPhone: "5511999990000",
    });

  const expire = (id: string) =>
    database.db
      .updateTable("connect_app_claims")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where("id", "=", id)
      .execute();

  it("opens a link for 15 minutes, ready until spent", async () => {
    const claim = await open();
    expect(claim.id).toMatch(/^cac_/);
    const left = claim.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(14 * 60 * 1000);
    expect(left).toBeLessThanOrEqual(15 * 60 * 1000);
    const found = await claims.find(claim.id);
    expect(found).toMatchObject({
      organizationId: "org_test",
      connectionId: "conn_app",
      botName: "Dex",
      botPhone: "5511999990000",
      usedAt: null,
    });
    expect(claimStatus(found!)).toBe("ready");
    expect(await claims.find("cac_missing")).toBeNull();
  });

  it("keeps the attempt's secrets encrypted at rest", async () => {
    const claim = await open();
    expect(await claims.beginAttempt(claim.id, "org_test", attempt("n1"))).toBe(
      true,
    );
    const row = await database.db
      .selectFrom("connect_app_claims")
      .select(["oauth_code_verifier", "oauth_client_secret", "oauth_nonce"])
      .where("id", "=", claim.id)
      .executeTakeFirstOrThrow();
    expect(row.oauth_nonce).toBe("n1");
    expect(row.oauth_code_verifier).not.toContain("verifier-n1");
    expect(row.oauth_client_secret).not.toContain("client-secret");
  });

  it("starts an attempt only on a live link of that org", async () => {
    const claim = await open();
    expect(await claims.beginAttempt(claim.id, "org_1", attempt("n1"))).toBe(
      false,
    );
    await expire(claim.id);
    expect(await claims.beginAttempt(claim.id, "org_test", attempt("n1"))).toBe(
      false,
    );
    expect(claimStatus((await claims.find(claim.id))!)).toBe("expired");
  });

  it("spends a link once, for its latest attempt only", async () => {
    const claim = await open();
    await claims.beginAttempt(claim.id, "org_test", attempt("old"));
    await claims.beginAttempt(claim.id, "org_test", attempt("new"));

    // A superseded or forged attempt spends nothing.
    expect(await claims.spend(claim.id, "old")).toBeNull();
    expect(await claims.spend(claim.id, "forged")).toBeNull();

    const [first, second] = await Promise.all([
      claims.spend(claim.id, "new"),
      claims.spend(claim.id, "new"),
    ]);
    const spent = first ?? second;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(spent?.attempt).toEqual(attempt("new"));
    expect(spent?.claim.connectionId).toBe("conn_app");

    await claims.settle(claim.id, true);
    const used = (await claims.find(claim.id))!;
    expect(claimStatus(used)).toBe("used");
    // A used link starts nothing more, even before it expires.
    expect(
      await claims.beginAttempt(claim.id, "org_test", attempt("again")),
    ).toBe(false);
    const row = await database.db
      .selectFrom("connect_app_claims")
      .select(["oauth_code_verifier", "oauth_client_secret", "oauth_nonce"])
      .where("id", "=", claim.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      oauth_code_verifier: null,
      oauth_client_secret: null,
      oauth_nonce: null,
    });
  });

  it("finishes an attempt started in time, even once the link expired", async () => {
    const claim = await open();
    await claims.beginAttempt(claim.id, "org_test", attempt("n1"));
    await expire(claim.id);
    expect(await claims.spend(claim.id, "n1")).not.toBeNull();
  });

  it("refuses an attempt that came back too late", async () => {
    const claim = await open();
    await claims.beginAttempt(claim.id, "org_test", attempt("n1"));
    await database.db
      .updateTable("connect_app_claims")
      .set({
        oauth_started_at: new Date(
          Date.now() - (CONNECT_APP_ATTEMPT_TTL_SECONDS + 1) * 1000,
        ),
      })
      .where("id", "=", claim.id)
      .execute();
    expect(await claims.spend(claim.id, "n1")).toBeNull();
  });

  it("gives the link back when the exchange failed, or the person declined", async () => {
    const claim = await open();
    await claims.beginAttempt(claim.id, "org_test", attempt("n1"));
    await claims.spend(claim.id, "n1");
    await claims.settle(claim.id, false);
    expect(claimStatus((await claims.find(claim.id))!)).toBe("ready");
    // The failed attempt can't be replayed.
    expect(await claims.spend(claim.id, "n1")).toBeNull();

    await claims.beginAttempt(claim.id, "org_test", attempt("n2"));
    await claims.abandon(claim.id, "n2");
    expect(await claims.spend(claim.id, "n2")).toBeNull();
    expect(claimStatus((await claims.find(claim.id))!)).toBe("ready");
  });

  it("goes with its connection", async () => {
    const claim = await open();
    await database.db
      .deleteFrom("connections")
      .where("id", "=", "conn_app")
      .execute();
    expect(await claims.find(claim.id)).toBeNull();
  });
});
