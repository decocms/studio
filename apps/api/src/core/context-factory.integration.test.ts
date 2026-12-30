/* oxlint-disable no-explicit-any */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { type Meter, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { getToolsByCategory } from "@decocms/shared/tools/registry-metadata";
import { sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import type { StudioDatabase } from "../database";
import { mcpKeyMetadata } from "../mcp-clients/virtual-mcp/mint-endpoint";
import { SqlThreadStorage } from "../storage/threads";
import { createStudioContextFactory } from "./context-factory";
import type { BetterAuthInstance } from "./studio-context";
import type { QueryEngine } from "../monitoring/query-engine";

// Pass stub engines so the factory's default branch (which lazy-imports
// `@duckdb/node-api`) never runs. DuckDB's native finalizer trips a
// Bun teardown crash (SIGSEGV/SIGILL/SIGABRT) on process exit — same
// behavior on 1.3.5, 1.3.14, and 1.4-canary. The factory doesn't use
// `monitoringEngines` for any of the assertions in this file, so the
// stubs just need to satisfy the interface.
const noopEngine: QueryEngine = { query: async () => [] };
const stubMonitoringEngines = () => ({
  monitoringEngine: noopEngine,
  metricEngine: noopEngine,
});

describe("createStudioContextFactory", () => {
  let database: StudioDatabase;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    // The mocked keys' owner, a member of the organizations they name.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_1', 'user_1@test.com', true, 'User 1', ${now}, ${now})
    `.execute(database.db);
    for (const id of ["org_123", "org_a", "org_b"]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${id}, ${id}, ${id}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
        VALUES (${`mem_${id}`}, ${id}, 'user_1', 'member', ${now})
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  // Helper to create a mock Request object (factory expects Request, not Hono context)
  const createMockRequest = (options?: {
    url?: string;
    headers?: Record<string, string>;
  }): Request => {
    const url = options?.url ?? "https://studio.example.com/mcp/tools";
    const headers = new Headers(
      options?.headers ?? {
        Authorization: "Bearer test_key",
      },
    );
    return new Request(url, { headers });
  };

  const createMockAuth = (): any => ({
    api: {
      getMcpSession: vi.fn().mockResolvedValue(null) as any,
      verifyApiKey: vi.fn().mockResolvedValue({
        valid: true,
        key: {
          id: "key_1",
          name: "Test Key",
          referenceId: "user_1",
          permissions: { self: ["COLLECTION_CONNECTIONS_LIST"] },
          metadata: {
            organization: {
              id: "org_123",
              slug: "test-org",
              name: "Test Organization",
            },
          },
        },
      }),
      setActiveOrganization: vi.fn().mockResolvedValue(null),
    },
  });

  describe("factory creation", () => {
    it("should create context factory function", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      expect(typeof factory).toBe("function");
    });
  });

  // Create mock auth with minimal API for unauthenticated requests
  const createMinimalMockAuth = (): any => ({
    api: {
      getMcpSession: vi.fn().mockResolvedValue(null),
      verifyApiKey: vi.fn().mockResolvedValue({ valid: false }),
      getSession: vi.fn().mockResolvedValue(null),
    },
  });

  describe("StudioContext creation", () => {
    it("should create StudioContext from Request", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMinimalMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        url: "https://studio.example.com/mcp/tools",
        headers: {}, // No Authorization
      });

      const studioCtx = await factory(request);

      expect(studioCtx).toBeDefined();
      expect(studioCtx.auth).toBeDefined();
      expect(studioCtx.storage).toBeDefined();
      expect(studioCtx.access).toBeDefined();
      expect(studioCtx.baseUrl).toBe("https://studio.example.com");
      expect(studioCtx.metadata.requestId).toBeDefined();
    });

    it("should derive base URL from request", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMinimalMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        url: "http://localhost:3000/mcp/tools",
        headers: {},
      });

      const studioCtx = await factory(request);

      expect(studioCtx.baseUrl).toBe("http://localhost:3000");
    });

    it("should populate request metadata", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMinimalMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        url: "https://studio.example.com/mcp/tools",
        headers: {
          "User-Agent": "Test/1.0",
          "X-Forwarded-For": "192.168.1.1",
        },
      });

      const studioCtx = await factory(request);

      expect(studioCtx.metadata.userAgent).toBe("Test/1.0");
      expect(studioCtx.metadata.ipAddress).toBe("192.168.1.1");
      expect(studioCtx.metadata.timestamp).toBeInstanceOf(Date);
    });
  });

  describe("organization scope", () => {
    it("should extract organization from Better Auth", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest();

      const studioCtx = await factory(request);

      expect(studioCtx.organization).toBeDefined();
      expect(studioCtx.organization?.id).toBe("org_123");
      expect(studioCtx.organization?.slug).toBe("test-org");
      expect(studioCtx.organization?.name).toBe("Test Organization");
    });

    it("should work without organization (system-level)", async () => {
      const authWithoutOrg = {
        api: {
          getMcpSession: vi.fn().mockResolvedValue(null),
          verifyApiKey: vi.fn().mockResolvedValue({
            valid: true,
            key: {
              id: "key_1",
              permissions: { self: ["COLLECTION_CONNECTIONS_LIST"] },
              metadata: {},
            },
          }),
          setActiveOrganization: vi.fn().mockResolvedValue(null),
        },
      };

      const factory = await createStudioContextFactory({
        db: database.db,

        auth: authWithoutOrg as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest();
      const studioCtx = await factory(request);

      expect(studioCtx.organization).toBeUndefined();
    });
  });

  describe("storage initialization", () => {
    it("should create storage adapters", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMinimalMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        url: "https://studio.example.com/mcp/tools",
        headers: {},
      });

      const studioCtx = await factory(request);

      expect(studioCtx.storage.connections).toBeDefined();
      expect(studioCtx.storage.organizationSettings).toBeDefined();
    });
  });

  describe("access control initialization", () => {
    it("should create AccessControl instance", async () => {
      const factory = await createStudioContextFactory({
        db: database.db,

        auth: createMinimalMockAuth() as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        url: "https://studio.example.com/mcp/tools",
        headers: {},
      });

      const studioCtx = await factory(request);

      expect(studioCtx.access).toBeDefined();
      expect(studioCtx.access.granted).toBeDefined();
      expect(studioCtx.access.check).toBeDefined();
      expect(studioCtx.access.grant).toBeDefined();
    });
  });

  describe("API Key organization scope", () => {
    it("should set organization from API key metadata", async () => {
      const mockAuthWithOrgInApiKey = {
        api: {
          getMcpSession: vi.fn().mockResolvedValue(null),
          verifyApiKey: vi.fn().mockResolvedValue({
            valid: true,
            key: {
              id: "key_org_a",
              name: "Org A Key",
              referenceId: "user_1",
              permissions: { self: ["*"] },
              metadata: {
                organization: {
                  id: "org_a",
                  slug: "org-a",
                  name: "Organization A",
                },
              },
            },
          }),
          setActiveOrganization: vi.fn().mockResolvedValue(null),
        },
      };

      const factory = await createStudioContextFactory({
        db: database.db,

        auth: mockAuthWithOrgInApiKey as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        headers: { Authorization: "Bearer api_key_org_a" },
      });

      const studioCtx = await factory(request);

      // Organization should be extracted from API key metadata
      expect(studioCtx.organization).toBeDefined();
      expect(studioCtx.organization?.id).toBe("org_a");
      expect(studioCtx.organization?.slug).toBe("org-a");
      expect(studioCtx.organization?.name).toBe("Organization A");
    });

    describe("a sandbox run's key", () => {
      const organization = { id: "org_a", slug: "org-a", name: "A" };
      const runKey = () =>
        mcpKeyMetadata({ organization, target: "thread", threadId: "thrd_1" });
      let threads: SqlThreadStorage;

      beforeAll(async () => {
        const now = new Date().toISOString();
        await sql`
          INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
          VALUES ('user_1', 'user_1@test.com', true, 'Run Owner', ${now}, ${now})
        `.execute(database.db);
        await sql`
          INSERT INTO "organization" (id, name, slug, "createdAt")
          VALUES ('org_a', 'A', 'org-a', ${now})
        `.execute(database.db);
        threads = new SqlThreadStorage(database.db);
        await threads.create({
          id: "thrd_1",
          organization_id: "org_a",
          created_by: "user_1",
        });
      });

      const contextFor = async (metadata: Record<string, unknown>) => {
        const factory = await createStudioContextFactory({
          db: database.db,
          auth: {
            api: {
              getMcpSession: vi.fn().mockResolvedValue(null),
              verifyApiKey: vi.fn().mockResolvedValue({
                valid: true,
                key: {
                  id: "key_run",
                  name: "Run Key",
                  referenceId: "user_1",
                  permissions: { self: ["*"] },
                  metadata,
                },
              }),
              setActiveOrganization: vi.fn().mockResolvedValue(null),
            },
          } as unknown as BetterAuthInstance,
          encryption: { key: "test_key" },
          observability: {
            tracer: trace.getTracer("test"),
            meter: {} as unknown as Meter,
          },
          monitoringEngines: stubMonitoringEngines(),
        });
        return factory(
          createMockRequest({
            url: "https://studio.example.com/api/org-a/tools?threadId=thrd_other",
            headers: {
              Authorization: "Bearer api_key_run",
              "x-thread-id": "thrd_other",
            },
          }),
        );
      };

      it("binds the context to the thread in the key's metadata, and to no thread from the request", async () => {
        await threads.setRunFence("thrd_1", "fence_1");

        expect((await contextFor(runKey())).auth.boundThreadId).toBe("thrd_1");

        // A key whose creator wrote the thread into its metadata is not bound.
        for (const metadata of [
          { organization },
          { organization, threadId: "thrd_1" },
        ]) {
          const unbound = await contextFor(metadata);
          expect(unbound.auth.boundThreadId).toBeUndefined();
        }
      });

      it("authenticates only while the thread has a run", async () => {
        await threads.setRunFence("thrd_1", "fence_2");
        const during = await contextFor(runKey());
        expect(during.auth.user?.id).toBe("user_1");
        expect(during.organization?.id).toBe("org_a");

        await threads.completeRunIfNotCompleted("thrd_1", "org_a");
        const after = await contextFor(runKey());
        expect(after.auth.method).toBeUndefined();
        expect(after.auth.user).toBeUndefined();
        expect(after.auth.apiKey).toBeUndefined();
        expect(after.organization).toBeUndefined();
        // Only a run's key depends on the thread.
        expect((await contextFor({ organization })).auth.user?.id).toBe(
          "user_1",
        );

        // A harness kept between runs still holds its first run's key.
        await threads.setRunFence("thrd_1", "fence_3");
        expect((await contextFor(runKey())).auth.user?.id).toBe("user_1");
      });

      it("puts the time of each step on the auth span, also when the key is refused", async () => {
        const exporter = new InMemorySpanExporter();
        const tracer = new BasicTracerProvider({
          spanProcessors: [new SimpleSpanProcessor(exporter)],
        }).getTracer("test");
        const auth = createMinimalMockAuth();
        auth.api.verifyApiKey
          .mockResolvedValueOnce({
            valid: true,
            key: { id: "key_run", referenceId: "user_1", metadata: runKey() },
          })
          .mockRejectedValueOnce(new Error("Invalid API key"));
        const factory = await createStudioContextFactory({
          db: database.db,
          auth: auth as unknown as BetterAuthInstance,
          encryption: { key: "test_key" },
          observability: { tracer, meter: {} as unknown as Meter },
          monitoringEngines: stubMonitoringEngines(),
        });
        await threads.setRunFence("thrd_1", "fence_4");

        const accepted = await factory(createMockRequest());
        expect(accepted.auth.user?.id).toBe("user_1");
        const refused = await factory(createMockRequest());
        expect(refused.auth.user).toBeUndefined();

        const ms = expect.any(Number);
        const spans = exporter.getFinishedSpans();
        expect(spans[0]?.attributes).toMatchObject({
          "studio.auth_verify_api_key_ms": ms,
          "studio.auth_query_active_run_ms": ms,
          "studio.auth_query_membership_ms": ms,
        });
        expect(spans[1]?.attributes).toMatchObject({
          "studio.auth_verify_api_key_ms": ms,
          "studio.auth_get_session_ms": ms,
        });
      });
    });

    it("should have undefined organization when API key has no org metadata", async () => {
      const mockAuthWithoutOrg = {
        api: {
          getMcpSession: vi.fn().mockResolvedValue(null),
          verifyApiKey: vi.fn().mockResolvedValue({
            valid: true,
            key: {
              id: "key_no_org",
              name: "No Org Key",
              referenceId: "user_1",
              permissions: { self: ["*"] },
              metadata: {}, // No organization
            },
          }),
        },
      };

      const factory = await createStudioContextFactory({
        db: database.db,

        auth: mockAuthWithoutOrg as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const request = createMockRequest({
        headers: { Authorization: "Bearer api_key_no_org" },
      });

      const studioCtx = await factory(request);

      // Organization should be undefined when not in API key metadata
      expect(studioCtx.organization).toBeUndefined();
    });

    it("should set different organizations for different API keys", async () => {
      // Create factory for Org A key
      const mockAuthOrgA = {
        api: {
          getMcpSession: vi.fn().mockResolvedValue(null),
          verifyApiKey: vi.fn().mockResolvedValue({
            valid: true,
            key: {
              id: "key_org_a",
              referenceId: "user_1",
              permissions: { self: ["*"] },
              metadata: {
                organization: { id: "org_a", slug: "org-a", name: "Org A" },
              },
            },
          }),
          setActiveOrganization: vi.fn().mockResolvedValue(null),
        },
      };

      const factoryA = await createStudioContextFactory({
        db: database.db,

        auth: mockAuthOrgA as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const requestA = createMockRequest({
        headers: { Authorization: "Bearer api_key_org_a" },
      });

      const ctxA = await factoryA(requestA);
      expect(ctxA.organization?.id).toBe("org_a");

      // Create factory for Org B key
      const mockAuthOrgB = {
        api: {
          getMcpSession: vi.fn().mockResolvedValue(null),
          verifyApiKey: vi.fn().mockResolvedValue({
            valid: true,
            key: {
              id: "key_org_b",
              referenceId: "user_1", // Same user, different org
              permissions: { self: ["*"] },
              metadata: {
                organization: { id: "org_b", slug: "org-b", name: "Org B" },
              },
            },
          }),
          setActiveOrganization: vi.fn().mockResolvedValue(null),
        },
      };

      const factoryB = await createStudioContextFactory({
        db: database.db,

        auth: mockAuthOrgB as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });

      const requestB = createMockRequest({
        headers: { Authorization: "Bearer api_key_org_b" },
      });

      const ctxB = await factoryB(requestB);
      expect(ctxB.organization?.id).toBe("org_b");

      // Verify they are different organizations
      expect(ctxA.organization?.id).not.toBe(ctxB.organization?.id);
    });
  });

  describe("MCP OAuth access tokens", () => {
    const hourFromNow = () => new Date(Date.now() + 60 * 60 * 1000);

    beforeAll(async () => {
      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES ('oauth_admin', 'oauth_admin@test.com', true, 'OAuth Admin', ${now}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES ('oauth_org', 'OAuth Org', 'oauth-org', ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
        VALUES ('oauth_member', 'oauth_org', 'oauth_admin', 'admin', ${now})
      `.execute(database.db);
    });

    const contextForToken = async (token: {
      scopes: string;
      accessTokenExpiresAt: Date;
    }) => {
      const factory = await createStudioContextFactory({
        db: database.db,
        auth: {
          api: {
            getMcpSession: vi
              .fn()
              .mockResolvedValue({ userId: "oauth_admin", ...token }),
            verifyApiKey: vi.fn().mockResolvedValue({ valid: false }),
            getSession: vi.fn().mockResolvedValue(null),
          },
        } as unknown as BetterAuthInstance,
        encryption: { key: "test_key" },
        observability: {
          tracer: trace.getTracer("test"),
          meter: {} as unknown as Meter,
        },
        monitoringEngines: stubMonitoringEngines(),
      });
      return factory(
        createMockRequest({
          url: "https://studio.example.com/api/oauth-org/mcp/self",
          headers: { Authorization: "Bearer oauth_access_token" },
        }),
      );
    };

    const canCall = async (
      token: { scopes: string; accessTokenExpiresAt: Date },
      tool: string,
    ) => {
      const ctx = await contextForToken(token);
      ctx.access.setToolName(tool);
      return ctx.access.check().then(
        () => true,
        () => false,
      );
    };

    it("treats an expired access token as no OAuth session", async () => {
      const ctx = await contextForToken({
        scopes: "openid profile email",
        accessTokenExpiresAt: new Date(Date.now() - 1000),
      });

      expect(ctx.auth.method).toBeUndefined();
      expect(ctx.auth.user).toBeUndefined();
    });

    it("authenticates an unexpired access token", async () => {
      const ctx = await contextForToken({
        scopes: "openid profile email",
        accessTokenExpiresAt: hourFromNow(),
      });

      expect(ctx.auth.method).toBe("mcpOAuth");
      expect(ctx.auth.user?.id).toBe("oauth_admin");
    });

    it("limits an admin's token to the tools in its self: scopes", async () => {
      const token = {
        scopes: "openid self:COLLECTION_CONNECTIONS_LIST",
        accessTokenExpiresAt: hourFromNow(),
      };

      expect(await canCall(token, "COLLECTION_CONNECTIONS_LIST")).toBe(true);
      expect(await canCall(token, "COLLECTION_CONNECTIONS_CREATE")).toBe(false);
    });

    it("limits HTTP-route checks (no tool name) to the token's self: scopes", async () => {
      const token = {
        scopes: "openid self:COLLECTION_CONNECTIONS_LIST",
        accessTokenExpiresAt: hourFromNow(),
      };
      const routeCheck = async (resource: string) =>
        (await contextForToken(token)).access.check(resource).then(
          () => true,
          () => false,
        );

      expect(await routeCheck("COLLECTION_CONNECTIONS_LIST")).toBe(true);
      expect(await routeCheck("GIT_ACCOUNT_CONNECT_TOKEN")).toBe(false);
    });

    it("keeps role-based access for full-set tokens, including tools missing from the set, and for OIDC-only tokens", async () => {
      const toolScopes = Object.values(getToolsByCategory())
        .flat()
        .map((tool) => `self:${tool.name}`);
      // A full-set token issued before COLLECTION_CONNECTIONS_CREATE shipped.
      const withoutCreate = toolScopes.filter(
        (scope) => scope !== "self:COLLECTION_CONNECTIONS_CREATE",
      );
      expect(withoutCreate.length).toBe(toolScopes.length - 1);

      for (const scopes of [
        `openid ${toolScopes.join(" ")}`,
        `openid ${withoutCreate.join(" ")}`,
        "openid profile email offline_access",
      ]) {
        const token = { scopes, accessTokenExpiresAt: hourFromNow() };
        expect(await canCall(token, "COLLECTION_CONNECTIONS_CREATE")).toBe(
          true,
        );
      }
    });
  });
});
