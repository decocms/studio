import { describe, expect, it } from "bun:test";
import {
  type StudioContext,
  getOrganizationId,
  getUserId,
  isAuthenticated,
  requireAuth,
  requireOrganization,
} from "./studio-context";

// Helper to create mock context
const createMockContext = (
  overrides?: Partial<StudioContext>,
): StudioContext => ({
  timings: {
    measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
  },
  auth: {},
  storage: {
    connections: null as never,
    connectionCredentialVault: null as never,
    organizationBilling: null as never,
    organizationSettings: null as never,
    gitProviderAccounts: null as never,
    gitProviderAccountCredentials: null as never,
    gitProviderOAuthStates: null as never,
    githubConnectFlows: null as never,
    repositories: null as never,
    userModelPreferences: null as never,
    monitoring: null as never,
    virtualMcps: null as never,
    users: null as never,
    threads: null as never,
    asyncResearchJobs: null as never,
    tags: null as never,
    sprints: null as never,
    planGoals: null as never,
    planEngine: null as never,
    planEngineKnowledge: null as never,
    planEngineCosts: null as never,
    projectSidebar: null as never,
    experiments: null as never,
    aiProviderKeys: null as never,
    secrets: null as never,
    orgFileConfigs: null as never,
    orgSites: null as never,
    cmsDrafts: null as never,
    projectDrafts: null as never,
    decofilePendingBlocks: null as never,
    orgRepoSyncs: null as never,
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
  vault: null as never,
  authInstance: null as never,
  boundAuth: {
    hasPermission: async () => false,
    organization: {
      create: async () => ({ data: null, error: null }),
      update: async () => ({ data: null, error: null }),
      delete: async () => {},
      get: async () => ({ data: null, error: null }),
      list: async () => ({ data: [], error: null }),
      addMember: async () => ({ data: null, error: null }),
      removeMember: async () => {},
      updateMemberRole: async () => ({ data: null, error: null }),
    },
  } as never,
  access: null as never,
  db: null as never,
  tracer: null as never,
  meter: null as never,
  baseUrl: "https://studio.example.com",
  metadata: {
    requestId: "req_123",
    timestamp: new Date(),
  },
  objectStorage: null as never,
  orgFs: null,
  aiProviders: null as never,
  createMCPProxy: async () => ({}) as never,
  getOrCreateClient: async () => ({}) as never,
  pendingRevalidations: [],
  ...overrides,
});

describe("StudioContext Utilities", () => {
  describe("getOrganizationId", () => {
    it("should return organization ID when defined", () => {
      const ctx = createMockContext({
        organization: { id: "org_1", slug: "test-org", name: "Test Org" },
      });
      expect(getOrganizationId(ctx)).toBe("org_1");
    });

    it("should return null when organization is undefined", () => {
      const ctx = createMockContext();
      expect(getOrganizationId(ctx)).toBeNull();
    });
  });

  describe("requireOrganization", () => {
    it("should return organization when defined", () => {
      const organization = { id: "org_1", slug: "test-org", name: "Test Org" };
      const ctx = createMockContext({ organization });
      expect(requireOrganization(ctx)).toEqual(organization);
    });

    it("should throw when organization is undefined", () => {
      const ctx = createMockContext();
      expect(() => requireOrganization(ctx)).toThrow(
        "This operation requires organization scope",
      );
    });
  });

  describe("getUserId", () => {
    it("should return user ID when user is authenticated", () => {
      const ctx = createMockContext({
        auth: {
          user: {
            id: "user_1",
            email: "[email protected]",
            name: "Test",
            role: "user",
          },
        },
      });
      expect(getUserId(ctx)).toBe("user_1");
    });

    it("should return API key userId when API key is used", () => {
      const ctx = createMockContext({
        auth: {
          apiKey: {
            id: "key_1",
            name: "Test Key",
            userId: "user_2",
          },
        },
      });
      expect(getUserId(ctx)).toBe("user_2");
    });

    it("should prefer user ID over API key userId", () => {
      const ctx = createMockContext({
        auth: {
          user: {
            id: "user_1",
            email: "[email protected]",
            name: "Test",
            role: "user",
          },
          apiKey: {
            id: "key_1",
            name: "Test Key",
            userId: "user_2",
          },
        },
      });
      expect(getUserId(ctx)).toBe("user_1");
    });

    it("should return undefined when not authenticated", () => {
      const ctx = createMockContext();
      expect(getUserId(ctx)).toBeUndefined();
    });
  });

  describe("isAuthenticated", () => {
    it("should return true when user is authenticated", () => {
      const ctx = createMockContext({
        auth: {
          user: {
            id: "user_1",
            email: "[email protected]",
            name: "Test",
            role: "user",
          },
        },
      });
      expect(isAuthenticated(ctx)).toBe(true);
    });

    it("should return true when API key is used", () => {
      const ctx = createMockContext({
        auth: {
          apiKey: {
            id: "key_1",
            name: "Test",
            userId: "user_1",
          },
        },
      });
      expect(isAuthenticated(ctx)).toBe(true);
    });

    it("should return false when not authenticated", () => {
      const ctx = createMockContext();
      expect(isAuthenticated(ctx)).toBe(false);
    });
  });

  describe("requireAuth", () => {
    it("should not throw when authenticated with user", () => {
      const ctx = createMockContext({
        auth: {
          user: {
            id: "user_1",
            email: "[email protected]",
            name: "Test",
            role: "user",
          },
        },
      });
      expect(() => requireAuth(ctx)).not.toThrow();
    });

    it("should not throw when authenticated with API key", () => {
      const ctx = createMockContext({
        auth: {
          apiKey: {
            id: "key_1",
            name: "Test",
            userId: "user_1",
          },
        },
      });
      expect(() => requireAuth(ctx)).not.toThrow();
    });

    it("should throw when not authenticated", () => {
      const ctx = createMockContext();
      expect(() => requireAuth(ctx)).toThrow("Authentication required");
    });
  });
});
