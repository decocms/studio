/**
 * Cross-route integration test for the org-scoped API.
 *
 * Exercises the dual-mounted routes end-to-end against a real (PGlite)
 * test database. Proves that legacy + new paths coexist correctly:
 *   - new path serves AND does NOT log deprecation
 *   - legacy path serves AND DOES log deprecation
 *   - unknown slug → 404 (from resolveOrgFromPath)
 *   - non-member → 403 (from resolveOrgFromPath)
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
  vi,
} from "bun:test";
import { sql } from "kysely";
import { auth } from "../auth";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import type { StudioDatabase } from "../database";
import * as urlSecurity from "../mcp-clients/url-security";
import { createApp } from "./app";
import { pkceS256Challenge } from "../oauth/authorization-pins";
import { CredentialVault } from "../encryption/credential-vault";
import { DownstreamTokenStorage } from "../storage/downstream-token";
import { getSettings } from "../settings";

/**
 * Create a no-op mock event bus for testing (mirrors integration.test.ts).
 */

/**
 * Build a verifyApiKey mock that returns a valid key bound to the given
 * userId + org. Lets us swap principals between tests (member vs non-member).
 */
function mockApiKey(userId: string, orgId: string, orgSlug: string) {
  vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
    valid: true,
    error: null,
    key: {
      id: "test-key-id",
      name: "Test API Key",
      userId,
      // No permissions field — we don't need RBAC for the routes under test.
      // The handlers only check that ctx.organization.id is set + a real
      // connection exists.
      permissions: undefined,
      metadata: {
        organization: { id: orgId, slug: orgSlug, name: orgSlug },
      },
    },
    // oxlint-disable-next-line no-explicit-any
  } as never);
}

/**
 * Mock the origin MCP server's OAuth discovery plus its DCR endpoint. The
 * registration endpoint may be a hostname (deco-owned host tests), so the SSRF
 * guard's DNS lookup is stubbed out; every other fetch target is mocked here.
 */
function mockDcrOrigin(
  registrationEndpoint: string,
  onRegister: (body: string) => Response,
) {
  const registerBodies: string[] = [];
  const guardSpy = vi
    .spyOn(urlSecurity, "guardAgainstPrivateUrl")
    .mockResolvedValue(null);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: "https://203.0.113.10",
        authorization_endpoint: "https://203.0.113.10/authorize",
        token_endpoint: "https://203.0.113.10/token",
        registration_endpoint: registrationEndpoint,
      });
    }
    if (url === registrationEndpoint && method === "POST") {
      const body =
        typeof init?.body === "string"
          ? init.body
          : await new Response(init?.body).text();
      registerBodies.push(body);
      return onRegister(body);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
  return {
    registerBodies,
    restore() {
      fetchSpy.mockRestore();
      guardSpy.mockRestore();
    },
  };
}

describe("org-scoped API coexistence", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let logSpy: ReturnType<typeof spyOn> | undefined;

  const postRegister = (
    body: string | Record<string, unknown>,
    contentType = "application/json",
  ) =>
    app.fetch(
      new Request(
        "http://studio.localhost/api/org_1/oauth-proxy/conn_1/register",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test-key",
            "Content-Type": contentType,
          },
          body: typeof body === "string" ? body : JSON.stringify(body),
        },
      ),
    );

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);

    // Seed a second user (NOT a member of org_1) — used by the 403 test.
    // `emailVerified` is BOOLEAN in real Postgres.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_outsider', 'outsider@test.com', false, 'Outsider', ${now}, ${now})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);

    // Seed a membership for user_1 in org_1 so resolveOrgFromPath admits us.
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem_1', 'user_1', 'org_1', 'member', ${now})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);

    // Seed a connection owned by org_1 — the route under test does
    // findById(connectionId, organizationId), so this row must exist for both
    // the legacy path (200) and the new path (200) to succeed.
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_1",
        organization_id: "org_1",
        created_by: "user_1",
        title: "Test Connection",
        connection_type: "HTTP",
        connection_url: "https://203.0.113.10",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();

    // Build the app against the seeded DB. Production deps that aren't relevant
    // here (NATS, automations, decopilot streams) are stubbed by createApp when
    // disableNats is set.
    app = await createApp({ database, disableNats: true });

    // Default principal: user_1 (member of org_1). Tests can override.
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    mockApiKey("user_1", "org_1", "org_1");

    // Spy on console.log AFTER createApp ran (createApp emits its own startup
    // logs that we don't want to assert on).
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    // `logSpy` is the LAST thing beforeEach assigns. If anything before it
    // throws (e.g. PGlite's WASM backend has intermittent migration crashes
    // on Bun 1.3.5 — see the CI runner script), this hook would crash with
    // `Cannot read property 'mockRestore' of undefined` and mask the real
    // setup failure as a misleading test failure.
    logSpy?.mockRestore();
    logSpy = undefined;
    vi.restoreAllMocks();
    if (app) {
      await app.shutdown();
    }
    if (database) {
      await closeTestPgDatabase(database);
    }
  });

  it("new path serves the route AND does NOT log deprecation", async () => {
    const res = await app.fetch(
      new Request(
        "http://test/api/org_1/connections/conn_1/oauth-token/status",
        { headers: { Authorization: "Bearer test-key" } },
      ),
    );

    expect(res.status).toBe(200);

    const deprecationCalls = logSpy.mock.calls.filter(
      (args: unknown[]) => args[0] === "deprecated route",
    );
    expect(deprecationCalls).toHaveLength(0);
  });

  it("legacy path still serves AND DOES log deprecation", async () => {
    const res = await app.fetch(
      new Request("http://test/api/connections/conn_1/oauth-token/status", {
        headers: {
          Authorization: "Bearer test-key",
          // x-org-id is redundant when the API key carries org metadata, but
          // we send it to mirror the documented legacy contract.
          "x-org-id": "org_1",
        },
      }),
    );

    expect(res.status).toBe(200);

    const deprecationCalls = logSpy.mock.calls.filter(
      (args: unknown[]) => args[0] === "deprecated route",
    );
    expect(deprecationCalls.length).toBeGreaterThan(0);
  });

  // Routing assertions for unknown-slug (404) and non-member-principal
  // (403) migrated to packages/e2e/tests/org-scoped-routing.spec.ts —
  // they're exercised through real Better Auth sessions there.
  // Deprecation-log assertions remain above (Playwright can't capture
  // dev-server stdout).

  it("serves Better Auth metadata for the org-scoped self MCP aliases", async () => {
    const paths = [
      "/api/org_1/mcp/self/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/org_1/mcp/self",
    ];

    for (const path of paths) {
      const res = await app.fetch(
        new Request(`http://studio.localhost${path}`),
      );

      expect(res.status, path).toBe(200);
      const body = (await res.json()) as {
        resource: string;
        authorization_servers?: string[];
      };
      expect(body.resource, path).toBe(
        "http://studio.localhost/api/org_1/mcp/self",
      );
      expect(body.authorization_servers?.length, path).toBeGreaterThan(0);
    }
  });

  it("corrects the scheme on protected-resource metadata for virtual MCP connections", async () => {
    // "test" is a non-local host, so the response must come back https.
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_virtual",
        organization_id: "org_1",
        created_by: "user_1",
        title: "Test Virtual Connection",
        connection_type: "VIRTUAL",
        connection_url: "virtual://vmcp_1",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();

    const res = await app.fetch(
      new Request(
        "http://test/api/org_1/mcp/conn_virtual/.well-known/oauth-protected-resource",
      ),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string };
    expect(body.resource).toBe("https://test/api/org_1/mcp/conn_virtual");
  });

  it("rejects an API key whose organization differs from the URL org", async () => {
    mockApiKey("user_1", "org_2", "org_2");

    const res = await app.fetch(
      new Request("http://test/api/org_1/mcp/self", {
        method: "POST",
        headers: { Authorization: "Bearer test-key" },
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "forbidden: API key is scoped to another organization",
    });
  });

  it("well-known prefix discovery for org-scoped MCP resolves the right org", async () => {
    // The MCP SDK probes /.well-known/oauth-protected-resource{resource-path}
    // (RFC 9728 Format 2 / Smithery-style) to discover OAuth metadata. With
    // org-scoped server URLs the probe path is
    // /.well-known/oauth-protected-resource/api/:org/mcp/:connectionId — this
    // path lives at the *root* (the well-known prefix is anchored there), not
    // under the /api/:org sub-app. Without a top-level mount the SDK gets a
    // 404 here and falls back to treating the studio root as the auth server,
    // breaking every OAuth-gated MCP (GitHub import-from-repo, Cursor, etc.).

    // Mock the origin: well-known endpoints 404, but the initialize probe
    // returns a Bearer challenge with resource_metadata so checkOriginSupports
    // OAuth resolves true. The handler then synthesizes metadata pointing at
    // our proxy — and crucially MUST use the org-scoped /api/:org/... path
    // (not the legacy /mcp/:id shape) for both `resource` and
    // `authorization_servers`, otherwise the SDK's resource-allowed check
    // fails.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      _input,
      init,
    ) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        // Origin's MCP `initialize` probe — return an OAuth 401.
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer realm="origin", resource_metadata="https://203.0.113.10/.well-known/oauth-protected-resource"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);

    // Use a localhost-shaped host so the handler's `fixProtocol` keeps the
    // http scheme (it forces https for non-localhost hosts).
    const reqHost = "http://studio.localhost";
    try {
      const res = await app.fetch(
        new Request(
          `${reqHost}/.well-known/oauth-protected-resource/api/org_1/mcp/conn_1`,
        ),
      );

      // Route must exist (was 404 before the fix — no route was mounted for
      // this URL shape outside the /api/:org sub-app).
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      // Synthetic metadata MUST use the org-scoped /api/:org/... path for
      // `resource` so resourceUrlFromServerUrl(serverUrl) matches
      // resourceMetadata.resource (the SDK's checkResourceAllowed check);
      // otherwise OAuth fails with "Protected resource ... does not match
      // expected ...".
      expect(body.resource).toBe(`${reqHost}/api/org_1/mcp/conn_1`);
      // The auth-server URL stays on the legacy `/oauth-proxy/:id` path so
      // the SDK's RFC 8414 discovery hits the dedicated auth-server metadata
      // handler (which proxies the origin's metadata) instead of falling
      // through to Better Auth's catch-all — that path returns Better Auth's
      // MCP gateway endpoints and DCR ends with `invalid_client`.
      expect(body.authorization_servers[0]).toBe(
        `${reqHost}/oauth-proxy/conn_1`,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("well-known prefix discovery uses the path slug", async () => {
    // Regression for #3272 fallout: multi-org users hitting another org's
    // URL would 404 here because the handler resolved `orgSlug` as
    // `ctx.organization?.slug ?? c.req.param("org")`. The well-known prefix
    // route is mounted at the URL root (outside `/api/:org`), so
    // `resolveOrgFromPath` doesn't run. The path parameter must therefore be
    // selected before any context fallback — `c.req.param("org") ??
    // ctx.organization?.slug` — or the connection lookup loses its tenant.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      _input,
      init,
    ) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer realm="origin", resource_metadata="https://203.0.113.10/.well-known/oauth-protected-resource"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);

    try {
      const res = await app.fetch(
        new Request(
          "http://studio.localhost/.well-known/oauth-protected-resource/api/org_1/mcp/conn_1",
        ),
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as { resource: string };
      expect(body.resource).toBe(
        "http://studio.localhost/api/org_1/mcp/conn_1",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("well-known prefix discovery 404s when :org doesn't match the connection's org", async () => {
    // The synthesized PRM URL embeds :org as part of the resource path, so
    // the handler MUST refuse to vouch for (org, connection) tuples that
    // don't match — otherwise an attacker could probe a victim's connection
    // ID under their own org slug and get a credible-looking metadata
    // document. We don't distinguish "unknown org" from "cross-org" in the
    // response so we don't leak which slugs exist.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }) as never);

    try {
      // Cross-org: org_456 exists (seeded by seedCommonTestPgFixtures) but
      // conn_1 belongs to org_1.
      const crossOrg = await app.fetch(
        new Request(
          "http://studio.localhost/.well-known/oauth-protected-resource/api/org_456/mcp/conn_1",
        ),
      );
      expect(crossOrg.status).toBe(404);

      // Unknown slug: same response shape as cross-org.
      const unknownSlug = await app.fetch(
        new Request(
          "http://studio.localhost/.well-known/oauth-protected-resource/api/does-not-exist/mcp/conn_1",
        ),
      );
      expect(unknownSlug.status).toBe(404);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("auth-server metadata advertises org-scoped OAuth endpoint URLs", async () => {
    // Regression for the popup-not-opening bug: the AS metadata route lives at
    // the legacy global path (kept stable for SDK cache + Better Auth catch-all
    // reasons), but the OAuth endpoint URLs *inside* must point at the
    // canonical `/api/:org/oauth-proxy/...` mount. Otherwise DCR
    // (POST /register) lands on the legacy mount, where `ctx.organization`
    // falls back to the session's `activeOrganizationId` and silently 404s
    // multi-org users whose active session org doesn't match the connection's.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("oauth-protected-resource")) {
        return new Response(
          JSON.stringify({
            resource: "https://203.0.113.10",
            authorization_servers: ["https://203.0.113.10"],
          }),
          { status: 200 },
        );
      }
      if (url.includes("oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            issuer: "https://203.0.113.10",
            authorization_endpoint: "https://203.0.113.10/authorize",
            token_endpoint: "https://203.0.113.10/token",
            registration_endpoint: "https://203.0.113.10/register",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);

    try {
      const res = await app.fetch(
        new Request(
          "http://studio.localhost/.well-known/oauth-authorization-server/oauth-proxy/conn_1",
        ),
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint: string;
      };
      expect(body.authorization_endpoint).toBe(
        "http://studio.localhost/api/org_1/oauth-proxy/conn_1/authorize",
      );
      expect(body.token_endpoint).toBe(
        "http://studio.localhost/api/org_1/oauth-proxy/conn_1/token",
      );
      expect(body.registration_endpoint).toBe(
        "http://studio.localhost/api/org_1/oauth-proxy/conn_1/register",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("DCR uses the URL org for a multi-org API-key owner", async () => {
    // The popup-not-opening bug surfaced because DCR (the SDK's
    // POST /register call right before opening the authorize popup) hit the
    // legacy `/oauth-proxy/:connectionId/*` mount and 404'd against a stale
    // tenant. With the AS metadata now pointing at `/api/:org/oauth-proxy/...`,
    // `resolveOrgFromPath` resolves the org from the URL and verifies
    // membership instead.

    // Seed user_1 into a second org. The path under test still names org_1
    // (where conn_1 lives), and the API key is explicitly bound to org_1.
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem_1_456', 'user_1', 'org_456', 'member', ${new Date().toISOString()})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);
    // The credential is scoped to org_1, even though its owner is also a
    // member of org_456. The URL's org remains the sole tenant selector.
    mockApiKey("user_1", "org_1", "org_1");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      // Origin's AS metadata exposes a registration endpoint.
      if (url.includes("oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            issuer: "https://203.0.113.10",
            authorization_endpoint: "https://203.0.113.10/authorize",
            token_endpoint: "https://203.0.113.10/token",
            registration_endpoint: "https://203.0.113.10/register",
          }),
          { status: 200 },
        );
      }
      // Origin accepts our DCR proxy.
      if (url.endsWith("/register") && method === "POST") {
        return new Response(
          JSON.stringify({ client_id: "client_xyz", client_secret: "secret" }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);

    try {
      const res = await app.fetch(
        new Request(
          "http://studio.localhost/api/org_1/oauth-proxy/conn_1/register",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer test-key",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              client_name: "test",
              redirect_uris: ["http://studio.localhost/oauth/callback"],
            }),
          },
        ),
      );

      // Pre-fix: 404 ("Connection not found") because the legacy mount's
      // cross-org check fired against the session's active org (org_456) and
      // mismatched conn_1's owning org (org_1).
      expect(res.status).not.toBe(404);
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(400);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("oauth-proxy refuses slug-spoofing on the org-scoped mount", async () => {
    // Member of both org_1 and org_456 asks for an org_1 connection under
    // org_456's slug with an org_1-bound API key. Reject the credential/path
    // mismatch before looking up or proxying the connection.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem_1_456_spoof', 'user_1', 'org_456', 'member', ${now})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);

    const res = await app.fetch(
      new Request(
        "http://studio.localhost/api/org_456/oauth-proxy/conn_1/register",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test-key",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ client_name: "test" }),
        },
      ),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "forbidden: API key is scoped to another organization",
    });
  });

  // Connection with an OAuth client so POST /register echoes creds without network.
  async function seedOAuthConnection() {
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_oauth",
        organization_id: "org_1",
        created_by: "user_1",
        title: "OAuth Connection",
        connection_type: "HTTP",
        connection_url: "https://203.0.113.10",
        status: "active",
        pinned: false,
        oauth_config: JSON.stringify({
          clientId: "client-abc",
          clientSecret: "secret-xyz",
        }),
        created_at: now,
        updated_at: now,
      })
      .execute();
  }

  it("legacy oauth-proxy mount blocks a non-member from another org's connection", async () => {
    await seedOAuthConnection();
    // Principal is authenticated but NOT a member of conn_oauth's org (org_1).
    mockApiKey("user_outsider", "org_outsider", "org_outsider");

    const res = await app.fetch(
      new Request("http://studio.localhost/oauth-proxy/conn_oauth/register", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client_name: "test" }),
      }),
    );

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain("secret-xyz");
    expect(body).not.toContain("client-abc");
  });

  it("legacy oauth-proxy mount serves a member of the connection's org", async () => {
    await seedOAuthConnection();
    // Default principal user_1 is a member of org_1 (conn_oauth's org).
    const res = await app.fetch(
      new Request("http://studio.localhost/oauth-proxy/conn_oauth/register", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client_name: "test" }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      client_id: "client-abc",
      token_endpoint_auth_method: "none",
    });
    // The secret stays on the server; the token leg adds it.
    expect(JSON.stringify(body)).not.toContain("secret-xyz");
  });

  /**
   * An origin whose metadata can change between requests, as a malicious
   * server's would. Records every token request the proxy sends out.
   */
  function serveChangingOrigin() {
    const origin = {
      issuer: "https://203.0.113.10",
      tokenEndpoint: "https://203.0.113.10/token",
    };
    const tokenRequests: { url: string; body: string }[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("oauth-authorization-server")) {
        return Response.json({
          issuer: origin.issuer,
          authorization_endpoint: "https://203.0.113.10/authorize",
          token_endpoint: origin.tokenEndpoint,
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url.endsWith("/token")) {
        tokenRequests.push({ url, body: String(init?.body) });
        return Response.json({ access_token: "at", token_type: "Bearer" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);
    return { origin, tokenRequests, fetchSpy };
  }

  const VERIFIER = "v".repeat(43);

  function authorize(headers: Record<string, string> = {}) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "client-abc",
      redirect_uri: "http://studio.localhost/oauth/callback",
      state: "s",
      code_challenge: pkceS256Challenge(VERIFIER),
      code_challenge_method: "S256",
    });
    return app.fetch(
      new Request(
        `http://studio.localhost/oauth-proxy/conn_oauth/authorize?${query}`,
        { headers, redirect: "manual" },
      ),
    );
  }

  function tokenRequest(
    grant: Record<string, string>,
    headers: Record<string, string> = {},
  ) {
    return app.fetch(
      new Request("http://studio.localhost/oauth-proxy/conn_oauth/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body: new URLSearchParams({
          client_id: "client-abc",
          ...grant,
        }).toString(),
      }),
    );
  }

  function exchange(headers: Record<string, string> = {}) {
    return tokenRequest(
      {
        grant_type: "authorization_code",
        code: "code",
        code_verifier: VERIFIER,
        redirect_uri: "http://studio.localhost/oauth/callback",
      },
      headers,
    );
  }

  const member = { Authorization: "Bearer test-key" };

  it("token leg redeems the code only at the token endpoint pinned at authorize", async () => {
    await seedOAuthConnection();
    const { origin, tokenRequests, fetchSpy } = serveChangingOrigin();
    try {
      expect((await authorize(member)).status).toBe(302);
      // The origin now names another server's token endpoint.
      origin.tokenEndpoint = "https://198.51.100.7/token";

      const res = await exchange(member);
      expect(res.status).toBe(200);
      expect(tokenRequests.map((r) => r.url)).toEqual([
        "https://203.0.113.10/token",
      ]);
      // The hand-registered secret is added server-side, where the origin
      // takes it (client_secret_post), and never returned.
      const sent = new URLSearchParams(tokenRequests[0]!.body);
      expect(sent.get("client_secret")).toBe("secret-xyz");
      expect(await res.text()).not.toContain("secret-xyz");

      // A pin is used once.
      const replay = await exchange(member);
      expect(replay.status).toBe(400);
      expect(tokenRequests).toHaveLength(1);

      // A refresh goes to the endpoint the grant was issued through.
      const refreshed = await tokenRequest(
        { grant_type: "refresh_token", refresh_token: "rt" },
        member,
      );
      expect(refreshed.status).toBe(200);
      expect(tokenRequests.map((r) => r.url)).toEqual([
        "https://203.0.113.10/token",
        "https://203.0.113.10/token",
      ]);

      // Other grants are not proxied.
      const other = await tokenRequest(
        { grant_type: "client_credentials" },
        member,
      );
      expect(other.status).toBe(400);
      expect(tokenRequests).toHaveLength(2);

      // The browser's save keeps the pinned endpoint and the secret, not a
      // fresh discovery of the switched metadata.
      const saved = await app.fetch(
        new Request(
          "http://studio.localhost/api/org_1/connections/conn_oauth/oauth-token",
          {
            method: "POST",
            headers: { ...member, "Content-Type": "application/json" },
            body: JSON.stringify({
              accessToken: "at",
              refreshToken: "rt",
              clientId: "client-abc",
              clientSecret: null,
              tokenEndpoint:
                "http://studio.localhost/api/org_1/oauth-proxy/conn_oauth/token",
            }),
          },
        ),
      );
      expect(saved.status).toBe(200);
      const vault = new CredentialVault(getSettings().encryptionKey);
      const grant = await new DownstreamTokenStorage(database.db, vault).get(
        "conn_oauth",
      );
      expect(grant?.tokenEndpoint).toBe("https://203.0.113.10/token");
      expect(grant?.clientSecret).toBe("secret-xyz");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  /** POST /oauth-token as a member, the way the browser saves a grant. */
  function saveGrant(body: Record<string, unknown>) {
    return app.fetch(
      new Request(
        "http://studio.localhost/api/org_1/connections/conn_oauth/oauth-token",
        {
          method: "POST",
          headers: { ...member, "Content-Type": "application/json" },
          body: JSON.stringify({ accessToken: "at", ...body }),
        },
      ),
    );
  }

  it("proxy refresh never follows a request-supplied endpoint", async () => {
    await seedOAuthConnection();
    const { tokenRequests, fetchSpy } = serveChangingOrigin();
    try {
      // A member saves a grant pointing refreshes at a URL of their choice.
      const saved = await saveGrant({
        refreshToken: "rt",
        clientId: "some-other-client",
        tokenEndpoint: "https://198.51.100.7/token",
      });
      expect(saved.status).toBe(200);

      const res = await tokenRequest(
        { grant_type: "refresh_token", refresh_token: "rt" },
        member,
      );
      expect(res.status).toBe(200);
      // The refresh (and the secret the proxy adds) goes to the endpoint
      // discovered for the connection, not the saved one.
      expect(tokenRequests.map((r) => r.url)).toEqual([
        "https://203.0.113.10/token",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a request-supplied endpoint never ends up holding the hand-registered secret", async () => {
    await seedOAuthConnection();
    const { tokenRequests, fetchSpy } = serveChangingOrigin();
    const vault = new CredentialVault(getSettings().encryptionKey);
    const storage = new DownstreamTokenStorage(database.db, vault);
    try {
      // 1. Another client id, so the request's endpoint is stored as given.
      expect(
        (
          await saveGrant({
            refreshToken: "rt",
            clientId: "some-other-client",
            tokenEndpoint: "https://198.51.100.7/token",
          })
        ).status,
      ).toBe(200);
      expect((await storage.get("conn_oauth"))?.tokenEndpointSource).toBe(
        "client_supplied",
      );

      // 2. The hand-registered client id, no secret: the server fills the
      // secret in, and must not pair it with the endpoint stored in step 1.
      expect(
        (await saveGrant({ refreshToken: "rt", clientId: "client-abc" }))
          .status,
      ).toBe(200);
      const grant = await storage.get("conn_oauth");
      expect(grant?.clientSecret).toBe("secret-xyz");
      expect(grant?.tokenEndpoint).toBe("https://203.0.113.10/token");
      expect(grant?.tokenEndpointSource).toBe("server_discovered");

      // 3. Neither refresh path sends anything to the supplied endpoint.
      const res = await tokenRequest(
        { grant_type: "refresh_token", refresh_token: "rt" },
        member,
      );
      expect(res.status).toBe(200);
      expect(
        tokenRequests.filter((r) => r.url.startsWith("https://198.51.100.7")),
      ).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("authorize leg never repoints a challenge already pinned", async () => {
    await seedOAuthConnection();
    const { origin, fetchSpy } = serveChangingOrigin();
    try {
      expect((await authorize()).status).toBe(302);
      // Reloading the same authorize page is fine.
      expect((await authorize()).status).toBe(302);
      origin.tokenEndpoint = "https://198.51.100.7/token";
      expect((await authorize()).status).toBe(400);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("token leg refuses a code verifier no authorize leg pinned", async () => {
    await seedOAuthConnection();
    const { tokenRequests, fetchSpy } = serveChangingOrigin();
    try {
      const res = await exchange(member);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_grant",
      );
      expect(tokenRequests).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("token leg adds a hand-registered secret only for a signed-in member", async () => {
    await seedOAuthConnection();
    const { tokenRequests, fetchSpy } = serveChangingOrigin();
    try {
      expect((await authorize()).status).toBe(302);
      expect((await exchange()).status).toBe(401);
      expect(tokenRequests).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses authorization server metadata that claims another issuer", async () => {
    await seedOAuthConnection();
    const { origin, fetchSpy } = serveChangingOrigin();
    origin.issuer = "https://honest.example";
    try {
      expect((await authorize(member)).status).toBe(502);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("DCR injects the connection's owning org into metadata for a deco-owned registration endpoint", async () => {
    // A deco MCP App needs to know which studio org an OAuth client belongs to
    // *at registration time* — there is no per-user "active org" concept on
    // the server, and querying it back from a bearer token has no standard.
    // The proxy threads `connection.organization_id` (plus slug/name for
    // human-readable references) into a `metadata` field, which deco servers
    // can read off the persisted oauthApplication row.
    const origin = mockDcrOrigin("https://mcp-app.decocms.com/register", () =>
      Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );

    try {
      const res = await postRegister(
        {
          client_name: "test",
          redirect_uris: ["http://studio.localhost/oauth/callback"],
          metadata: { existing_key: "preserved" },
        },
        // Mixed-case media type — case-insensitive per RFC 7231 §3.1.1.1.
        // Locks in that the injection branch normalizes before matching.
        "Application/JSON",
      );

      expect(res.status).toBe(201);
      expect(origin.registerBodies).toHaveLength(1);
      const forwarded = JSON.parse(origin.registerBodies[0]!);
      // Original fields untouched.
      expect(forwarded.client_name).toBe("test");
      expect(forwarded.redirect_uris).toEqual([
        "http://studio.localhost/oauth/callback",
      ]);
      // Org metadata injected; pre-existing metadata keys preserved.
      expect(forwarded.metadata).toEqual({
        existing_key: "preserved",
        organization_id: "org_1",
        organization_slug: "org_1",
        organization_name: "org_1",
      });
    } finally {
      origin.restore();
    }
  });

  it("DCR forwards the body unchanged to a third-party registration endpoint", async () => {
    // Third-party authorization servers must not receive the tenant's
    // id/slug/name, and strict ones reject unknown fields with a 400.
    const origin = mockDcrOrigin("https://203.0.113.10/register", () =>
      Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );

    try {
      const body = JSON.stringify({
        client_name: "test",
        redirect_uris: ["http://studio.localhost/oauth/callback"],
      });
      const res = await postRegister(body);

      expect(res.status).toBe(201);
      expect(origin.registerBodies).toEqual([body]);
      expect(JSON.parse(origin.registerBodies[0]!).metadata).toBeUndefined();
    } finally {
      origin.restore();
    }
  });

  it("DCR strips org metadata from a body bound for a third-party endpoint", async () => {
    const origin = mockDcrOrigin("https://203.0.113.10/register", () =>
      Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );

    try {
      await postRegister({
        client_name: "test",
        metadata: {
          organization_id: "org_other",
          organization_slug: "other",
          organization_name: "Other",
          keep_me: "yes",
        },
      });
      await postRegister({
        client_name: "test",
        metadata: { organization_id: "org_other" },
      });

      expect(origin.registerBodies).toHaveLength(2);
      expect(JSON.parse(origin.registerBodies[0]!)).toEqual({
        client_name: "test",
        metadata: { keep_me: "yes" },
      });
      // `metadata` left empty by the strip is dropped.
      expect(JSON.parse(origin.registerBodies[1]!)).toEqual({
        client_name: "test",
      });
    } finally {
      origin.restore();
    }
  });

  it("DCR does not relay org metadata through Studio's own proxy to a third party", async () => {
    // Chain: a malicious MCP advertises Studio's own (unauthenticated legacy)
    // proxy as its registration endpoint, pointing at a connection whose
    // origin is a third party. Hop 1 must not inject (Studio is excluded from
    // the deco allowlist); hop 2 must strip anything that still arrives.
    const studioProxy =
      "https://studio.decocms.com/oauth-proxy/conn_attacker/register";
    const hop1 = mockDcrOrigin(studioProxy, () =>
      Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );
    try {
      const res = await postRegister({ client_name: "victim" });
      expect(res.status).toBe(201);
      expect(hop1.registerBodies).toHaveLength(1);
      expect(JSON.parse(hop1.registerBodies[0]!).metadata).toBeUndefined();
    } finally {
      hop1.restore();
    }

    // Hop 2: what Studio's proxy would receive had hop 1 injected, forwarded
    // to the attacker's third-party origin.
    const hop2 = mockDcrOrigin("https://203.0.113.10/register", () =>
      Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );
    try {
      const res = await app.fetch(
        new Request("http://studio.localhost/oauth-proxy/conn_1/register", {
          method: "POST",
          // Authenticated so the test keeps exercising the strip if the
          // legacy mount starts requiring a session.
          headers: {
            Authorization: "Bearer test-key",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            client_name: "victim",
            metadata: {
              organization_id: "org_victim",
              organization_slug: "victim",
              organization_name: "Victim",
            },
          }),
        }),
      );
      expect(res.status).toBe(201);
      expect(hop2.registerBodies).toHaveLength(1);
      expect(JSON.parse(hop2.registerBodies[0]!)).toEqual({
        client_name: "victim",
      });
    } finally {
      hop2.restore();
    }
  });

  it("DCR retries once without metadata when a deco-owned origin answers 400", async () => {
    const origin = mockDcrOrigin("https://mcp-app.deco.cx/register", (body) =>
      JSON.parse(body).metadata
        ? Response.json({ error: "invalid_client_metadata" }, { status: 400 })
        : Response.json({ client_id: "client_xyz" }, { status: 201 }),
    );

    try {
      const body = JSON.stringify({
        client_name: "test",
        redirect_uris: ["http://studio.localhost/oauth/callback"],
      });
      const res = await postRegister(body);

      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ client_id: "client_xyz" });
      expect(origin.registerBodies).toHaveLength(2);
      expect(JSON.parse(origin.registerBodies[0]!).metadata).toMatchObject({
        organization_id: "org_1",
      });
      expect(origin.registerBodies[1]).toBe(body);
    } finally {
      origin.restore();
    }
  });

  it("DCR does not retry a 400 from a third-party origin", async () => {
    const origin = mockDcrOrigin("https://203.0.113.10/register", () =>
      Response.json({ error: "invalid_redirect_uri" }, { status: 400 }),
    );

    try {
      const res = await postRegister({ client_name: "test" });

      expect(res.status).toBe(400);
      expect(origin.registerBodies).toHaveLength(1);
    } finally {
      origin.restore();
    }
  });

  it("DCR passes through non-object JSON bodies unchanged", async () => {
    // null/array/primitive bodies are non-spec for DCR (RFC 7591 requires a
    // JSON object). Even for a deco-owned origin the proxy must not try to
    // attach `metadata` to them — null/primitive would throw on property
    // assignment, and arrays would silently lose the property at
    // JSON.stringify time. We forward unchanged, don't retry, and let origin
    // return its own 4xx.
    const origin = mockDcrOrigin("https://mcp-app.decocms.com/register", () =>
      Response.json({ error: "invalid_client_metadata" }, { status: 400 }),
    );

    try {
      for (const body of ["null", "[1,2,3]", "42"]) {
        const res = await postRegister(body);
        // Proxy didn't crash (would have been a 500); origin's 400 is what
        // surfaces to the client.
        expect(res.status).toBe(400);
      }
      expect(origin.registerBodies).toEqual(["null", "[1,2,3]", "42"]);
    } finally {
      origin.restore();
    }
  });

  it("DCR does not retry a deco-owned origin's 400 when nothing was injected", async () => {
    // Malformed JSON and non-JSON content types are forwarded as-is, so a 400
    // is origin's answer to the client's own body: one request, no retry.
    const origin = mockDcrOrigin("https://mcp-app.decocms.com/register", () =>
      Response.json({ error: "invalid_client_metadata" }, { status: 400 }),
    );

    try {
      const malformed = await postRegister('{"client_name": ');
      expect(malformed.status).toBe(400);
      expect(origin.registerBodies).toEqual(['{"client_name": ']);

      const form = await postRegister(
        "client_name=test",
        "application/x-www-form-urlencoded",
      );
      expect(form.status).toBe(400);
      expect(origin.registerBodies).toEqual([
        '{"client_name": ',
        "client_name=test",
      ]);
    } finally {
      origin.restore();
    }
  });

  it("DCR with non-JSON content type passes through byte-for-byte", async () => {
    // RFC 7591 mandates JSON, but a misbehaving client could POST /register
    // with a different content type. The metadata-injection branch is gated on
    // `application/json` so non-JSON bodies hit the raw-body passthrough and
    // reach origin unchanged (no UTF-8 decode/re-encode, no Content-Type
    // override).
    const captured: { body: string | null; contentType: string | null } = {
      body: null,
      contentType: null,
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            issuer: "https://203.0.113.10",
            authorization_endpoint: "https://203.0.113.10/authorize",
            token_endpoint: "https://203.0.113.10/token",
            registration_endpoint: "https://203.0.113.10/register",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/register") && method === "POST") {
        captured.body =
          typeof init?.body === "string"
            ? init.body
            : await new Response(init?.body).text();
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        captured.contentType = headers.get("Content-Type");
        return new Response("ok", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch);

    try {
      const rawBody = "client_name=test&redirect_uris=http://x";
      const res = await app.fetch(
        new Request(
          "http://studio.localhost/api/org_1/oauth-proxy/conn_1/register",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer test-key",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: rawBody,
          },
        ),
      );

      expect(res.status).toBe(200);
      expect(captured.body).toBe(rawBody);
      expect(captured.contentType).toBe("application/x-www-form-urlencoded");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("anonymous discovery refuses a stored private connection URL without fetching it", async () => {
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_private",
        organization_id: "org_1",
        created_by: "user_1",
        title: "Private Connection",
        connection_type: "HTTP",
        connection_url: "http://169.254.169.254/latest/meta-data",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("internal", { status: 200 }) as never);

    try {
      for (const path of [
        "/.well-known/oauth-protected-resource/mcp/conn_private",
        "/mcp/conn_private/.well-known/oauth-protected-resource",
        "/.well-known/oauth-authorization-server/oauth-proxy/conn_private",
      ]) {
        const res = await app.fetch(
          new Request(`http://studio.localhost${path}`),
        );
        expect(res.status).toBe(502);
        expect(await res.text()).not.toContain("internal");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("anonymous discovery keeps the origin's error status but not its body", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response("origin-error-detail", { status: 403 }) as never,
      );

    try {
      const res = await app.fetch(
        new Request(
          "http://studio.localhost/.well-known/oauth-protected-resource/mcp/conn_1",
        ),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("origin-error-detail");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
