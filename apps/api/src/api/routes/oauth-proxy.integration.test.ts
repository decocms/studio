/**
 * MCP OAuth Proxy E2E Tests
 *
 * Drives the Studio OAuth proxy routes against two upstream shapes served
 * in-process: one with RFC 9728 metadata and its authorization server on
 * another origin, and one with only an OAuth `WWW-Authenticate` challenge.
 * The upstreams answer from public IP literals (TEST-NET-3), so the proxy's
 * private-address guard passes them without a DNS lookup, and `fetch` serves
 * them here instead of over the network.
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
  beforeEach,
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
// Upstream fixtures
// =============================================================================

const UPSTREAM_PREFIX = "https://203.0.113.";

const authServerMetadata = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  registration_endpoint: `${issuer}/register`,
  response_types_supported: ["code"],
});

const UPSTREAMS = [
  {
    name: "RFC 9728 metadata, auth server on another origin",
    connectionId: "conn_rfc9728",
    url: "https://203.0.113.10/mcp",
    authServer: "https://203.0.113.20",
  },
  {
    name: "OAuth challenge only, auth server at its root",
    connectionId: "conn_challenge_only",
    url: "https://203.0.113.30/mcp",
    authServer: "https://203.0.113.30",
  },
];

/** What the upstreams answer, by `METHOD url`. Anything else is a 404. */
const UPSTREAM_ROUTES: Record<string, () => Response> = {
  // Only the well-known-prefix form, so the proxy has to probe past the
  // resource-relative one.
  "GET https://203.0.113.10/.well-known/oauth-protected-resource/mcp": () =>
    Response.json({
      resource: "https://203.0.113.10/mcp",
      authorization_servers: ["https://203.0.113.20"],
    }),
  "GET https://203.0.113.20/.well-known/oauth-authorization-server": () =>
    Response.json(authServerMetadata("https://203.0.113.20")),
  "POST https://203.0.113.30/mcp": () =>
    new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
    }),
  "GET https://203.0.113.30/.well-known/oauth-authorization-server": () =>
    Response.json(authServerMetadata("https://203.0.113.30")),
};

/** Every request the proxy sent upstream, as `METHOD url`. */
const upstreamCalls: string[] = [];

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

describe("MCP OAuth Proxy E2E", () => {
  beforeAll(async () => {
    // Restore all mocks in case other tests mocked global.fetch
    mock.restore();

    const realFetch = globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (!url.startsWith(UPSTREAM_PREFIX)) return realFetch(input, init);
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          upstreamCalls.push(`${method} ${url}`);
          const route = UPSTREAM_ROUTES[`${method} ${url}`];
          return route ? route() : new Response("Not found", { status: 404 });
        },
        { preconnect: realFetch.preconnect },
      ),
    );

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
        referenceId: "test-user-id",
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

    for (const upstream of UPSTREAMS) {
      await database.db
        .insertInto("connections")
        .values({
          id: upstream.connectionId,
          organization_id: orgId,
          created_by: "test_user",
          title: upstream.name,
          connection_type: "HTTP",
          connection_url: upstream.url,
          status: "active",
          pinned: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
    }
  });

  beforeEach(() => {
    upstreamCalls.length = 0;
  });

  afterAll(async () => {
    mock.restore();
    await closeTestPgDatabase(database);
  });

  // ===========================================================================
  // Step 1: Protected Resource Metadata Discovery
  // ===========================================================================

  describe("Protected Resource Metadata", () => {
    for (const upstream of UPSTREAMS) {
      test(`${upstream.name} - discovery and URL rewriting`, async () => {
        const { connectionId } = upstream;
        const res = await app.request(
          `/.well-known/oauth-protected-resource/mcp/${connectionId}`,
        );
        expect(res.status).toBe(200);

        const metadata: ProtectedResourceMetadata = await res.json();
        expect(metadata.resource).toBe(`http://localhost/mcp/${connectionId}`);
        expect(metadata.authorization_servers).toEqual([
          `http://localhost/oauth-proxy/${connectionId}`,
        ]);
      });
    }
  });

  // ===========================================================================
  // Step 2: Authorization Server Metadata Discovery
  // ===========================================================================

  describe("Auth Server Metadata", () => {
    for (const upstream of UPSTREAMS) {
      test(`${upstream.name} - discovery and endpoint rewriting`, async () => {
        const { connectionId } = upstream;
        const res = await app.request(
          `/.well-known/oauth-authorization-server/oauth-proxy/${connectionId}`,
        );
        expect(res.status).toBe(200);

        const metadata: AuthServerMetadata = await res.json();
        const proxyBase = `http://localhost/api/org_test/oauth-proxy/${connectionId}`;
        expect(metadata.authorization_endpoint).toBe(`${proxyBase}/authorize`);
        expect(metadata.token_endpoint).toBe(`${proxyBase}/token`);
        expect(metadata.registration_endpoint).toBe(`${proxyBase}/register`);
        expect(upstreamCalls).toContain(
          `GET ${upstream.authServer}/.well-known/oauth-authorization-server`,
        );
      });
    }
  });

  // ===========================================================================
  // Step 3: Authorize Endpoint (must redirect, not proxy HTML)
  // ===========================================================================

  describe("Authorize Endpoint", () => {
    for (const upstream of UPSTREAMS) {
      test(`${upstream.name} - must redirect, not proxy HTML`, async () => {
        const { connectionId } = upstream;
        const res = await app.request(
          `/oauth-proxy/${connectionId}/authorize?response_type=code&client_id=test&state=test`,
          { redirect: "manual" },
        );
        expect(res.status).toBe(302);
        const contentType = res.headers.get("content-type") || "";
        expect(contentType.includes("text/html")).toBe(false);

        // The browser goes to the origin's authorize endpoint; the proxy
        // never fetches that page itself.
        const location = new URL(res.headers.get("location")!);
        expect(`${location.origin}${location.pathname}`).toBe(
          `${upstream.authServer}/authorize`,
        );
        expect(location.searchParams.get("state")).toBe("test");
        expect(upstreamCalls.some((call) => call.endsWith("/authorize"))).toBe(
          false,
        );
      });
    }

    for (const upstream of UPSTREAMS) {
      test(`${upstream.name} - must rewrite resource param to origin URL`, async () => {
        const { connectionId } = upstream;
        // Pass a proxy resource URL - this is what clients send
        const proxyResourceUrl = `http://localhost/mcp/${connectionId}`;
        const res = await app.request(
          `/oauth-proxy/${connectionId}/authorize?response_type=code&client_id=test&state=test&resource=${encodeURIComponent(proxyResourceUrl)}`,
          { redirect: "manual" },
        );
        expect(res.status).toBe(302);

        // Auth servers such as Supabase validate the resource against their
        // own MCP endpoint, so it must be the origin URL, not the proxy's.
        const location = new URL(res.headers.get("location")!);
        expect(location.searchParams.get("resource")).toBe(upstream.url);
      });
    }
  });

  // Pre-registered OAuth clients — for providers that 403 their own DCR.
  describe("Register Endpoint", () => {
    test("returns the connection's pre-registered client to members only", async () => {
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

      // The mocked API key belongs to a user who is not a member yet, so it
      // opens nothing.
      const apiKey = { Authorization: "Bearer test-api-key" };
      expect((await register(apiKey)).status).toBe(401);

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
        client_secret: "static-client-secret",
        client_secret_expires_at: 0,
      });
    });
  });
});
