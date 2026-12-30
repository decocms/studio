/**
 * Test scaffolding for thread tool tests. Mirrors the manual context
 * construction in `connection/connection-tools.test.ts`, but only wires the
 * storage modules the thread tools touch (threads, virtualMcps, taskBoard,
 * connections).
 *
 * `taskBoard` and `connections` are REAL, not `null as never` stubs:
 * GLOBAL_SEARCH searches threads, task-board cards and connections in one
 * call, so a stub would only move the failure from "undefined is not an
 * object" to a null dereference one frame later. A real storage over the same
 * test database also lets a caller seed rows and assert on those halves of the
 * result.
 */

import { vi } from "bun:test";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import type { StudioDatabase } from "../../database";
import { CredentialVault } from "../../encryption/credential-vault";
import {
  SqlThreadStorage,
  OrgScopedThreadStorage,
} from "../../storage/threads";
import { VirtualMCPStorage } from "../../storage/virtual";
import { TaskBoardStorage } from "../../storage/task-board";
import { ConnectionStorage } from "../../storage/connection";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";

const ORG_ID = "org_test";
const USER_ID = "user_test";

export interface ThreadTestEnv {
  database: StudioDatabase;
  ctx: StudioContext;
  orgId: string;
  userId: string;
  close: () => Promise<void>;
}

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
    apiKey: {
      create: vi.fn(),
      list: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  }) as unknown as BoundAuthClient;

export async function buildThreadTestContext(): Promise<ThreadTestEnv> {
  const database = await connectTestPgDatabase();
  await resetTestPgDatabase(database);
  await seedCommonTestPgFixtures(database);

  const vault = new CredentialVault(CredentialVault.generateKey());
  const sqlThreads = new SqlThreadStorage(database.db);
  const threads = new OrgScopedThreadStorage(sqlThreads, ORG_ID);
  const virtualMcps = new VirtualMCPStorage(database.db);
  const taskBoard = new TaskBoardStorage(database.db);
  const connections = new ConnectionStorage(database.db, vault);

  const ctx = {
    timings: {
      measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
    },
    auth: {
      user: {
        id: USER_ID,
        email: "[email protected]",
        name: "T",
        role: "admin",
      },
    },
    organization: { id: ORG_ID, slug: "test-org", name: "Test Org" },
    storage: {
      threads,
      virtualMcps,
      taskBoard,
      connections,
      // Stub the rest — thread tools don't touch these.
      organizationSettings: null as never,
      monitoring: null as never,
      users: null as never,
      tags: null as never,
      sprints: null as never,
      planGoals: null as never,
      planEngine: null as never,
      planEngineKnowledge: null as never,
      planEngineCosts: null as never,
      aiProviderKeys: null as never,
      secrets: null as never,
      orgFileConfigs: null as never,
      oauthPkceStates: null as never,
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
      getRole: () => "owner",
      check: async () => {},
      grant: () => {},
      setToolName: () => {},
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
    metadata: { requestId: "req_test", timestamp: new Date() },
    objectStorage: null as never,
    aiProviders: null as never,
    createMCPProxy: vi.fn().mockResolvedValue({}),
    getOrCreateClient: vi.fn().mockResolvedValue({}),
    pendingRevalidations: [],
  } as unknown as StudioContext;

  return {
    database,
    ctx,
    orgId: ORG_ID,
    userId: USER_ID,
    close: () => closeTestPgDatabase(database),
  };
}
