import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "bun:test";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import type { StudioDatabase } from "../../database";
import { CredentialVault } from "../../encryption/credential-vault";
import {
  COLLECTION_CONNECTIONS_CREATE,
  COLLECTION_CONNECTIONS_DELETE,
  COLLECTION_CONNECTIONS_LIST,
  COLLECTION_CONNECTIONS_GET,
  COLLECTION_CONNECTIONS_UPDATE,
  CONNECTION_TEST,
} from "./index";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import { ConnectionStorage } from "../../storage/connection";
import {
  ConnectionCredentialVaultStorage,
  CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
  CREDENTIAL_CONFIGURATION_READ_SCOPE,
} from "../../storage/connection-credential-vault";
import { DownstreamTokenStorage } from "../../storage/downstream-token";
import { createAutomationsStorage } from "../../storage/automations";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { KyselyTriggerCallbackTokenStorage } from "../../storage/trigger-callback-tokens";
import { VirtualMCPStorage } from "../../storage/virtual";
import { ORGANIZATION_SETTINGS_UPDATE } from "../organization";
import * as fetchToolsModule from "./fetch-tools";
import { getSettings, setGlobalSettings } from "../../settings";
import {
  installAllOrderIngests,
  installOrderIngestsForFlagsTurnedOn,
  setOrderIngestBackfillRuntime,
} from "../../monitoring/dbos-order-ingest-backfill";
import { orderIngestId } from "../../monitoring/order-ingest-install";
import { SECRET_CONFIGURATION_PLACEHOLDER } from "@decocms/shared/sdk";

// Create a mock BoundAuthClient for tests
const createMockBoundAuth = (): BoundAuthClient =>
  ({
    hasPermission: vi.fn().mockResolvedValue(true),
    organization: {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      addMember: vi.fn(),
      removeMember: vi.fn(),
      updateMemberRole: vi.fn(),
    },
  }) as unknown as BoundAuthClient;

describe("Connection Tools", () => {
  let database: StudioDatabase;
  let ctx: StudioContext;
  let vault: CredentialVault;

  const setMockMcpClient = (client: unknown) => {
    (
      ctx.getOrCreateClient as unknown as {
        mockResolvedValue: (value: unknown) => void;
      }
    ).mockResolvedValue(client);
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);

    vault = new CredentialVault(CredentialVault.generateKey());

    // Create mock context
    ctx = {
      timings: {
        measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
      },
      auth: {
        user: {
          id: "user_1",
          email: "[email protected]",
          name: "Test",
          role: "admin",
        },
      },
      organization: {
        id: "org_123",
        slug: "test-org",
        name: "Test Organization",
      },
      storage: {
        connections: new ConnectionStorage(database.db, vault),
        connectionCredentialVault: new ConnectionCredentialVaultStorage(
          database.db,
        ),
        experiments: null as never,
        organizationSettings: {
          get: async () => null,
          upsert: async (_orgId: string) => ({
            organizationId: _orgId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
        } as never,
        userModelPreferences: null as never,
        organizationBilling: null as never,
        monitoring: null as never,
        threads: null as never,
        asyncResearchJobs: null as never,
        virtualMcps: null as never,
        users: null as never,
        tags: null as never,
        sprints: null as never,
        planGoals: null as never,
        planEngine: null as never,
        planEngineKnowledge: null as never,
        planEngineCosts: null as never,
        projectSidebar: null as never,
        aiProviderKeys: null as never,
        secrets: null as never,
        orgFileConfigs: null as never,
        orgSites: null as never,
        cmsDrafts: null as never,
        projectDrafts: null as never,
        decofilePendingBlocks: null as never,
        orgRepoSyncs: null as never,
        gitProviderAccounts: null as never,
        gitProviderAccountCredentials: null as never,
        githubConnectFlows: null as never,
        gitProviderOAuthStates: null as never,
        repositories: null as never,
        jiraIntegrations: null as never,
        taskBoard: null as never,
        demoBoard: null as never,
        taskBoardPrompts: null as never,
        taskBoardAnalytics: null as never,
        threadAnalytics: null as never,
        notifications: null as never,
        alerts: null as never,
        channelAccounts: null as never,
        channels: null as never,
        channelCredentials: null as never,
        channelWebhooks: null as never,
        permissionRequests: null as never,
        organizationRoles: null as never,
        orgFsEntries: null as never,
        oauthPkceStates: null as never,
        codexSubscriptions: null as never,
        claudeSubscriptions: null as never,
        githubCopilotSubscriptions: null as never,
        orgSharedPlans: null as never,
        automations: null as never,
        orgSsoConfig: null as never,
        orgSsoSessions: null as never,
        triggerCallbackTokens: null as never,
        organizationDomains: null as never,
        organizationJoinRequests: null as never,
        organizationInviteLinks: null as never,
        kv: null as never,
        interests: null as never,
      },
      vault,
      authInstance: null as never,
      boundAuth: createMockBoundAuth(),
      access: {
        granted: () => true,
        check: async () => {},
        grant: () => {},
        setToolName: () => {},
        getRole: () => "owner",
      } as never,
      db: database.db,
      tracer: {
        startActiveSpan: (
          _name: string,
          _opts: unknown,
          fn: (span: unknown) => unknown,
        ) =>
          fn({
            setStatus: () => {},
            recordException: () => {},
            end: () => {},
          }),
      } as never,
      meter: {
        createHistogram: () => ({ record: () => {} }),
        createCounter: () => ({ add: () => {} }),
      } as never,
      baseUrl: "https://studio.example.com",
      metadata: {
        requestId: "req_123",
        timestamp: new Date(),
      },
      objectStorage: null as never,
      orgFs: null,
      aiProviders: null as never,
      createMCPProxy: vi.fn().mockResolvedValue({}),
      getOrCreateClient: vi.fn().mockResolvedValue({
        callTool: vi.fn().mockResolvedValue({}),
      }),
      pendingRevalidations: [],
    };
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setMockMcpClient({
      callTool: vi.fn().mockResolvedValue({}),
    });
  });

  describe("COLLECTION_CONNECTIONS_CREATE", () => {
    it("should create organization-scoped connection", async () => {
      const result = await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            title: "Company Slack",
            description: "Organization-wide Slack",
            connection_type: "HTTP",
            // Use a guaranteed-unresolvable host (RFC 6761 `.invalid` TLD) so
            // the best-effort tool fetch (create.ts → fetchToolsFromMCP) fails
            // fast instead of hanging on a live handshake. A real reachable URL
            // (e.g. slack.com) can stall past the 5s test timeout in CI; this
            // test only asserts connection creation, not tool fetching (which
            // the UPDATE test covers with a mock). Mirrors CONNECTION_TEST.
            connection_url: "https://slack.invalid/mcp",
            connection_token: "slack-token",
          },
        },
        ctx,
      );

      expect(result.item.id).toMatch(/^conn_/);
      expect(result.item.title).toBe("Company Slack");
      expect(result.item.organization_id).toBe("org_123");
      expect(result.item.status).toBe("active");
    });

    it("rejects a cloud-metadata URL instead of saving it", async () => {
      await expect(
        COLLECTION_CONNECTIONS_CREATE.execute(
          {
            data: {
              title: "Metadata",
              connection_type: "HTTP",
              connection_url: "http://169.254.169.254/latest/meta-data/",
            },
          },
          ctx,
        ),
      ).rejects.toThrow("URLs targeting private networks are not allowed");

      const { items } = await ctx.storage.connections.list("org_123");
      expect(items.some((c) => c.title === "Metadata")).toBe(false);
    });

    it("saves a private-network URL when the deployment allows private MCP servers", async () => {
      const original = getSettings();
      setGlobalSettings({ ...original, mcpAllowPrivateUrls: true });
      try {
        const result = await COLLECTION_CONNECTIONS_CREATE.execute(
          {
            data: {
              title: "Private MCP",
              connection_type: "HTTP",
              connection_url: "http://10.0.0.5/mcp",
            },
          },
          ctx,
        );
        expect(result.item.connection_url).toBe("http://10.0.0.5/mcp");
      } finally {
        setGlobalSettings(original);
      }
    });

    it("derives credential grants and delivers vault bootstrap for initial configuration scopes", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_create_vault_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Create Vault Target",
        connection_type: "HTTP",
        connection_url: "https://create-vault-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({
        callTool,
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      const result = await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: "conn_create_vault_subject",
            title: "Create Vault Subject",
            connection_type: "HTTP",
            connection_url: "https://create-vault-subject.invalid/mcp",
            connection_token: null,
            configuration_state: {
              github: { __type: "@deco/github", value: target.id },
            },
            configuration_scopes: [
              `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
            ],
          },
        },
        ctx,
      );

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: result.item.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);

      const callback = callTool.mock.calls[0]?.[0];
      expect(callback).toBeDefined();
      if (!callback) {
        throw new Error("Expected ON_MCP_CONFIGURATION callback");
      }
      expect(callback.name).toBe("ON_MCP_CONFIGURATION");
      expect(callback.arguments.firstRun).toBe(true);
      expect(callback.arguments.vault).toMatchObject({
        baseUrl: "https://studio.example.com",
        org: "test-org",
        subjectConnectionId: result.item.id,
      });
      expect(callback.arguments.vault.token).toStartWith("stv_");
    });

    it("cleans up a newly created connection when initial vault bootstrap delivery fails", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_create_vault_failure_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Create Vault Failure Target",
        connection_type: "HTTP",
        connection_url: "https://create-vault-failure-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      setMockMcpClient({
        callTool: vi.fn().mockRejectedValue(new Error("callback unavailable")),
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await expect(
        COLLECTION_CONNECTIONS_CREATE.execute(
          {
            data: {
              id: "conn_create_vault_failure_subject",
              title: "Create Vault Failure Subject",
              connection_type: "HTTP",
              connection_url:
                "https://create-vault-failure-subject.invalid/mcp",
              connection_token: null,
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("callback unavailable");

      await expect(
        ctx.storage.connections.findById("conn_create_vault_failure_subject"),
      ).resolves.toBeNull();
      const tokenRows = await database.db
        .selectFrom("connection_workload_tokens")
        .select("id")
        .where("organization_id", "=", "org_123")
        .where(
          "subject_connection_id",
          "=",
          "conn_create_vault_failure_subject",
        )
        .where("revoked_at", "is", null)
        .execute();
      expect(tokenRows).toEqual([]);
    });

    it("rejects duplicate IDs before bootstrap and preserves the existing connection", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_create_vault_duplicate_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Create Vault Duplicate Target",
        connection_type: "HTTP",
        connection_url: "https://create-vault-duplicate-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const existing = await ctx.storage.connections.create({
        id: "conn_create_vault_duplicate_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Original Duplicate Subject",
        connection_type: "HTTP",
        connection_url: "https://original-duplicate-subject.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const callTool = vi
        .fn()
        .mockRejectedValue(new Error("callback unavailable"));
      setMockMcpClient({ callTool });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await expect(
        COLLECTION_CONNECTIONS_CREATE.execute(
          {
            data: {
              id: existing.id,
              title: "Replacement Duplicate Subject",
              connection_type: "HTTP",
              connection_url:
                "https://replacement-duplicate-subject.invalid/mcp",
              connection_token: null,
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("Connection already exists in organization");

      expect(callTool).not.toHaveBeenCalled();
      const preserved = await ctx.storage.connections.findById(existing.id);
      expect(preserved?.title).toBe("Original Duplicate Subject");
      expect(preserved?.connection_url).toBe(
        "https://original-duplicate-subject.invalid/mcp",
      );
    });
  });

  describe("COLLECTION_CONNECTIONS_UPDATE (secret configuration)", () => {
    it("returns secrets redacted and keeps them when the placeholder comes back", async () => {
      const connection = await ctx.storage.connections.create({
        id: "conn_secret_config",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX",
        connection_type: "HTTP",
        connection_url: "https://secret-config.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: { accountName: "store", appToken: "old-token" },
      });
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
        secretFields: ["appToken"],
        secretDelivery: "fetch",
      });

      // The form sends back what it read: the placeholder for the secret.
      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: connection.id,
          data: {
            configuration_state: {
              accountName: "other-store",
              appToken: SECRET_CONFIGURATION_PLACEHOLDER,
            },
          },
        },
        ctx,
      );

      expect(result.item.configuration_secret_fields).toEqual(["appToken"]);
      expect(result.item.configuration_secret_delivery).toBe("fetch");
      expect(result.item.configuration_state).toEqual({
        accountName: "other-store",
        appToken: SECRET_CONFIGURATION_PLACEHOLDER,
      });
      const stored = await ctx.storage.connections.findById(connection.id);
      expect(stored?.configuration_state).toEqual({
        accountName: "other-store",
        appToken: "old-token",
      });
      const callback = callTool.mock.calls.find(
        ([call]) => call?.name === "ON_MCP_CONFIGURATION",
      )?.[0];
      expect(callback?.arguments.state.appToken).toBe("old-token");

      const fetched = await COLLECTION_CONNECTIONS_GET.execute(
        { id: connection.id },
        ctx,
      );
      expect(fetched.item?.configuration_state?.appToken).toBe(
        SECRET_CONFIGURATION_PLACEHOLDER,
      );

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: connection.id,
          data: {
            configuration_state: {
              accountName: "other-store",
              appToken: "new-token",
            },
          },
        },
        ctx,
      );
      const rotated = await ctx.storage.connections.findById(connection.id);
      expect(rotated?.configuration_state?.appToken).toBe("new-token");
    });

    it("keeps the stored secret field list when MCP_CONFIGURATION is unavailable", async () => {
      const connection = await ctx.storage.connections.create({
        id: "conn_secret_config_offline",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX offline",
        connection_type: "HTTP",
        connection_url: "https://secret-config-offline.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: { appToken: "token" },
        configuration_secret_fields: ["appToken"],
      });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue(null);

      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: connection.id, data: { title: "Renamed" } },
        ctx,
      );

      expect(result.item.configuration_secret_fields).toEqual(["appToken"]);
      expect(result.item.configuration_secret_delivery).toBeNull();
      expect(result.item.configuration_state?.appToken).toBe(
        SECRET_CONFIGURATION_PLACEHOLDER,
      );
    });
  });

  describe("COLLECTION_CONNECTIONS_UPDATE (private-network URL)", () => {
    it("rejects pointing a connection at a cloud-metadata URL and keeps the stored one", async () => {
      const connection = await ctx.storage.connections.create({
        id: "conn_update_metadata",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Public MCP",
        connection_type: "HTTP",
        connection_url: "https://public-mcp.invalid/mcp",
        connection_token: null,
        tools: null,
      });

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: connection.id,
            data: {
              connection_url: "http://169.254.169.254/latest/meta-data/",
            },
          },
          ctx,
        ),
      ).rejects.toThrow("URLs targeting private networks are not allowed");

      const stored = await ctx.storage.connections.findById(connection.id);
      expect(stored?.connection_url).toBe("https://public-mcp.invalid/mcp");
    });
  });

  describe("COLLECTION_CONNECTIONS_UPDATE (OAuth tool refresh)", () => {
    it("should refresh tools using downstream OAuth token when connection_token is not set", async () => {
      const connection = await ctx.storage.connections.create({
        id: "conn_oauth_tools",
        organization_id: "org_123",
        created_by: "user_1",
        title: "OAuth MCP",
        connection_type: "HTTP",
        connection_url: "https://example.com/mcp",
        connection_token: null,
        tools: null,
      });

      const tokenStorage = new DownstreamTokenStorage(database.db, vault);
      await tokenStorage.upsert({
        connectionId: connection.id,
        accessToken: "oauth-access-token",
        refreshToken: null,
        scope: null,
        expiresAt: new Date(Date.now() + 60_000),
        clientId: null,
        clientSecret: null,
        tokenEndpoint: null,
      });

      const fetchSpy = vi
        .spyOn(fetchToolsModule, "fetchToolsFromMCP")
        .mockImplementation(async (input) => {
          expect(input.connection_token).toBe("oauth-access-token");
          return {
            tools: [
              {
                name: "COLLECTION_LLM_LIST",
                description: "List models",
                inputSchema: { type: "object" as const },
              },
            ],
            scopes: null,
          };
        });

      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: connection.id, data: {} },
        ctx,
      );

      expect(fetchSpy).toHaveBeenCalled();
      // Tools are no longer stored in the DB — they go to NATS KV cache
      // The connection record should have tools: null
      expect(result.item.tools).toBeNull();
    });
  });

  describe("COLLECTION_CONNECTIONS_UPDATE (credential vault grants)", () => {
    it("derives separate grants for downstream access token and configuration scopes", async () => {
      await ctx.storage.connections.create({
        id: "conn_vault_configuration_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Configuration Target",
        connection_type: "HTTP",
        connection_url: "https://vault-configuration-target.invalid/mcp",
        status: "active",
      });

      const subject = await ctx.storage.connections.create({
        id: "conn_vault_configuration_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Configuration Subject",
        connection_type: "HTTP",
        connection_url: "https://vault-configuration-subject.invalid/mcp",
        status: "active",
      });

      setMockMcpClient({
        callTool: vi.fn().mockResolvedValue({}),
      });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {
            configuration_state: {
              github: {
                __type: "@deco/github",
                value: "conn_vault_configuration_target",
              },
            },
            configuration_scopes: [
              `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              `github::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
            ],
          },
        },
        ctx,
      );

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: "conn_vault_configuration_target",
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: "conn_vault_configuration_target",
          scope: CREDENTIAL_CONFIGURATION_READ_SCOPE,
        }),
      ).resolves.toBe(true);
    });

    it("replaces credential grants and creates a workload token from configuration scopes", async () => {
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Subject",
        connection_type: "HTTP",
        connection_url: "https://subject.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Target",
        connection_type: "HTTP",
        connection_url: "https://target.invalid/mcp",
        connection_token: null,
        tools: null,
      });

      const fetchSpy = vi
        .spyOn(fetchToolsModule, "fetchToolsFromMCP")
        .mockResolvedValue({ tools: null, scopes: null });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {
            configuration_state: {
              github: { __type: "@deco/github", value: target.id },
            },
            configuration_scopes: [
              `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
            ],
          },
        },
        ctx,
      );

      expect(fetchSpy).toHaveBeenCalled();
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);

      const tokenRow = await database.db
        .selectFrom("connection_workload_tokens")
        .select(["id", "revoked_at"])
        .where("organization_id", "=", "org_123")
        .where("subject_connection_id", "=", subject.id)
        .where("revoked_at", "is", null)
        .executeTakeFirst();
      expect(tokenRow).toBeDefined();

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {
            configuration_scopes: [],
          },
        },
        ctx,
      );

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });

    it("restores previous saved config and grants when workload token rotation fails", async () => {
      const previousTarget = await ctx.storage.connections.create({
        id: "conn_vault_rollback_previous_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Rollback Previous Target",
        connection_type: "HTTP",
        connection_url: "https://rollback-previous-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_rollback_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Rollback Subject",
        connection_type: "HTTP",
        connection_url: "https://rollback-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          previous: { value: previousTarget.id },
        },
        configuration_scopes: [
          `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
        ],
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_rollback_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Rollback Target",
        connection_type: "HTTP",
        connection_url: "https://rollback-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: previousTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      vi.spyOn(
        ctx.storage.connectionCredentialVault,
        "createOrRotateWorkloadToken",
      ).mockRejectedValue(new Error("vault unavailable"));

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("vault unavailable");

      const restored = await ctx.storage.connections.findById(subject.id);
      expect(restored?.configuration_state).toEqual({
        previous: { value: previousTarget.id },
      });
      expect(restored?.configuration_scopes).toEqual([
        `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
      ]);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: previousTarget.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });

    it("creates credential grants from auto-discovered configuration scopes", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_vault_auto_scope_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Auto Scope Target",
        connection_type: "HTTP",
        connection_url: "https://auto-scope-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_auto_scope_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Auto Scope Subject",
        connection_type: "HTTP",
        connection_url: "https://auto-scope-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          github: { __type: "@deco/github", value: target.id },
        },
        configuration_scopes: [],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: [`github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`],
      });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {},
        },
        ctx,
      );

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);

      const updated = await ctx.storage.connections.findById(subject.id);
      expect(updated?.configuration_scopes).toEqual([
        `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
      ]);
    });

    it("rejects auto-discovered credential scopes when referenced connection access is denied", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_vault_auto_scope_denied_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Auto Scope Denied Target",
        connection_type: "HTTP",
        connection_url: "https://auto-scope-denied-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_auto_scope_denied_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Auto Scope Denied Subject",
        connection_type: "HTTP",
        connection_url: "https://auto-scope-denied-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          github: { __type: "@deco/github", value: target.id },
        },
        configuration_scopes: [],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: [`github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`],
      });
      vi.spyOn(ctx.access, "check").mockImplementation(
        async (connectionId?: string) => {
          if (connectionId === target.id) {
            throw new Error("denied");
          }
        },
      );

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {},
          },
          ctx,
        ),
      ).rejects.toThrow(`Access denied to referenced connection: ${target.id}`);

      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
      const unchanged = await ctx.storage.connections.findById(subject.id);
      expect(unchanged?.configuration_scopes).toEqual([]);
    });

    it("keeps an existing active workload token on ordinary configuration updates", async () => {
      const firstTarget = await ctx.storage.connections.create({
        id: "conn_vault_no_rotate_target_1",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault No Rotate Target 1",
        connection_type: "HTTP",
        connection_url: "https://no-rotate-target-1.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const secondTarget = await ctx.storage.connections.create({
        id: "conn_vault_no_rotate_target_2",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault No Rotate Target 2",
        connection_type: "HTTP",
        connection_url: "https://no-rotate-target-2.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_no_rotate_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault No Rotate Subject",
        connection_type: "HTTP",
        connection_url: "https://no-rotate-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          github: { __type: "@deco/github", value: firstTarget.id },
        },
        configuration_scopes: [`github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`],
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: firstTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });
      const existingToken =
        await ctx.storage.connectionCredentialVault.createOrRotateWorkloadToken(
          {
            organizationId: "org_123",
            subjectConnectionId: subject.id,
          },
        );

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {
            configuration_state: {
              github: { __type: "@deco/github", value: secondTarget.id },
            },
            configuration_scopes: [
              `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
            ],
          },
        },
        ctx,
      );

      const activeToken =
        await ctx.storage.connectionCredentialVault.findActiveWorkloadToken({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
        });
      expect(activeToken?.id).toBe(existingToken.record.id);
      expect(
        await ctx.storage.connectionCredentialVault.authenticateWorkloadToken(
          existingToken.plaintextToken,
        ),
      ).toMatchObject({
        subjectConnectionId: subject.id,
      });
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: secondTarget.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);
    });

    it("preserves an existing active token on first-run configuration updates", async () => {
      const target = await ctx.storage.connections.create({
        id: "conn_vault_first_run_existing_token_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault First Run Existing Token Target",
        connection_type: "HTTP",
        connection_url: "https://first-run-existing-token-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_first_run_existing_token_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault First Run Existing Token Subject",
        connection_type: "HTTP",
        connection_url: "https://first-run-existing-token-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: null,
        configuration_scopes: [],
      });
      const existingToken =
        await ctx.storage.connectionCredentialVault.createOrRotateWorkloadToken(
          {
            organizationId: "org_123",
            subjectConnectionId: subject.id,
          },
        );
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: subject.id,
          data: {
            configuration_state: {
              github: { __type: "@deco/github", value: target.id },
            },
            configuration_scopes: [
              `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
            ],
          },
        },
        ctx,
      );

      const activeToken =
        await ctx.storage.connectionCredentialVault.findActiveWorkloadToken({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
        });
      expect(activeToken?.id).toBe(existingToken.record.id);
      await expect(
        ctx.storage.connectionCredentialVault.authenticateWorkloadToken(
          existingToken.plaintextToken,
        ),
      ).resolves.toMatchObject({
        subjectConnectionId: subject.id,
      });
      const callback = callTool.mock.calls[0]?.[0];
      expect(callback?.arguments.vault).toBeUndefined();
    });

    it("revokes a newly created workload token and restores config when bootstrap callback fails", async () => {
      const previousTarget = await ctx.storage.connections.create({
        id: "conn_vault_callback_rollback_previous_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Callback Rollback Previous Target",
        connection_type: "HTTP",
        connection_url: "https://callback-rollback-previous-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_callback_rollback_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Callback Rollback Subject",
        connection_type: "HTTP",
        connection_url: "https://callback-rollback-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          previous: { value: previousTarget.id },
        },
        configuration_scopes: [
          `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
        ],
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_callback_rollback_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Callback Rollback Target",
        connection_type: "HTTP",
        connection_url: "https://callback-rollback-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: previousTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      setMockMcpClient({
        callTool: vi.fn().mockRejectedValue(new Error("callback unavailable")),
      });

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("callback unavailable");

      const restored = await ctx.storage.connections.findById(subject.id);
      expect(restored?.configuration_state).toEqual({
        previous: { value: previousTarget.id },
      });
      expect(restored?.configuration_scopes).toEqual([
        `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
      ]);
      await expect(
        ctx.storage.connectionCredentialVault.findActiveWorkloadToken({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
        }),
      ).resolves.toBeNull();
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: previousTarget.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });

    it("restores grants and rethrows when the callback fails with an existing active token", async () => {
      const previousTarget = await ctx.storage.connections.create({
        id: "conn_vault_existing_token_rollback_previous_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Existing Token Rollback Previous Target",
        connection_type: "HTTP",
        connection_url:
          "https://existing-token-rollback-previous-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_existing_token_rollback_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Existing Token Rollback Subject",
        connection_type: "HTTP",
        connection_url: "https://existing-token-rollback-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          previous: { value: previousTarget.id },
        },
        configuration_scopes: [
          `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
        ],
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_existing_token_rollback_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Existing Token Rollback Target",
        connection_type: "HTTP",
        connection_url: "https://existing-token-rollback-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: previousTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });
      const existingToken =
        await ctx.storage.connectionCredentialVault.createOrRotateWorkloadToken(
          {
            organizationId: "org_123",
            subjectConnectionId: subject.id,
          },
        );

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      setMockMcpClient({
        callTool: vi.fn().mockRejectedValue(new Error("callback unavailable")),
      });

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("callback unavailable");

      await expect(
        ctx.storage.connectionCredentialVault.findActiveWorkloadToken({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
        }),
      ).resolves.toMatchObject({ id: existingToken.record.id });
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: previousTarget.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });

    it("restores non-configuration fields when bootstrap callback fails", async () => {
      const previousTarget = await ctx.storage.connections.create({
        id: "conn_vault_full_rollback_previous_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Full Rollback Previous Target",
        connection_type: "HTTP",
        connection_url: "https://full-rollback-previous-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_full_rollback_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Full Rollback Subject",
        connection_type: "HTTP",
        connection_url: "https://full-rollback-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          previous: { value: previousTarget.id },
        },
        configuration_scopes: [
          `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
        ],
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_full_rollback_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Full Rollback Target",
        connection_type: "HTTP",
        connection_url: "https://full-rollback-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: previousTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      setMockMcpClient({
        callTool: vi.fn().mockRejectedValue(new Error("callback unavailable")),
      });

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {
              title: "Changed But Rolled Back",
              connection_url: "https://changed-full-rollback.invalid/mcp",
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("callback unavailable");

      const restored = await ctx.storage.connections.findById(subject.id);
      expect(restored?.title).toBe("Vault Full Rollback Subject");
      expect(restored?.connection_url).toBe(
        "https://full-rollback-subject.invalid/mcp",
      );
      expect(restored?.configuration_state).toEqual({
        previous: { value: previousTarget.id },
      });
      expect(restored?.configuration_scopes).toEqual([
        `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
      ]);
    });

    it("restores grants and revokes a new token when the final connection update fails", async () => {
      const previousTarget = await ctx.storage.connections.create({
        id: "conn_vault_final_update_previous_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Final Update Previous Target",
        connection_type: "HTTP",
        connection_url: "https://final-update-previous-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const subject = await ctx.storage.connections.create({
        id: "conn_vault_final_update_subject",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Final Update Subject",
        connection_type: "HTTP",
        connection_url: "https://final-update-subject.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          previous: { value: previousTarget.id },
        },
        configuration_scopes: [
          `previous::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
        ],
      });
      const target = await ctx.storage.connections.create({
        id: "conn_vault_final_update_target",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Vault Final Update Target",
        connection_type: "HTTP",
        connection_url: "https://final-update-target.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      await ctx.storage.connectionCredentialVault.replaceGrantsForSubject({
        organizationId: "org_123",
        subjectConnectionId: subject.id,
        createdBy: "user_1",
        grants: [
          {
            targetConnectionId: previousTarget.id,
            scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
          },
        ],
      });

      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      setMockMcpClient({
        callTool: vi.fn().mockResolvedValue({}),
      });
      vi.spyOn(ctx.storage.connections, "update").mockRejectedValueOnce(
        new Error("db write failed"),
      );

      await expect(
        COLLECTION_CONNECTIONS_UPDATE.execute(
          {
            id: subject.id,
            data: {
              title: "Changed But Not Persisted",
              configuration_state: {
                github: { __type: "@deco/github", value: target.id },
              },
              configuration_scopes: [
                `github::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
              ],
            },
          },
          ctx,
        ),
      ).rejects.toThrow("db write failed");

      const restored = await ctx.storage.connections.findById(subject.id);
      expect(restored?.title).toBe("Vault Final Update Subject");
      expect(restored?.configuration_state).toEqual({
        previous: { value: previousTarget.id },
      });
      await expect(
        ctx.storage.connectionCredentialVault.findActiveWorkloadToken({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
        }),
      ).resolves.toBeNull();
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: previousTarget.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(true);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: subject.id,
          targetConnectionId: target.id,
          scope: CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });
  });

  describe("VTEX order ingest", () => {
    const ingestUrl = "https://order-ingest.invalid/mcp";
    const original = getSettings();
    let consented = true;
    let readSettings: StudioContext["storage"]["organizationSettings"]["get"];
    beforeAll(() => {
      setGlobalSettings({
        ...original,
        plansEnabled: false,
        orderMonitorIngestUrl: ingestUrl,
        customerLakeUrl: "https://lake.invalid",
        customerLakeAdminPassword: "lake-admin",
        customerLakeTenantSecret: "lake-tenant",
      });
      readSettings = ctx.storage.organizationSettings.get;
      ctx.storage.organizationSettings.get = async () =>
        ({
          ingestion_consent: {
            granted: consented,
            by: "user_1",
            at: new Date().toISOString(),
          },
        }) as never;
    });
    afterAll(() => {
      setGlobalSettings(original);
      ctx.storage.organizationSettings.get = readSettings;
    });

    const keys = { accountName: "store", appKey: "key", appToken: "token" };

    const ingestsBoundTo = async (vtexId: string) => {
      const { items } = await ctx.storage.connections.list("org_123", {
        where: { field: ["connection_url"], operator: "eq", value: ingestUrl },
      });
      return items.filter(
        (c) =>
          (c.configuration_state?.VTEX as { value?: string } | undefined)
            ?.value === vtexId,
      );
    };

    const createVtex = (id: string) =>
      ctx.storage.connections.create({
        id,
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX",
        app_id: "deco/vtex",
        app_name: "vtex",
        connection_type: "HTTP",
        connection_url: `https://${id}.invalid/mcp`,
        connection_token: null,
        tools: null,
      });

    it("installs no ingest in an org that hasn't consented", async () => {
      consented = false;
      try {
        const vtex = await createVtex("conn_vtex_no_consent");
        setMockMcpClient({ callTool: vi.fn().mockResolvedValue({}) });
        vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
          tools: null,
          scopes: null,
        });
        await COLLECTION_CONNECTIONS_UPDATE.execute(
          { id: vtex.id, data: { configuration_state: keys } },
          ctx,
        );
        expect(await ingestsBoundTo(vtex.id)).toEqual([]);
      } finally {
        consented = true;
      }
    });

    it("installs the ingest once the VTEX connection has its keys, and only once", async () => {
      const vtex = await createVtex("conn_vtex_auto_ingest");
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: vtex.id,
          data: { configuration_state: { accountName: "store" } },
        },
        ctx,
      );
      expect(await ingestsBoundTo(vtex.id)).toHaveLength(0);

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: vtex.id, data: { configuration_state: keys } },
        ctx,
      );

      const [ingest, ...rest] = await ingestsBoundTo(vtex.id);
      expect(rest).toHaveLength(0);
      expect(ingest?.id).toBe(orderIngestId(vtex.id));
      expect(ingest?.configuration_scopes).toEqual([
        `VTEX::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
      ]);
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: orderIngestId(vtex.id),
          targetConnectionId: vtex.id,
          scope: CREDENTIAL_CONFIGURATION_READ_SCOPE,
        }),
      ).resolves.toBe(true);
      const install = callTool.mock.calls
        .map((call) => call[0])
        .find((call) => call.arguments.state?.VTEX);
      expect(install?.name).toBe("ON_MCP_CONFIGURATION");
      expect(install?.arguments.firstRun).toBe(true);
      expect(install?.arguments.vault.subjectConnectionId).toBe(
        orderIngestId(vtex.id),
      );

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: vtex.id,
          data: { configuration_state: { ...keys, appToken: "rotated" } },
        },
        ctx,
      );
      expect(await ingestsBoundTo(vtex.id)).toHaveLength(1);
    });

    it("reuses an ingest already bound to the VTEX connection when it is created with keys", async () => {
      const vtexId = "conn_vtex_prebound_ingest";
      await ctx.storage.connections.create({
        id: "conn_ui_installed_ingest",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX order monitoring",
        connection_type: "HTTP",
        connection_url: ingestUrl,
        connection_token: null,
        tools: null,
        configuration_state: { VTEX: { __type: "vtex", value: vtexId } },
        configuration_scopes: [`VTEX::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`],
      });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: vtexId,
            title: "VTEX",
            app_id: "deco/vtex",
            app_name: "vtex",
            connection_type: "HTTP",
            connection_url: "https://vtex-prebound.invalid/mcp",
            connection_token: null,
            configuration_state: keys,
          },
        },
        ctx,
      );

      const ingests = await ingestsBoundTo(vtexId);
      expect(ingests.map((c) => c.id)).toEqual(["conn_ui_installed_ingest"]);
    });

    it("keeps the VTEX save and leaves no ingest behind when the ingest rejects the key", async () => {
      const vtex = await createVtex("conn_vtex_rejected_key");
      setMockMcpClient({
        callTool: vi.fn(async (call: { arguments: { state?: object } }) =>
          call.arguments.state && "VTEX" in call.arguments.state
            ? {
                isError: true,
                content: [{ type: "text", text: "VTEX 401 Unauthorized" }],
              }
            : {},
        ),
      });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: vtex.id, data: { configuration_state: keys } },
        ctx,
      );

      expect(result.item.configuration_state).toMatchObject(keys);
      expect(await ingestsBoundTo(vtex.id)).toHaveLength(0);
      await expect(
        ctx.storage.connections.findById(orderIngestId(vtex.id)),
      ).resolves.toBeNull();
      await expect(
        ctx.storage.connectionCredentialVault.hasGrant({
          organizationId: "org_123",
          subjectConnectionId: orderIngestId(vtex.id),
          targetConnectionId: vtex.id,
          scope: CREDENTIAL_CONFIGURATION_READ_SCOPE,
        }),
      ).resolves.toBe(false);
    });
  });

  describe("Shopify order ingest", () => {
    const vtexIngestUrl = "https://order-ingest.invalid/mcp";
    const ingestUrl = "https://order-ingest.invalid/shopify/mcp";
    const scopes = [
      `SHOPIFY::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
      `SHOPIFY::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
    ];
    const original = getSettings();
    const monitorSettings = (orderMonitorIngestUrl: string) => ({
      ...original,
      plansEnabled: false,
      orderMonitorIngestUrl,
      customerLakeUrl: "https://lake.invalid",
      customerLakeAdminPassword: "lake-admin",
      customerLakeTenantSecret: "lake-tenant",
    });
    let inert: Pick<
      StudioContext["storage"],
      | "organizationSettings"
      | "virtualMcps"
      | "automations"
      | "triggerCallbackTokens"
    >;
    beforeAll(async () => {
      setGlobalSettings(monitorSettings(vtexIngestUrl));
      // The flag is read from the org's real settings row, and deleting a
      // connection reads what else refers to it.
      const { storage } = ctx;
      inert = {
        organizationSettings: storage.organizationSettings,
        virtualMcps: storage.virtualMcps,
        automations: storage.automations,
        triggerCallbackTokens: storage.triggerCallbackTokens,
      };
      storage.organizationSettings = new OrganizationSettingsStorage(
        database.db,
      );
      await storage.organizationSettings.setIngestionConsent("org_123", {
        granted: true,
        by: "user_1",
        at: new Date().toISOString(),
      });
      storage.virtualMcps = new VirtualMCPStorage(database.db);
      storage.automations = createAutomationsStorage(database.db);
      storage.triggerCallbackTokens = new KyselyTriggerCallbackTokenStorage(
        database.db,
      );
      // A flag turning on installs as each connection's creator, through the
      // context the app wires for it: here, this org's.
      setOrderIngestBackfillRuntime({
        db: database.db,
        contextFactory: async (organizationId) =>
          organizationId === "org_123" ? ctx : null,
      });
    });
    afterAll(() => {
      setGlobalSettings(original);
      Object.assign(ctx.storage, inert);
    });

    const setFlag = (on: boolean) =>
      ctx.storage.organizationSettings.upsert("org_123", {
        flags: { order_monitor_shopify: on },
      });

    const store = { storeDomain: "store.example.com", apiVersion: "2026-01" };

    const ingestsAt = async (url: string) =>
      (
        await ctx.storage.connections.list("org_123", {
          where: { field: ["connection_url"], operator: "eq", value: url },
        })
      ).items;
    const ingestsBoundTo = async (shopifyId: string) =>
      (await ingestsAt(ingestUrl)).filter(
        (c) =>
          (c.configuration_state?.SHOPIFY as { value?: string } | undefined)
            ?.value === shopifyId,
      );
    const hasGrants = (shopifyId: string) =>
      Promise.all(
        [
          CREDENTIAL_CONFIGURATION_READ_SCOPE,
          CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
        ].map((scope) =>
          ctx.storage.connectionCredentialVault.hasGrant({
            organizationId: "org_123",
            subjectConnectionId: orderIngestId(shopifyId),
            targetConnectionId: shopifyId,
            scope,
          }),
        ),
      );

    const createShopify = (
      id: string,
      fields: {
        configuration_state?: Record<string, unknown>;
        connection_token?: string | null;
      } = {},
    ) =>
      ctx.storage.connections.create({
        id,
        organization_id: "org_123",
        created_by: "user_1",
        title: "Shopify",
        app_id: "deco/shopify",
        app_name: "shopify",
        connection_type: "HTTP",
        connection_url: `https://${id.replaceAll("_", "-")}.invalid/mcp`,
        connection_token: null,
        tools: null,
        ...fields,
      });

    /** The ingest answers every configuration save; the calls made to it are kept. */
    const mockIngest = () => {
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      return () =>
        callTool.mock.calls
          .map((call) => call[0])
          .filter((call) => call.arguments.state?.SHOPIFY);
    };

    it("installs nothing while the org's flag is off", async () => {
      await setFlag(false);
      const shopify = await createShopify("conn_shopify_flag_off");
      const installs = mockIngest();

      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: shopify.id,
          data: {
            configuration_state: store,
            connection_token: "static-token",
          },
        },
        ctx,
      );

      expect(result.item.configuration_state).toMatchObject(store);
      expect(await ingestsAt(ingestUrl)).toHaveLength(0);
      await expect(
        ctx.storage.connections.findById(orderIngestId(shopify.id)),
      ).resolves.toBeNull();
      expect(installs()).toHaveLength(0);
    });

    it("installs the ingest once the Shopify connection has its store and token, and only once", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_auto_ingest");
      const installs = mockIngest();

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: shopify.id, data: { configuration_state: store } },
        ctx,
      );
      expect(await ingestsBoundTo(shopify.id)).toHaveLength(0);

      // The token alone: no configuration change, and still the save that completes it.
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: shopify.id, data: { connection_token: "static-token" } },
        ctx,
      );

      const [ingest, ...rest] = await ingestsBoundTo(shopify.id);
      expect(rest).toHaveLength(0);
      expect(ingest).toMatchObject({
        id: orderIngestId(shopify.id),
        title: "Shopify order monitoring",
        connection_type: "HTTP",
        connection_url: ingestUrl,
        configuration_state: {
          SHOPIFY: { __type: "shopify", value: shopify.id },
        },
        configuration_scopes: scopes,
        status: "active",
      });
      expect(await hasGrants(shopify.id)).toEqual([true, true]);
      const [install, ...others] = installs();
      expect(others).toHaveLength(0);
      expect(install?.name).toBe("ON_MCP_CONFIGURATION");
      expect(install?.arguments.scopes).toEqual(scopes);
      expect(install?.arguments.firstRun).toBe(true);
      expect(install?.arguments.vault.subjectConnectionId).toBe(
        orderIngestId(shopify.id),
      );
      // Nothing of it lands at VTEX's URL.
      expect(
        (await ingestsAt(vtexIngestUrl)).filter(
          (c) => c.id === orderIngestId(shopify.id),
        ),
      ).toHaveLength(0);

      // A save that changes nothing the ingest leases leaves it alone.
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: shopify.id, data: { configuration_state: store } },
        ctx,
      );
      expect(await ingestsBoundTo(shopify.id)).toHaveLength(1);
      expect(installs()).toHaveLength(1);
    });

    it("configures the bound ingest again when the store or a credential changes", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_reconfigured");
      const installs = mockIngest();
      const save = (data: {
        configuration_state?: Record<string, unknown>;
        connection_token?: string;
      }) =>
        COLLECTION_CONNECTIONS_UPDATE.execute({ id: shopify.id, data }, ctx);

      await save({ configuration_state: store, connection_token: "token-1" });
      expect(installs()).toHaveLength(1);

      // Another store: its webhooks are registered on the old one.
      await save({
        configuration_state: { ...store, storeDomain: "other.example.com" },
      });
      // Another app's token.
      await save({ connection_token: "token-2" });
      // The app's client credentials.
      await save({
        configuration_state: {
          ...store,
          storeDomain: "other.example.com",
          clientId: "client-id",
          clientSecret: "client-secret",
        },
      });

      const calls = installs();
      expect(calls).toHaveLength(4);
      for (const again of calls.slice(1)) {
        expect(again.name).toBe("ON_MCP_CONFIGURATION");
        expect(again.arguments.state).toEqual({
          SHOPIFY: { __type: "shopify", value: shopify.id },
        });
        expect(again.arguments.scopes).toEqual(scopes);
        // The ingest already holds its vault token: no second install.
        expect(again.arguments.firstRun).toBe(false);
        expect(again.arguments.vault).toBeUndefined();
      }
      expect((await ingestsBoundTo(shopify.id)).map((c) => c.id)).toEqual([
        orderIngestId(shopify.id),
      ]);
      expect(await hasGrants(shopify.id)).toEqual([true, true]);

      // The same values again, the masked secret included: nothing to redo.
      await save({
        configuration_state: {
          ...store,
          storeDomain: "other.example.com",
          clientId: "client-id",
          clientSecret: SECRET_CONFIGURATION_PLACEHOLDER,
        },
      });
      expect(installs()).toHaveLength(4);
    });

    it("configures a bound ingest again when the org consents again", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_resumed");
      const installs = mockIngest();
      const ofStore = () =>
        installs().filter(
          (call) => call.arguments.state.SHOPIFY.value === shopify.id,
        ).length;
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: shopify.id,
          data: { configuration_state: store, connection_token: "token-1" },
        },
        ctx,
      );
      const before = ofStore();
      await installAllOrderIngests("org_123");
      expect(ofStore()).toBe(before + 1);
    });

    it("installs the GA4 reports ingest with its property, again when that changes, and removes it with the connection", async () => {
      const ga = await ctx.storage.connections.create({
        id: "conn_ga_auto_ingest",
        organization_id: "org_123",
        created_by: "user_1",
        title: "Google Analytics",
        app_id: "deco/google-analytics",
        app_name: "google-analytics",
        connection_type: "HTTP",
        connection_url: "https://ga.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      const installs = () =>
        callTool.mock.calls.filter(([call]) => call.arguments.state?.GA).length;
      const saveProperty = (propertyId: string) =>
        COLLECTION_CONNECTIONS_UPDATE.execute(
          { id: ga.id, data: { configuration_state: { propertyId } } },
          ctx,
        );
      const ingest = () =>
        ctx.storage.connections.findById(orderIngestId(ga.id));

      await saveProperty("1");
      expect(await ingest()).toMatchObject({
        title: "Google Analytics reports",
        connection_url: new URL("/ga/mcp", vtexIngestUrl).toString(),
        configuration_state: {
          GA: { __type: "google-analytics", value: ga.id },
        },
      });
      expect(installs()).toBe(1);
      await saveProperty("2");
      expect(installs()).toBe(2);

      await COLLECTION_CONNECTIONS_DELETE.execute({ id: ga.id }, ctx);
      expect(await ingest()).toBeNull();
    });

    it("keeps the ingest, its grants and the save when configuring it again fails", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_reconfigure_fails");
      mockIngest();
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: shopify.id,
          data: { configuration_state: store, connection_token: "token-1" },
        },
        ctx,
      );
      expect(await ingestsBoundTo(shopify.id)).toHaveLength(1);

      setMockMcpClient({
        callTool: vi.fn(async (call: { arguments: { state?: object } }) =>
          call.arguments.state && "SHOPIFY" in call.arguments.state
            ? {
                isError: true,
                content: [{ type: "text", text: "Shopify 401 Unauthorized" }],
              }
            : {},
        ),
      });
      const changed = { ...store, storeDomain: "other.example.com" };
      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: shopify.id, data: { configuration_state: changed } },
        ctx,
      );

      expect(result.item.configuration_state).toMatchObject(changed);
      expect((await ingestsBoundTo(shopify.id)).map((c) => c.id)).toEqual([
        orderIngestId(shopify.id),
      ]);
      expect(await hasGrants(shopify.id)).toEqual([true, true]);
    });

    it("leaves a bound VTEX ingest alone when its key changes", async () => {
      await setFlag(true);
      const vtex = await ctx.storage.connections.create({
        id: "conn_vtex_key_rotated",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX",
        app_id: "deco/vtex",
        app_name: "vtex",
        connection_type: "HTTP",
        connection_url: "https://vtex-key-rotated.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });
      const keys = { accountName: "store", appKey: "key", appToken: "token" };
      const binds = () =>
        callTool.mock.calls
          .map((call) => call[0])
          .filter((call) => call.arguments.state?.VTEX);

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        { id: vtex.id, data: { configuration_state: keys } },
        ctx,
      );
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: vtex.id,
          data: {
            configuration_state: { ...keys, appKey: "key-2", appToken: "x" },
          },
        },
        ctx,
      );

      expect(binds()).toHaveLength(1);
    });

    it("deletes a store connection's order ingest with it, on either platform", async () => {
      await setFlag(true);
      mockIngest();
      const shopify = await createShopify("conn_shopify_deleted");
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: shopify.id,
          data: { configuration_state: store, connection_token: "token-1" },
        },
        ctx,
      );
      const vtexId = "conn_vtex_deleted";
      await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: vtexId,
            title: "VTEX",
            app_id: "deco/vtex",
            app_name: "vtex",
            connection_type: "HTTP",
            connection_url: "https://vtex-deleted.invalid/mcp",
            connection_token: null,
            configuration_state: {
              accountName: "store",
              appKey: "key",
              appToken: "token",
            },
          },
        },
        ctx,
      );
      // One the Monitor's own dialog installed: any id, bound by its state.
      const dialogIngest = await ctx.storage.connections.create({
        id: "conn_dialog_installed_ingest",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX order monitoring",
        connection_type: "HTTP",
        connection_url: vtexIngestUrl,
        connection_token: null,
        tools: null,
        configuration_state: { VTEX: { __type: "vtex", value: vtexId } },
      });
      // Another store's ingest, and a connection that only shares the id shape.
      const bystander = await createShopify("conn_shopify_bystander");
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: bystander.id,
          data: { configuration_state: store, connection_token: "token-1" },
        },
        ctx,
      );
      const lookalike = await ctx.storage.connections.create({
        id: orderIngestId("conn_shopify_lookalike"),
        organization_id: "org_123",
        created_by: "user_1",
        title: "Not an ingest",
        connection_type: "HTTP",
        connection_url: "https://lookalike.invalid/mcp",
        connection_token: null,
        tools: null,
      });
      const lookalikeStore = await createShopify("conn_shopify_lookalike");
      const exists = async (id: string) =>
        (await ctx.storage.connections.findById(id)) !== null;
      for (const id of [
        orderIngestId(shopify.id),
        orderIngestId(vtexId),
        dialogIngest.id,
      ]) {
        expect(await exists(id)).toBe(true);
      }

      await COLLECTION_CONNECTIONS_DELETE.execute({ id: shopify.id }, ctx);
      await COLLECTION_CONNECTIONS_DELETE.execute({ id: vtexId }, ctx);
      await COLLECTION_CONNECTIONS_DELETE.execute(
        { id: lookalikeStore.id },
        ctx,
      );

      expect(await exists(shopify.id)).toBe(false);
      expect(await exists(orderIngestId(shopify.id))).toBe(false);
      expect(await exists(vtexId)).toBe(false);
      expect(await exists(orderIngestId(vtexId))).toBe(false);
      expect(await exists(dialogIngest.id)).toBe(false);
      // Not bound to a deleted store: untouched.
      expect(await exists(orderIngestId(bystander.id))).toBe(true);
      expect(await exists(lookalike.id)).toBe(true);
    });

    it("installs it for a connection created with the app's client credentials and no token", async () => {
      await setFlag(true);
      const installs = mockIngest();
      const shopifyId = "conn_shopify_client_credentials";

      await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: shopifyId,
            title: "Shopify",
            app_id: "deco/shopify",
            app_name: "shopify",
            connection_type: "HTTP",
            connection_url: "https://shopify-client-credentials.invalid/mcp",
            connection_token: null,
            configuration_state: {
              ...store,
              clientId: "client-id",
              clientSecret: "client-secret",
            },
          },
        },
        ctx,
      );

      expect((await ingestsBoundTo(shopifyId)).map((c) => c.id)).toEqual([
        orderIngestId(shopifyId),
      ]);
      expect(await hasGrants(shopifyId)).toEqual([true, true]);
      expect(installs()).toHaveLength(1);
    });

    it("never returns the client secret, and keeps it when the placeholder comes back", async () => {
      await setFlag(false);
      mockIngest();
      const credentials = {
        ...store,
        clientId: "client-id",
        clientSecret: "client-secret",
      };
      const stored = async (id: string) =>
        (await ctx.storage.connections.findById(id))?.configuration_state;

      const created = await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: "conn_shopify_masked_secret",
            title: "Shopify",
            app_id: "deco/shopify",
            app_name: "shopify",
            connection_type: "HTTP",
            connection_url: "https://shopify-masked-secret.invalid/mcp",
            connection_token: null,
            configuration_state: credentials,
          },
        },
        ctx,
      );
      const id = created.item.id;
      const masked = {
        ...credentials,
        clientSecret: SECRET_CONFIGURATION_PLACEHOLDER,
      };
      expect(created.item.configuration_state).toEqual(masked);
      expect(
        (await COLLECTION_CONNECTIONS_GET.execute({ id }, ctx)).item
          ?.configuration_state,
      ).toEqual(masked);
      expect(
        (await COLLECTION_CONNECTIONS_LIST.execute({}, ctx)).items.find(
          (c) => c.id === id,
        )?.configuration_state,
      ).toEqual(masked);
      expect(await stored(id)).toEqual(credentials);

      // An edit that leaves the secret blank sends the placeholder back.
      const edited = await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id,
          data: { configuration_state: { ...masked, clientId: "client-id-2" } },
        },
        ctx,
      );
      expect(edited.item.configuration_state).toEqual({
        ...masked,
        clientId: "client-id-2",
      });
      expect(await stored(id)).toEqual({
        ...credentials,
        clientId: "client-id-2",
      });

      // Back to a static token: the pair leaves the state, secret included.
      const cleared = await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id,
          data: {
            configuration_state: store,
            connection_token: "static-token",
          },
        },
        ctx,
      );
      expect(cleared.item.configuration_state).toEqual(store);
      expect(await stored(id)).toEqual(store);
    });

    it("installs nothing for a connection missing its store or every credential", async () => {
      await setFlag(true);
      const installs = mockIngest();
      const noStore = await createShopify("conn_shopify_no_store", {
        connection_token: "static-token",
      });
      const noCredential = await createShopify("conn_shopify_no_credential");

      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: noStore.id,
          data: { configuration_state: { storeDomain: "", apiVersion: "x" } },
        },
        ctx,
      );
      await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: noCredential.id,
          data: {
            configuration_state: { ...store, clientId: "client-id" },
            connection_token: "",
          },
        },
        ctx,
      );

      expect(await ingestsBoundTo(noStore.id)).toHaveLength(0);
      expect(await ingestsBoundTo(noCredential.id)).toHaveLength(0);
      expect(installs()).toHaveLength(0);
    });

    it("keeps the Shopify save and leaves no ingest behind when the ingest rejects it", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_rejected");
      setMockMcpClient({
        callTool: vi.fn(async (call: { arguments: { state?: object } }) =>
          call.arguments.state && "SHOPIFY" in call.arguments.state
            ? {
                isError: true,
                content: [{ type: "text", text: "Shopify 401 Unauthorized" }],
              }
            : {},
        ),
      });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      const result = await COLLECTION_CONNECTIONS_UPDATE.execute(
        {
          id: shopify.id,
          data: {
            configuration_state: store,
            connection_token: "static-token",
          },
        },
        ctx,
      );

      expect(result.item.configuration_state).toMatchObject(store);
      expect(result.item.has_connection_token).toBe(true);
      expect(await ingestsBoundTo(shopify.id)).toHaveLength(0);
      await expect(
        ctx.storage.connections.findById(orderIngestId(shopify.id)),
      ).resolves.toBeNull();
      expect(await hasGrants(shopify.id)).toEqual([false, false]);
    });

    it("installs nothing when the configured ingest URL gives no Shopify one", async () => {
      await setFlag(true);
      const shopify = await createShopify("conn_shopify_bad_ingest_url");
      const installs = mockIngest();
      const before = (await ctx.storage.connections.list("org_123")).totalCount;
      try {
        for (const url of ["not a url", ingestUrl]) {
          setGlobalSettings(monitorSettings(url));
          await COLLECTION_CONNECTIONS_UPDATE.execute(
            {
              id: shopify.id,
              data: {
                configuration_state: { ...store, apiVersion: url },
                connection_token: "static-token",
              },
            },
            ctx,
          );
        }
      } finally {
        setGlobalSettings(monitorSettings(vtexIngestUrl));
      }

      expect(installs()).toHaveLength(0);
      expect((await ctx.storage.connections.list("org_123")).totalCount).toBe(
        before,
      );
    });

    it("leaves a VTEX connection's ingest as it is, with the flag on", async () => {
      await setFlag(true);
      const vtexId = "conn_vtex_beside_shopify";
      const callTool = vi.fn().mockResolvedValue({});
      setMockMcpClient({ callTool });
      vi.spyOn(fetchToolsModule, "fetchToolsFromMCP").mockResolvedValue({
        tools: null,
        scopes: null,
      });

      await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            id: vtexId,
            title: "VTEX",
            app_id: "deco/vtex",
            app_name: "vtex",
            connection_type: "HTTP",
            connection_url: "https://vtex-beside-shopify.invalid/mcp",
            connection_token: null,
            configuration_state: {
              accountName: "store",
              appKey: "key",
              appToken: "token",
            },
          },
        },
        ctx,
      );

      const ingest = await ctx.storage.connections.findById(
        orderIngestId(vtexId),
      );
      expect(ingest).toMatchObject({
        title: "VTEX order monitoring",
        connection_url: vtexIngestUrl,
        configuration_state: { VTEX: { __type: "vtex", value: vtexId } },
        configuration_scopes: [`VTEX::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`],
      });
    });

    it("installs it on the org's existing Shopify connections when the flag turns on, and only then", async () => {
      await setFlag(false);
      const ready = await createShopify("conn_shopify_existing", {
        configuration_state: store,
        connection_token: "static-token",
      });
      const incomplete = await createShopify("conn_shopify_existing_no_token", {
        configuration_state: store,
      });
      // A VTEX connection whose ingest is gone: turning Shopify on must not bring it back.
      const vtex = await ctx.storage.connections.create({
        id: "conn_vtex_without_ingest",
        organization_id: "org_123",
        created_by: "user_1",
        title: "VTEX",
        app_id: "deco/vtex",
        app_name: "vtex",
        connection_type: "HTTP",
        connection_url: "https://vtex-without-ingest.invalid/mcp",
        connection_token: null,
        tools: null,
        configuration_state: {
          accountName: "store",
          appKey: "key",
          appToken: "token",
        },
      });
      const installs = mockIngest();
      const turnOn = () =>
        ORGANIZATION_SETTINGS_UPDATE.execute(
          { organizationId: "org_123", flags: { order_monitor_shopify: true } },
          ctx,
        );

      // Another flag's update installs nothing.
      await ORGANIZATION_SETTINGS_UPDATE.execute(
        { organizationId: "org_123", flags: { voice_mode: true } },
        ctx,
      );
      expect(await ingestsBoundTo(ready.id)).toHaveLength(0);

      const result = await turnOn();
      expect(result.flags?.order_monitor_shopify).toBe(true);
      expect((await ingestsBoundTo(ready.id)).map((c) => c.id)).toEqual([
        orderIngestId(ready.id),
      ]);
      expect(await ingestsBoundTo(incomplete.id)).toHaveLength(0);
      await expect(
        ctx.storage.connections.findById(orderIngestId(vtex.id)),
      ).resolves.toBeNull();
      expect(
        installs().filter(
          (call) => call.arguments.state.SHOPIFY.value === ready.id,
        ),
      ).toHaveLength(1);

      // Already on: an ingest removed since is not installed again.
      await ctx.storage.connections.delete(orderIngestId(ready.id));
      await turnOn();
      expect(await ingestsBoundTo(ready.id)).toHaveLength(0);
    });

    it("installs for one org's Shopify connections only, whoever turned its flag on", async () => {
      const installShopifyOrderIngests = (organizationId: string) =>
        installOrderIngestsForFlagsTurnedOn(
          organizationId,
          {},
          { order_monitor_shopify: true },
        );
      await setFlag(true);
      const mine = await createShopify("conn_shopify_flag_on_mine", {
        configuration_state: store,
        connection_token: "static-token",
      });
      // Another org's connection, as complete as this one's.
      const theirs = await ctx.storage.connections.create({
        id: "conn_shopify_flag_on_theirs",
        organization_id: "org_456",
        created_by: "user_1",
        title: "Shopify",
        app_id: "deco/shopify",
        app_name: "shopify",
        connection_type: "HTTP",
        connection_url: "https://shopify-flag-on-theirs.invalid/mcp",
        connection_token: "static-token",
        tools: null,
        configuration_state: store,
      });
      const installs = mockIngest();

      // What the deployment admin's flag editor calls: no caller of the org's.
      await installShopifyOrderIngests("org_123");

      expect((await ingestsBoundTo(mine.id)).map((c) => c.id)).toEqual([
        orderIngestId(mine.id),
      ]);
      await expect(
        ctx.storage.connections.findById(orderIngestId(theirs.id)),
      ).resolves.toBeNull();
      // Every connection of the org still without one gets it; no other org's.
      const installed = installs().map(
        (call) => call.arguments.state.SHOPIFY.value,
      );
      expect(installed).toContain(mine.id);
      expect(installed).not.toContain(theirs.id);

      // An org no context can be made for: nothing installed, nothing thrown.
      await installShopifyOrderIngests("org_456");
      await expect(
        ctx.storage.connections.findById(orderIngestId(theirs.id)),
      ).resolves.toBeNull();
      await installShopifyOrderIngests("org_that_does_not_exist");
    });
  });

  describe("COLLECTION_CONNECTIONS_LIST", () => {
    it("should list all connections in organization", async () => {
      const result = await COLLECTION_CONNECTIONS_LIST.execute({}, ctx);

      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.every((c) => c.organization_id === "org_123")).toBe(
        true,
      );
    });

    it("should include connection details", async () => {
      const result = await COLLECTION_CONNECTIONS_LIST.execute({}, ctx);

      const conn = result.items[0];
      expect(conn).toHaveProperty("id");
      expect(conn).toHaveProperty("title");
      expect(conn).toHaveProperty("organization_id");
      expect(conn).toHaveProperty("connection_type");
      expect(conn).toHaveProperty("connection_url");
      expect(conn).toHaveProperty("status");
    });
  });

  describe("COLLECTION_CONNECTIONS_GET", () => {
    it("should get connection by ID", async () => {
      const created = await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            title: "Get Test",
            connection_type: "HTTP",
            connection_url: "https://get-test.invalid",
          },
        },
        ctx,
      );

      const result = await COLLECTION_CONNECTIONS_GET.execute(
        {
          id: created.item.id,
        },
        ctx,
      );

      expect(result.item?.id).toBe(created.item.id);
      expect(result.item?.title).toBe("Get Test");
    });

    it("should return null when connection not found", async () => {
      const result = await COLLECTION_CONNECTIONS_GET.execute(
        {
          id: "conn_nonexistent",
        },
        ctx,
      );

      expect(result.item).toBeNull();
    });
  });

  describe("COLLECTION_CONNECTIONS_DELETE", () => {
    // Delete test removed - was timing out due to network calls
  });

  describe("CONNECTION_TEST", () => {
    it("should test connection health", async () => {
      const created = await COLLECTION_CONNECTIONS_CREATE.execute(
        {
          data: {
            title: "Test Health",
            connection_type: "HTTP",
            connection_url: "https://this-will-fail.invalid",
          },
        },
        ctx,
      );

      const result = await CONNECTION_TEST.execute(
        {
          id: created.item.id,
        },
        ctx,
      );

      expect(result.id).toBe(created.item.id);
      expect(result.healthy).toBe(false);
      expect(typeof result.latencyMs).toBe("number");
    });

    it("should not connect to a private-network URL", async () => {
      const created = await ctx.storage.connections.create({
        organization_id: "org_123",
        created_by: "user_1",
        title: "Private target",
        connection_type: "HTTP",
        connection_url: "http://169.254.169.254/latest/meta-data/",
      });

      const result = await CONNECTION_TEST.execute({ id: created.id }, ctx);

      expect(result).toMatchObject({ healthy: false, reason: "blocked_url" });
    });

    it("should throw when connection not found", async () => {
      await expect(
        CONNECTION_TEST.execute(
          {
            id: "conn_nonexistent",
          },
          ctx,
        ),
      ).rejects.toThrow("Connection not found");
    });
  });
});
