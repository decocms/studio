/**
 * MCP OAuth Proxy E2E Tests
 *
 * Tests the Studio OAuth proxy against real MCP servers.
 * All servers in mcp-test-servers.json must pass all tests.
 *
 * Run with: bun test oauth-proxy.e2e.test.ts
 */

// CredentialVault requires a valid 32-byte base64 ENCRYPTION_KEY.
// Must be set before any import triggers getSettings(), which freezes
// the settings singleton on first access.
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  spyOn,
  mock,
} from "bun:test";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import type { StudioDatabase } from "../../database";
import { sql } from "kysely";
import { createApp } from "../app";
import { auth } from "../../auth";
import { setGlobalSettings, getSettings } from "../../settings";

// If settings were already frozen by a prior test file without
// ENCRYPTION_KEY, re-initialize them now that the env var is set.
if (!getSettings().encryptionKey) {
  setGlobalSettings({
    ...getSettings(),
    encryptionKey: process.env.ENCRYPTION_KEY!,
  });
}

// =============================================================================
// Test Data
// =============================================================================

/** Timeout for tests that make real HTTP requests to external servers */
const E2E_TIMEOUT = 15_000;

/**
 * Issuer discovery and auth-server discovery run in sequence. Each can spend
 * three 4s attempts plus 450ms retry backoff before returning an upstream error.
 */
const AUTH_SERVER_METADATA_TIMEOUT = 30_000;

/**
 * These tests proxy metadata / authorize redirects from LIVE third-party MCP
 * servers, so a server being slow or down makes the proxy report a gateway
 * error. That's the proxy correctly handling a bad upstream — not a regression —
 * and it must not red the merge gate on a third-party outage. We skip that
 * server's contract assertions (with a loud warning) when:
 *   - the proxy returns 502/504 (upstream unreachable / gateway timeout), or
 *   - the proxy returns 500 whose body is a gateway-timeout message — the shape
 *     the proxy emits when an upstream accepts the connection then hangs (e.g.
 *     Supabase's authorize endpoint intermittently stalls ~12s).
 * Every reachable server is still fully asserted, and any other status flows
 * through to the real expectations below, so a proxy bug is never masked: a
 * genuine 500 from a logic error won't carry a "timed out" message. (None of
 * these tests ever expects a 502/504 or a timeout.)
 */
async function skipIfUpstreamUnreachable(
  res: Response,
  serverName: string,
): Promise<boolean> {
  // Read a clone so the original body stays intact for callers that parse it.
  // Beyond timeouts, a decommissioned upstream (dead DNS, refused connection)
  // surfaces as a 500 whose body carries the connection error — still
  // connection-shaped, never the shape of a proxy logic bug, so skipping it
  // keeps the "a genuine 500 is never masked" line intact.
  const isUpstreamTimeout =
    res.status === 500 &&
    /timed out|timeout|fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|unreachable/i.test(
      await res
        .clone()
        .text()
        .catch(() => ""),
    );
  if (res.status === 502 || res.status === 504 || isUpstreamTimeout) {
    console.warn(
      `[oauth-proxy.e2e] ${serverName}: upstream unreachable/timed out (HTTP ${res.status}) — skipping contract assertions for this server`,
    );
    return true;
  }
  return false;
}

/**
 * The proxy pins each authorization under its PKCE challenge and never
 * re-pins one, so each authorize test per connection uses its own.
 */
const PKCE_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const PKCE_CHALLENGE_2 = "dBjftJeZ4CVP-mJ92K9qGEhs7f0Y4ZM7Mw6t7mMDw9w";

/** MCP servers that support OAuth - all should pass OAuth discovery tests */
const MCP_SERVERS = [
  { url: "https://mcp.stripe.com/", name: "Stripe" },
  { url: "https://mcp.notion.com/mcp", name: "Notion" },
  { url: "https://api.githubcopilot.com/mcp/", name: "GitHub Copilot" },
  { url: "https://mcp.vercel.com", name: "Vercel" },
  { url: "https://mcp.prisma.io/mcp", name: "Prisma" },
  { url: "https://mcp.supabase.com/mcp", name: "Supabase" },
  { url: "https://api.grain.com/_/mcp", name: "Grain" },
  { url: "https://mcp.postman.com/mcp", name: "Postman" },
];

/** MCP servers that DON'T support OAuth - should return 401 without WWW-Authenticate */
const NO_OAUTH_SERVERS: { url: string; name: string }[] = [];

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
}

interface AuthServerMetadata {
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
}

// =============================================================================
// Test Setup
// =============================================================================

let database: StudioDatabase;
let app: Awaited<ReturnType<typeof createApp>>;
const connectionMap = new Map<string, string>();

describe("MCP OAuth Proxy E2E", () => {
  beforeAll(async () => {
    // Restore all mocks in case other tests mocked global.fetch
    mock.restore();

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    app = await createApp({ database, disableNats: true });

    const orgId = "org_test";

    // Mock auth to allow authenticated requests
    spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: true,
      error: null,
      key: {
        id: "test-key-id",
        name: "Test API Key",
        userId: "test-user-id",
        permissions: { self: ["COLLECTION_CONNECTIONS_LIST"] },
        metadata: {
          organization: {
            id: orgId,
            slug: "test-org",
            name: "Test Organization",
          },
        },
      },
    } as never);

    // Create a connection for each MCP server (OAuth-supporting)
    for (const server of MCP_SERVERS) {
      const connectionId = `conn_${server.name.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
      connectionMap.set(server.url, connectionId);

      await database.db
        .insertInto("connections")
        .values({
          id: connectionId,
          organization_id: orgId,
          created_by: "test_user",
          title: server.name,
          connection_type: "HTTP",
          connection_url: server.url,
          status: "active",
          pinned: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
    }

    // Create connections for non-OAuth servers
    for (const server of NO_OAUTH_SERVERS) {
      const connectionId = `conn_${server.name.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
      connectionMap.set(server.url, connectionId);

      await database.db
        .insertInto("connections")
        .values({
          id: connectionId,
          organization_id: orgId,
          created_by: "test_user",
          title: server.name,
          connection_type: "HTTP",
          connection_url: server.url,
          status: "active",
          pinned: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  // ===========================================================================
  // Step 1: Protected Resource Metadata Discovery
  // ===========================================================================

  describe("Protected Resource Metadata", () => {
    for (const server of MCP_SERVERS) {
      test(
        `${server.name} - discovery and URL rewriting`,
        async () => {
          const connectionId = connectionMap.get(server.url)!;
          const res = await app.request(
            `/.well-known/oauth-protected-resource/mcp/${connectionId}`,
          );
          if (await skipIfUpstreamUnreachable(res, server.name)) return;

          expect(res.status).toBe(200);

          const metadata: ProtectedResourceMetadata = await res.json();

          // Must have authorization_servers pointing to our proxy
          expect(metadata.authorization_servers).toBeDefined();
          expect(metadata.authorization_servers!.length).toBeGreaterThan(0);

          const authServer = metadata.authorization_servers![0];
          expect(authServer).toContain(`oauth-proxy/${connectionId}`);
        },
        E2E_TIMEOUT,
      );
    }
  });

  // ===========================================================================
  // Step 2: Authorization Server Metadata Discovery
  // ===========================================================================

  describe("Auth Server Metadata", () => {
    for (const server of MCP_SERVERS) {
      test(
        `${server.name} - discovery and endpoint rewriting`,
        async () => {
          const connectionId = connectionMap.get(server.url)!;
          const res = await app.request(
            `/.well-known/oauth-authorization-server/oauth-proxy/${connectionId}`,
          );
          if (await skipIfUpstreamUnreachable(res, server.name)) return;

          expect(res.status).toBe(200);

          const metadata: AuthServerMetadata = await res.json();

          // Must have key OAuth endpoints
          expect(metadata.authorization_endpoint).toBeDefined();
          expect(metadata.token_endpoint).toBeDefined();

          // Endpoints must be rewritten to point to our proxy
          expect(metadata.authorization_endpoint).toContain(
            `oauth-proxy/${connectionId}`,
          );
          expect(metadata.token_endpoint).toContain(
            `oauth-proxy/${connectionId}`,
          );
        },
        AUTH_SERVER_METADATA_TIMEOUT,
      );
    }
  });

  // ===========================================================================
  // Step 3: Authorize Endpoint (must redirect, not proxy HTML)
  // ===========================================================================

  describe("Authorize Endpoint", () => {
    for (const server of MCP_SERVERS) {
      test(
        `${server.name} - must redirect, not proxy HTML`,
        async () => {
          const connectionId = connectionMap.get(server.url)!;
          const res = await app.request(
            `/oauth-proxy/${connectionId}/authorize?response_type=code&client_id=test&state=test&code_challenge=${PKCE_CHALLENGE}&code_challenge_method=S256`,
            { redirect: "manual" },
          );
          if (await skipIfUpstreamUnreachable(res, server.name)) return;

          // Must be a redirect (302)
          expect(res.status).toBe(302);

          // Must NOT return HTML (that was the Vercel bug)
          const contentType = res.headers.get("content-type") || "";
          expect(contentType.includes("text/html")).toBe(false);

          // Location header must point to origin's authorize endpoint
          const location = res.headers.get("location");
          expect(location).toBeDefined();
          expect(location).not.toContain("oauth-proxy"); // Should be origin URL
        },
        E2E_TIMEOUT,
      );
    }

    for (const server of MCP_SERVERS) {
      test(
        `${server.name} - must rewrite resource param to origin URL`,
        async () => {
          const connectionId = connectionMap.get(server.url)!;
          // Pass a proxy resource URL - this is what clients send
          const proxyResourceUrl = `http://localhost/mcp/${connectionId}`;
          const res = await app.request(
            `/oauth-proxy/${connectionId}/authorize?response_type=code&client_id=test&state=test&resource=${encodeURIComponent(proxyResourceUrl)}&code_challenge=${PKCE_CHALLENGE_2}&code_challenge_method=S256`,
            { redirect: "manual" },
          );
          if (await skipIfUpstreamUnreachable(res, server.name)) return;

          expect(res.status).toBe(302);

          const location = res.headers.get("location");
          expect(location).toBeDefined();

          // Parse the redirect URL and check the resource param
          const redirectUrl = new URL(location!);
          const resourceParam = redirectUrl.searchParams.get("resource");

          // Resource param MUST be rewritten to the origin server URL, not our proxy
          // This is critical for auth servers like Supabase that validate the resource
          expect(resourceParam).toBeDefined();
          expect(resourceParam).toBe(server.url);
          expect(resourceParam).not.toContain("oauth-proxy");
          expect(resourceParam).not.toContain(connectionId);
        },
        E2E_TIMEOUT,
      );
    }
  });

  // Pre-registered OAuth clients — for providers that 403 their own DCR.
  describe("Register Endpoint", () => {
    test("returns the pre-registered client id, never its secret, to members only", async () => {
      const connectionId = "conn_preregistered_oauth";
      await database.db
        .insertInto("connections")
        .values({
          id: connectionId,
          organization_id: "org_test",
          created_by: "test_user",
          title: "Pre-registered OAuth",
          connection_type: "HTTP",
          // Unreachable on purpose: a short-circuit that still dials would fail.
          connection_url: "https://mcp.invalid.example/mcp",
          oauth_config: JSON.stringify({
            authorizationEndpoint: "https://auth.example/authorize",
            tokenEndpoint: "https://auth.example/token",
            clientId: "static-client-id",
            clientSecret: "static-client-secret",
            scopes: ["mcp:connect"],
            grantType: "authorization_code",
          }),
          status: "active",
          pinned: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();

      const register = (headers: Record<string, string>) =>
        app.request(`/oauth-proxy/${connectionId}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({
            client_name: "probe",
            redirect_uris: ["https://studio.example/oauth/callback"],
          }),
        });

      // No session or key: the proxy mounts accept anonymous callers.
      expect((await register({})).status).toBe(401);

      // The mocked API key belongs to a user who is not a member yet.
      const apiKey = { Authorization: "Bearer test-api-key" };
      expect((await register(apiKey)).status).toBe(403);

      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES ('test-user-id', 'test-user-id@test.com', false, 'Test user', ${now}, ${now})
        ON CONFLICT (id) DO NOTHING
      `.execute(database.db);
      await database.db
        .insertInto("member")
        .values({
          id: "member_oauth_proxy_register",
          organizationId: "org_test",
          userId: "test-user-id",
          role: "member",
          createdAt: now,
        })
        .execute();

      const res = await register(apiKey);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        client_name: "probe",
        redirect_uris: ["https://studio.example/oauth/callback"],
        client_id: "static-client-id",
        token_endpoint_auth_method: "none",
      });
    });

    // ElevenLabs has no registration endpoint and advertises client ID
    // metadata documents, so both rewrites below come from the connection's
    // hand-registered client.
    test(
      "advertises /register for a pre-registered client when the origin has none",
      async () => {
        const connectionId = "conn_preregistered_no_dcr";
        await database.db
          .insertInto("connections")
          .values({
            id: connectionId,
            organization_id: "org_test",
            created_by: "test_user",
            title: "Pre-registered, no DCR",
            connection_type: "HTTP",
            connection_url: "https://api.elevenlabs.io/v1/mcp",
            oauth_config: JSON.stringify({
              authorizationEndpoint: "https://auth.example/authorize",
              tokenEndpoint: "https://auth.example/token",
              clientId: "static-client-id",
              scopes: [],
              grantType: "authorization_code",
            }),
            status: "active",
            pinned: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .execute();

        const res = await app.request(
          `/.well-known/oauth-authorization-server/oauth-proxy/${connectionId}`,
        );
        if (await skipIfUpstreamUnreachable(res, "ElevenLabs")) return;

        expect(res.status).toBe(200);
        const metadata = (await res.json()) as AuthServerMetadata & {
          client_id_metadata_document_supported?: boolean;
        };
        expect(metadata.registration_endpoint).toEndWith(
          `/oauth-proxy/${connectionId}/register`,
        );
        expect(metadata.client_id_metadata_document_supported).toBe(false);
      },
      AUTH_SERVER_METADATA_TIMEOUT,
    );
  });

  describe("Client ID metadata document", () => {
    test("is served without a session", async () => {
      const settings = getSettings();
      setGlobalSettings({
        ...settings,
        baseUrl: "https://studio.example.com",
        oauthClientIdMetadataDocument: true,
      });
      try {
        const res = await app.request("/api/_oauth/client-metadata.json");
        expect(res.status).toBe(200);
        expect(((await res.json()) as { client_id: string }).client_id).toBe(
          "https://studio.example.com/api/_oauth/client-metadata.json",
        );
      } finally {
        setGlobalSettings(settings);
      }
    });
  });

  // ===========================================================================
  // Servers without OAuth support - should return 401 without WWW-Authenticate
  // ===========================================================================

  describe("Non-OAuth Servers", () => {
    for (const server of NO_OAUTH_SERVERS) {
      test(
        `${server.name} - returns 401 without WWW-Authenticate`,
        async () => {
          const connectionId = connectionMap.get(server.url)!;

          // Try to access the MCP endpoint with auth - should get 401 from origin without WWW-Authenticate
          const res = await app.request(`/mcp/${connectionId}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: "Bearer test-api-key", // Triggers our mock auth
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
          });

          // Should be 401 (from origin, proxied through our system)
          expect(res.status).toBe(401);

          // Should NOT have WWW-Authenticate header (server doesn't support OAuth)
          const wwwAuth = res.headers.get("WWW-Authenticate");
          expect(wwwAuth).toBeNull();

          // Should have JSON error body
          const body = await res.json();
          expect(body.error).toBe("unauthorized");
        },
        E2E_TIMEOUT,
      );
    }
  });
});
