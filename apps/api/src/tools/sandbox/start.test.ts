import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { SANDBOX_START_ERROR_CODES } from "@decocms/shared/sandbox-start-errors";
import type { SandboxMap, SandboxRecord } from "@decocms/shared/sdk";
import type { StudioContext } from "../../core/studio-context";
import type {
  EnsureOptions,
  Sandbox,
  SandboxId,
} from "@decocms/sandbox/provider";
import { composeSandboxRef } from "@decocms/sandbox/provider";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import { ConfigRequestError } from "@decocms/sandbox/daemon-client";
import { TASK_RUN_INSTRUCTIONS_KEY } from "@/harnesses/claude-code-env";
import { isTransientRunFailure } from "../task-board/transient-failure";

// Mock the hosted runner before importing SANDBOX_START.

const mockEnsure = mock(
  async (_id: SandboxId, _opts?: EnsureOptions): Promise<Sandbox> => ({
    handle: "vm_xyz",
    workdir: "/app",
    previewUrl: "https://stub.preview/",
    warmPoolAdopted: false,
    provider: "kubernetes",
  }),
);

const mockDelete = mock(async (_handle: string) => {});

async function* readyOnly() {
  yield { kind: "ready" as const };
}

const mockRunner: Pick<
  SandboxProvider,
  | "alive"
  | "delete"
  | "ensure"
  | "getPreviewUrl"
  | "hasSchedulableCapacity"
  | "proxyDaemonRequest"
  | "stale"
  | "watchClaimLifecycle"
> = {
  ensure: (id, opts) => mockEnsure(id, opts),
  delete: (handle) => mockDelete(handle),
  alive: async () => true,
  getPreviewUrl: async () => "https://stub.preview/",
  hasSchedulableCapacity: async () => true,
  proxyDaemonRequest: async () => new Response(null, { status: 204 }),
  watchClaimLifecycle: () => readyOnly(),
};

mock.module("../../sandbox/lifecycle", () => ({
  getAgentSandboxProvider: async () => mockRunner,
  getAgentSandboxProviderForTeardown: async () => mockRunner,
  getOrInitSharedRunner: async () => mockRunner,
  // Bun's mock.module persists across test files in the same shard. Other
  // tests in the shard (e.g. oauth-proxy.e2e.test.ts) load app.ts which
  // imports subscribeLifecycle from this module — keep the export shape
  // complete so subsequent loads don't hit "Export named ... not found".
  subscribeLifecycle: () => ({ unsubscribe: () => {} }),
  __resetSharedLifecyclesForTesting: () => {},
}));

// The settings module is NOT mocked. It used to be, and the mock escaped the
// file — Bun keeps module mocks alive for the whole shard, and a top-level
// `afterAll` runs at the end of the process, not the end of the file, so there
// is no way to put it back. Every later file then saw a getSettings() returning
// only `{ nodeEnv: "test" }`, so anything reading a flag read `undefined`, and
// `undefined` at the plan feature gate means "no answer", which OPENS the gate:
// a test written for those gates would pass whether or not the gate worked.
// Two unrelated files were already failing on it outright
// ("http://localhost:undefined" cannot be parsed as a URL).
//
// All this file ever needed was `nodeEnv: "test"`, and `bun test` already sets
// NODE_ENV=test, so the real module's own auto-init produces exactly that. It
// installs nothing: touching the global settings from a test file is the same
// cross-file coupling as mocking the module, one step milder — it made
// settings/index.test.ts fail, because that file's subject is the auto-init
// this one would have pre-empted.

const { DownstreamTokenStorage: RealDownstreamTokenStorage } = await import(
  "../../storage/downstream-token"
);
import type { DownstreamTokenData } from "../../storage/downstream-token";
import type {
  DownstreamToken,
  StoredDownstreamToken,
} from "../../storage/types";

const mockTokenGet = mock(
  async (_connectionId: string): Promise<DownstreamToken | null> => ({
    id: "dtok_1",
    connectionId: "conn_github_1",
    accessToken: "ghu_test_token_123",
    refreshToken: null,
    scope: null,
    expiresAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    clientId: null,
    clientSecret: null,
    tokenEndpoint: null,
  }),
);

const mockTokenUpsert = mock(async (_data: DownstreamTokenData) => {});
const mockTokenDelete = mock(async (_connectionId: string) => {});

mock.module("../../storage/downstream-token", () => ({
  DownstreamTokenStorage: class MockDownstreamTokenStorage extends RealDownstreamTokenStorage {
    override async get(connectionId: string) {
      if (connectionId === "conn_github_1") {
        const token = await mockTokenGet(connectionId);
        if (!token || mockTokenDelete.mock.calls.length > 0) return null;
        // What a refresh saved, once it saved something.
        const { calls } = mockTokenUpsert.mock;
        return { ...token, ...calls.at(-1)?.[0], version: `v${calls.length}` };
      }
      return super.get(connectionId);
    }
    override async upsert(data: DownstreamTokenData) {
      if (data.connectionId === "conn_github_1") {
        await mockTokenUpsert(data);
        return {
          id: "dtok_1",
          connectionId: data.connectionId,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          scope: data.scope,
          expiresAt: data.expiresAt,
          clientId: data.clientId,
          clientSecret: data.clientSecret,
          tokenEndpoint: data.tokenEndpoint,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }
      return super.upsert(data);
    }
    override async delete(connectionId: string) {
      if (connectionId === "conn_github_1") {
        await mockTokenDelete(connectionId);
        return;
      }
      return super.delete(connectionId);
    }
    override async replaceIfUnchanged(
      _read: StoredDownstreamToken,
      data: DownstreamTokenData,
    ) {
      await mockTokenUpsert(data);
      return true;
    }
    override async deleteIfUnchanged(read: StoredDownstreamToken) {
      await mockTokenDelete(read.connectionId);
      return true;
    }
  },
}));

const mockRefreshAccessToken = mock(
  async (): Promise<{
    success: boolean;
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
    scope?: string;
    error?: string;
  }> => ({ success: true, accessToken: "ghu_refreshed_token" }),
);
mock.module("@/oauth/refresh-access-token", () => ({
  refreshAccessToken: mockRefreshAccessToken,
}));

const { SANDBOX_START, ensureSandbox } = await import("./start");

const originalFetch = globalThis.fetch;

const BRANCH = "feat/example";
const ORG_ID = "org_1";
const VMCP_ID = "vmcp_1";
const USER_ID = "user_1";

const EXPECTED_REF = composeSandboxRef({
  orgId: ORG_ID,
  virtualMcpId: VMCP_ID,
  branch: BRANCH,
});

type Metadata = {
  repository: { owner: string; name: string; connectionId: string };
  runtime: {
    selected: string;
    port: string;
    path?: string | null;
    apps?: { path: string }[];
    installCommand?: string | null;
    devCommand?: string | null;
  };
  sandboxMap?: SandboxMap;
};

const BASE_METADATA: Metadata = {
  repository: {
    owner: "acme",
    name: "app",
    connectionId: "conn_github_1",
  },
  runtime: { selected: "npm", port: "3000" },
};

const CACHED_ENTRY: SandboxRecord = {
  sandboxHandle: "vm_cached",
  previewUrl: "https://cached.preview/",
};

function makeVirtualMcp(orgId: string, metadata: Metadata, id = VMCP_ID) {
  return {
    id,
    organization_id: orgId,
    metadata,
    title: "Test Virtual MCP",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    created_by: USER_ID,
  };
}

function makeCtx(overrides: {
  orgId?: string;
  userId?: string;
  virtualMcp?: ReturnType<typeof makeVirtualMcp> | null;
  updateSpy?: ReturnType<typeof mock>;
  /** Row returned by `storage.threads.get` — set `created_by` to exercise the
   *  thread-owner keying (see resolveSandboxUserId). */
  thread?: { created_by: string; metadata: Record<string, unknown> } | null;
  /** Override `storage.connections` to exercise the dangling-connection heal. */
  connections?: {
    findById: ReturnType<typeof mock>;
    list?: ReturnType<typeof mock>;
  };
  /** Whether the `connections` row backing the linked repo still exists —
   *  false exercises buildCloneInfo's deleted-connection branch. */
  connectionRowExists?: boolean;
  /** `organization_settings.submodule_credentials` — the org's git credentials. */
  gitCredentials?: { host: string; secretId: string }[];
  /** `organization_settings.flags`. */
  flags?: Record<string, boolean>;
}): StudioContext {
  const {
    orgId = ORG_ID,
    userId = USER_ID,
    virtualMcp,
    updateSpy = mock(async () => {}),
    thread = null,
    connections,
    connectionRowExists = true,
    gitCredentials,
    flags,
  } = overrides;

  const findById = mock(async (_id: string) => virtualMcp ?? null);

  return {
    auth: {
      user: {
        id: userId,
        email: "test@example.com",
        name: "Test",
        role: "user",
      },
    },
    organization: { id: orgId, slug: "test-org", name: "Test Org" },
    access: {
      granted: () => true,
      check: async () => {},
      grant: () => {},
      setToolName: () => {},
    },
    storage: {
      virtualMcps: { findById, update: updateSpy },
      demoBoard: { isFrozenThread: async () => false },
      // Non-repo-scoped org connection: getRepoScope() returns null, so the
      // repo-scoped mint path in provisionSandbox is skipped and these tests
      // exercise the clone/token path unchanged. (Minting is covered by the
      // e2e suite, github-import-repo-scope.spec.ts.) The connection existing
      // (truthy findById) also makes the dangling-connection heal a no-op.
      connections: connections ?? {
        findById: mock(async (_id: string) => ({ metadata: null })),
        list: mock(async () => ({ items: [], totalCount: 0 })),
      },
      // A `thread:` branch resolves the thread's creator + bound repo. Default
      // is no thread, so provisioning falls back to the VM's own repository and
      // keys the sandbox by the caller.
      threads: {
        get: mock(async (_id: string) => thread),
        update: mock(async () => {}),
      },
      // No repository row: these tests cover the legacy `mcp-github` path.
      repositories: {
        get: mock(async () => null),
        findByRef: mock(async () => null),
      },
      gitProviderAccounts: { getUnscoped: mock(async () => null) },
      organizationSettings: {
        get: mock(async () => ({
          submodule_credentials: gitCredentials,
          flags,
        })),
      },
      secrets: {
        resolveById: mock(async (id: string) => ({ value: `token-for-${id}` })),
      },
    } as never,
    timings: {
      measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
    },
    vault: null as never,
    // ponytail: only buildCloneInfo's connection-existence probe reads ctx.db
    // here; widen this stub if another raw query joins the path.
    db: {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () =>
              connectionRowExists ? { id: "conn_github_1" } : undefined,
          }),
        }),
      }),
    } as never,
    authInstance: null as never,
    boundAuth: null as never,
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
    metadata: { requestId: "req_1", timestamp: new Date() },
    objectStorage: null as never,
    aiProviders: null as never,
    createMCPProxy: null as never,
    getOrCreateClient: null as never,
    pendingRevalidations: [],
    monitoring: null as never,
  } as unknown as StudioContext;
}

describe("SANDBOX_START", () => {
  beforeEach(() => {
    globalThis.fetch = mock(
      async () => new Response("{}", { status: 404 }),
    ) as unknown as typeof fetch;
    mockEnsure.mockReset();
    mockDelete.mockReset();
    mockDelete.mockImplementation(async () => {});
    mockTokenGet.mockReset();
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    mockTokenGet.mockImplementation(async () => ({
      id: "dtok_1",
      connectionId: "conn_github_1",
      accessToken: "ghu_test_token_123",
      refreshToken: null,
      scope: null,
      expiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      clientId: null,
      clientSecret: null,
      tokenEndpoint: null,
    }));
    mockRefreshAccessToken.mockReset();
    mockRefreshAccessToken.mockImplementation(async () => ({
      success: true,
      accessToken: "ghu_refreshed_token",
    }));
    mockTokenUpsert.mockReset();
    mockTokenUpsert.mockImplementation(async () => {});
    mockTokenDelete.mockReset();
    mockTokenDelete.mockImplementation(async () => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("calls runner.ensure with composed projectRef + repo + workload", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    expect(mockTokenGet).toHaveBeenCalledWith("conn_github_1");
    expect(mockEnsure).toHaveBeenCalledTimes(1);
    const [id, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(id).toEqual({ userId: USER_ID, projectRef: EXPECTED_REF });
    expect(opts.repo?.cloneUrl).toContain("acme/app");
    expect(opts.repo?.branch).toBe(BRANCH);
    expect(opts.repo?.displayName).toBe("acme/app");
    expect(opts.workload).toEqual({
      runtime: "node",
      packageManager: "npm",
      devPort: 3000,
    });
  });

  // Regression: these were read off `metadata.runtime.submoduleCredentials` of
  // the virtual MCP being started. A task-board run starts its sandbox for
  // Decopilot, which has no metadata, so an autonomous run booted with none
  // and its private `git:` dependency 404'd. They live on the org now.
  it("resolves git credentials off the org, not the agent's metadata", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({
      virtualMcp,
      gitCredentials: [{ host: "github.com", secretId: "sec_1" }],
    });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo?.submoduleCredentials).toEqual([
      { host: "github.com", token: "token-for-sec_1" },
    ]);
  });

  // Always sent, empty included: the daemon reads an absent field as "keep
  // current", which would outlive a revoked PAT for the pod's lifetime.
  it("sends an empty credential list when the org has none", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo?.submoduleCredentials).toEqual([]);
  });

  it("sends a real git branch for a synthetic thread branch, keeping the ref synthetic", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });
    const synthetic = "thread:t1/conn_a";

    await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: synthetic },
      ctx,
    );

    const [id, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    // Git config gets a REAL, non-default ref — so shutdown-sync persists to git
    // on its own branch, never `main`.
    expect(opts.repo?.branch).toBe("sandbox/thread-t1-conn_a");
    // Isolation stays synthetic: projectRef + handle key are unchanged, so
    // sandbox identity/reuse is stable across reboots.
    expect(opts.branch).toBe(synthetic);
    expect(id.projectRef).toBe(
      composeSandboxRef({
        orgId: ORG_ID,
        virtualMcpId: VMCP_ID,
        branch: synthetic,
      }),
    );
  });

  it("resolves the thread's bound repo from input.threadId, not just a thread:-prefixed branch", async () => {
    // Only input.threadId names the thread here — the branch and ctx.metadata don't.
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({
      virtualMcp,
      thread: {
        created_by: USER_ID,
        metadata: { repository: { owner: "acme", name: "thread-repo" } },
      },
    });

    await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: BRANCH, threadId: "t1" },
      ctx,
    );

    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo?.displayName).toBe("acme/thread-repo");
  });

  it("keys a thread-scoped sandbox by the thread's creator, not the caller", async () => {
    // A teammate opening the thread must resume the ONE sandbox that thread has.
    // Keyed by the caller they got a second sandbox on the same git branch —
    // undrivable (its claim handle never existed for them) and a rival
    // shutdown-force-push target. Audit fields stay the caller's.
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({
      virtualMcp,
      updateSpy,
      userId: "user_viewer",
      thread: { created_by: USER_ID, metadata: {} },
    });

    await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: "thread:t1/conn_a" },
      ctx,
    );

    const [id] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(id.userId).toBe(USER_ID);

    const updateCall = (updateSpy.mock.calls as unknown[][])[0]!;
    // Acting user (audit) is the caller...
    expect(updateCall[1]).toBe("user_viewer");
    // ...while the sandboxMap slot belongs to the thread's creator, which is
    // what the sandbox-proxy's owner-keyed claim lookup resolves.
    const updated = updateCall[2] as {
      metadata: { sandboxMap: SandboxMap };
    };
    expect(Object.keys(updated.metadata.sandboxMap)).toEqual([USER_ID]);
  });

  it("saves nothing of a card's run on its project, and its sandbox on its thread", async () => {
    // Every lockfile is there, so a boot detects a runtime to save.
    globalThis.fetch = mock(async () =>
      Response.json({ content: btoa("{}"), encoding: "base64" }),
    ) as unknown as typeof fetch;
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      repository: BASE_METADATA.repository,
    } as unknown as Metadata);
    const provision = async (
      metadata: Record<string, unknown>,
      where: { branch: string; threadId?: string },
    ) => {
      const updateSpy = mock(async () => {});
      const ctx = makeCtx({
        virtualMcp,
        updateSpy,
        thread: { created_by: USER_ID, metadata },
      });
      await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, ...where }, ctx);
      const threadUpdate = ctx.storage.threads
        .update as unknown as typeof updateSpy;
      return {
        project: JSON.stringify(updateSpy.mock.calls),
        thread: JSON.stringify(threadUpdate.mock.calls),
      };
    };

    const ownKey = { branch: "thread:t1/conn_a" };
    // A pull request's branch, as the browser asks for it from an open chat.
    const realBranch = { branch: "fix/header", threadId: "t1" };
    for (const where of [ownKey, realBranch]) {
      const chat = await provision({}, where);
      expect(chat.project).toContain('"selected":"deno"');
      expect(chat.project).toContain('"sandboxHandle":"vm_xyz"');

      const run = await provision(
        { [TASK_RUN_INSTRUCTIONS_KEY]: "Work the card." },
        where,
      );
      expect(run.project).toBe("[]");
      expect(run.thread).toContain('"sandboxHandle":"vm_xyz"');
    }
    // A chat's sandbox on a real branch stays the project's alone to record.
    expect((await provision({}, ownKey)).thread).toContain("vm_xyz");
    expect((await provision({}, realBranch)).thread).not.toContain("vm_xyz");
  });

  it("persists the hosted sandbox under the fixed map key", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    const result = await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: BRANCH },
      ctx,
    );

    expect(result.sandboxHandle).toBe("vm_xyz");
    expect(result.previewUrl).toBe("https://stub.preview/");
    expect(result.branch).toBe(BRANCH);
    expect(result.isNewVm).toBe(true);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const updateCall = (updateSpy.mock.calls as unknown[][])[0]!;
    const updated = (updateCall[2] as { metadata: { sandboxMap: SandboxMap } })
      .metadata;
    // 3-level key: sandboxMap[userId][branch][kind]
    const stored = (
      updated.sandboxMap[USER_ID]?.[BRANCH] as Record<string, unknown>
    )?.["agent-sandbox"];
    expect(stored).toMatchObject({
      sandboxHandle: "vm_xyz",
      previewUrl: "https://stub.preview/",
    });
    // Server-stamped; assert recency, not exact value.
    expect(typeof (stored as SandboxRecord)?.createdAt).toBe("number");
    expect((stored as SandboxRecord)?.createdAt).toBeGreaterThan(
      Date.now() - 60_000,
    );
  });

  it("snapshots metadata.runtime selected/port/path into startedWith", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const metadata: Metadata = {
      ...BASE_METADATA,
      runtime: { selected: "pnpm", port: "4321", path: "apps/web" },
    };
    const virtualMcp = makeVirtualMcp(ORG_ID, metadata);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const updateCall = (updateSpy.mock.calls as unknown[][])[0]!;
    const updated = (updateCall[2] as { metadata: { sandboxMap: SandboxMap } })
      .metadata;
    // 3-level key: sandboxMap[userId][branch][kind]
    const stored = (
      updated.sandboxMap[USER_ID]?.[BRANCH] as Record<string, unknown>
    )?.["agent-sandbox"] as SandboxRecord | undefined;
    expect(stored?.startedWith).toEqual({
      packageManager: "pnpm",
      port: "4321",
      path: "apps/web",
      apps: null,
      installCommand: null,
      devCommand: null,
    });
  });

  it("sends install/dev overrides in the workload and snapshots them", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const metadata: Metadata = {
      ...BASE_METADATA,
      runtime: {
        selected: "yarn",
        port: "3000",
        path: "apps/web",
        installCommand: "  bun install --filter web --linker hoisted ",
        devCommand: "bun run dev",
      },
    };
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({
      virtualMcp: makeVirtualMcp(ORG_ID, metadata),
      updateSpy,
    });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.workload).toEqual({
      runtime: "node",
      packageManager: "yarn",
      devPort: 3000,
      packageManagerPath: "apps/web",
      installCommand: "bun install --filter web --linker hoisted",
      devCommand: "bun run dev",
    });
    const updated = (
      (updateSpy.mock.calls as unknown[][])[0]![2] as {
        metadata: { sandboxMap: SandboxMap };
      }
    ).metadata;
    const stored = (
      updated.sandboxMap[USER_ID]?.[BRANCH] as Record<string, unknown>
    )?.["agent-sandbox"] as SandboxRecord | undefined;
    expect(stored?.startedWith?.installCommand).toBe(
      "bun install --filter web --linker hoisted",
    );
    expect(stored?.startedWith?.devCommand).toBe("bun run dev");
  });

  it("sends and snapshots extra apps only when multi_app_preview is on", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const metadata: Metadata = {
      ...BASE_METADATA,
      runtime: {
        selected: "pnpm",
        port: "3000",
        path: "apps/web",
        apps: [{ path: "apps/admin" }],
      },
    };
    const run = async (flags: Record<string, boolean>) => {
      mockEnsure.mockClear();
      const updateSpy = mock(async () => {});
      const ctx = makeCtx({
        virtualMcp: makeVirtualMcp(ORG_ID, metadata),
        updateSpy,
        flags,
      });
      await SANDBOX_START.handler(
        { virtualMcpId: VMCP_ID, branch: BRANCH },
        ctx,
      );
      const opts = (mockEnsure.mock.calls as unknown[][])[0]![1] as {
        workload?: { apps?: string[] };
      };
      const updated = (
        (updateSpy.mock.calls as unknown[][])[0]![2] as {
          metadata: { sandboxMap: SandboxMap };
        }
      ).metadata;
      const stored = (
        updated.sandboxMap[USER_ID]?.[BRANCH] as Record<string, unknown>
      )?.["agent-sandbox"] as SandboxRecord | undefined;
      return { apps: opts.workload?.apps, started: stored?.startedWith?.apps };
    };

    expect(await run({ multi_app_preview: true })).toEqual({
      apps: ["apps/admin"],
      started: ["apps/admin"],
    });
    expect(await run({})).toEqual({ apps: undefined, started: null });
  });

  it("snapshots null selected/port/path when metadata.runtime is missing", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: "vm_xyz",
      workdir: "/app",
      previewUrl: "https://stub.preview/",
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    // detectRepoRuntime probe will run when packageManager is unset; stub
    // it so it returns null and leaves metadata.runtime unchanged.
    const metadata = {
      repository: BASE_METADATA.repository,
    } as unknown as Metadata;
    const virtualMcp = makeVirtualMcp(ORG_ID, metadata);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    // Find the sandboxMap update (detectRepoRuntime may write a runtime update too).
    const sandboxMapCall = (updateSpy.mock.calls as unknown[][]).find(
      (call) => {
        const meta = (call[2] as { metadata?: { sandboxMap?: SandboxMap } })
          .metadata;
        return meta?.sandboxMap?.[USER_ID]?.[BRANCH] !== undefined;
      },
    );
    expect(sandboxMapCall).toBeDefined();
    const updated = (
      sandboxMapCall![2] as { metadata: { sandboxMap: SandboxMap } }
    ).metadata;
    // 3-level key: sandboxMap[userId][branch][kind]
    const stored = (
      updated.sandboxMap[USER_ID]?.[BRANCH] as Record<string, unknown>
    )?.["agent-sandbox"] as SandboxRecord | undefined;
    expect(stored?.startedWith).toEqual({
      packageManager: null,
      port: null,
      path: null,
      apps: null,
      installCommand: null,
      devCommand: null,
    });
  });

  it("returns isNewVm=false when runner.ensure returns the same handle as the existing entry", async () => {
    mockEnsure.mockImplementation(async () => ({
      handle: CACHED_ENTRY.sandboxHandle,
      workdir: "/app",
      previewUrl: CACHED_ENTRY.previewUrl,
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const metadata: Metadata = {
      ...BASE_METADATA,
      // 3-level: kind (agent-sandbox) → entry
      sandboxMap: {
        [USER_ID]: { [BRANCH]: { "agent-sandbox": CACHED_ENTRY } },
      },
    };
    const virtualMcp = makeVirtualMcp(ORG_ID, metadata);
    const ctx = makeCtx({ virtualMcp });

    const result = await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: BRANCH },
      ctx,
    );

    expect(result.sandboxHandle).toBe(CACHED_ENTRY.sandboxHandle);
    expect(result.isNewVm).toBe(false);
  });

  it("ensureSandbox trusts a live recorded sandbox, unless asked to revalidate", async () => {
    const recorded = { ...CACHED_ENTRY, createdAt: 1_000 };
    mockEnsure.mockImplementation(async () => ({
      handle: recorded.sandboxHandle,
      workdir: "/app",
      previewUrl: recorded.previewUrl,
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      ...BASE_METADATA,
      sandboxMap: { [USER_ID]: { [BRANCH]: { "agent-sandbox": recorded } } },
    });
    const ctx = makeCtx({ virtualMcp });

    await ensureSandbox({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);
    expect(mockEnsure).not.toHaveBeenCalled();

    // A turn that just lost this sandbox: its claim surviving proves nothing.
    const entry = await ensureSandbox(
      { virtualMcpId: VMCP_ID, branch: BRANCH, revalidate: true },
      ctx,
    );
    expect(mockEnsure).toHaveBeenCalledTimes(1);
    expect(entry.createdAt).toBe(1_000);
  });

  it("ensureSandbox ensures a live sandbox its provider calls stale", async () => {
    const recorded = { ...CACHED_ENTRY, createdAt: 1_000 };
    mockEnsure.mockImplementation(async () => ({
      handle: recorded.sandboxHandle,
      workdir: "/app",
      previewUrl: recorded.previewUrl,
      warmPoolAdopted: false,
      provider: "freestyle",
    }));
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      ...BASE_METADATA,
      sandboxMap: { [USER_ID]: { [BRANCH]: { "agent-sandbox": recorded } } },
    });
    mockRunner.stale = async () => true;
    try {
      const entry = await ensureSandbox(
        { virtualMcpId: VMCP_ID, branch: BRANCH },
        makeCtx({ virtualMcp }),
      );
      expect(mockEnsure).toHaveBeenCalledTimes(1);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(entry.sandboxHandle).toBe(recorded.sandboxHandle);
    } finally {
      delete mockRunner.stale;
    }
  });

  it("ensureSandbox rebinds a live sandbox whose daemon rejects Studio's token", async () => {
    const recorded = { ...CACHED_ENTRY, createdAt: 1_000 };
    mockEnsure.mockImplementation(async () => ({
      handle: recorded.sandboxHandle,
      workdir: "/app",
      previewUrl: recorded.previewUrl,
      warmPoolAdopted: false,
      provider: "freestyle",
    }));
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      ...BASE_METADATA,
      sandboxMap: { [USER_ID]: { [BRANCH]: { "agent-sandbox": recorded } } },
    });
    const original = mockRunner.proxyDaemonRequest;
    mockRunner.proxyDaemonRequest = async () =>
      new Response("unauthorized", { status: 401 });
    try {
      const entry = await ensureSandbox(
        { virtualMcpId: VMCP_ID, branch: BRANCH },
        makeCtx({ virtualMcp }),
      );
      expect(mockEnsure).toHaveBeenCalledTimes(1);
      expect(entry.sandboxHandle).toBe(recorded.sandboxHandle);
      expect(entry.createdAt).toBe(1_000);
    } finally {
      mockRunner.proxyDaemonRequest = original;
    }
  });

  it("ensureSandbox hands a reused sandbox a fresh clone URL", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      ...BASE_METADATA,
      sandboxMap: {
        [USER_ID]: { [BRANCH]: { "agent-sandbox": CACHED_ENTRY } },
      },
    });
    const proxied: { handle: string; path: string; body: unknown }[] = [];
    const original = mockRunner.proxyDaemonRequest;
    mockRunner.proxyDaemonRequest = async (handle, path, init) => {
      proxied.push({ handle, path, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    };
    try {
      await ensureSandbox(
        { virtualMcpId: VMCP_ID, branch: BRANCH },
        makeCtx({ virtualMcp }),
      );
      expect(mockEnsure).not.toHaveBeenCalled();
      expect(proxied).toEqual([
        {
          handle: CACHED_ENTRY.sandboxHandle,
          path: "/_sandbox/config",
          body: {
            git: {
              repository: {
                cloneUrl:
                  "https://x-access-token:ghu_test_token_123@github.com/acme/app.git",
              },
            },
          },
        },
      ]);
    } finally {
      mockRunner.proxyDaemonRequest = original;
    }
  });

  it.each([
    ["reuses", false],
    ["rebinds", true],
  ])(
    "ensureSandbox renews the token of a second checkout when it %s the sandbox",
    async (_, daemonRebooted) => {
      const branch = "thread:t1";
      const virtualMcp = makeVirtualMcp(ORG_ID, {
        ...BASE_METADATA,
        sandboxMap: {
          [USER_ID]: { [branch]: { "agent-sandbox": CACHED_ENTRY } },
        },
      });
      const second = {
        url: "https://github.com/acme/api",
        owner: "acme",
        name: "api",
        connectionId: "conn_github_1",
      };
      const thread = {
        created_by: USER_ID,
        metadata: { additionalRepositories: [second] },
      };
      const renewed: string[] = [];
      const original = mockRunner.proxyDaemonRequest;
      mockRunner.proxyDaemonRequest = async (_handle, path, init) => {
        if (daemonRebooted && mockEnsure.mock.calls.length === 0)
          return new Response("unauthorized", { status: 401 });
        if (path === "/_sandbox/bash")
          renewed.push(JSON.parse(String(init?.body)).env.ORIGIN_URL);
        return Response.json({ exitCode: 0 });
      };
      try {
        await ensureSandbox(
          { virtualMcpId: VMCP_ID, branch },
          makeCtx({ virtualMcp, thread }),
        );
        expect(mockEnsure).toHaveBeenCalledTimes(daemonRebooted ? 1 : 0);
        expect(renewed).toEqual([
          "https://x-access-token:ghu_test_token_123@github.com/acme/api.git",
        ]);
      } finally {
        mockRunner.proxyDaemonRequest = original;
      }
    },
  );

  it("generates a <creator-slug>-<timestamp> branch when input.branch is omitted and threads it into the ref", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    const result = await SANDBOX_START.handler({ virtualMcpId: VMCP_ID }, ctx);

    // <creator-slug>-<base36-timestamp>, no namespace prefix. Test user is "Test".
    expect(result.branch).toMatch(/^test-[0-9a-z]+$/);
    expect(result.branch.includes("/")).toBe(false);
    const [id] = mockEnsure.mock.calls[0]! as [SandboxId];
    expect(id.projectRef).toBe(
      composeSandboxRef({
        orgId: ORG_ID,
        virtualMcpId: VMCP_ID,
        branch: result.branch,
      }),
    );
  });

  it("propagates runner.ensure failures", async () => {
    mockEnsure.mockImplementation(async () => {
      throw new Error("runner blew up");
    });
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    await expect(
      SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx),
    ).rejects.toThrow("runner blew up");
  });

  it("rephrases a daemon-config rejection as a retryable provisioning failure", async () => {
    mockEnsure.mockImplementation(async () => {
      throw new ConfigRequestError(401, '{"error":"unauthorized"}');
    });
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    const err = await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: BRANCH },
      ctx,
    ).then(
      () => null,
      (e: unknown) => e as Error,
    );

    // The raw `/_sandbox/config returned 401` body must not reach the agent —
    // it reads as a bug in the tool call rather than a pod to retry on.
    expect(err?.message).not.toContain("_sandbox/config");
    expect(err?.message).toContain("HTTP 401");
    expect(err?.cause).toBeInstanceOf(ConfigRequestError);
    // The wording is load-bearing: the task board decides the card's retry by
    // matching it, so a reword that escapes this pattern silently parks cards.
    expect(
      isTransientRunFailure({ kind: "error", errorText: err?.message }),
    ).toBe(true);
  });

  it("throws 'Virtual MCP not found' when findById returns null", async () => {
    const ctx = makeCtx({ virtualMcp: null });

    await expect(
      SANDBOX_START.handler(
        { virtualMcpId: "vmcp_missing", branch: BRANCH },
        ctx,
      ),
    ).rejects.toThrow("Virtual MCP not found");
  });

  it("throws 'Virtual MCP not found' when Virtual MCP belongs to a different org", async () => {
    const virtualMcp = makeVirtualMcp("org_other", BASE_METADATA);
    const ctx = makeCtx({ orgId: ORG_ID, virtualMcp });

    await expect(
      SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx),
    ).rejects.toThrow("Virtual MCP not found");
  });

  it("throws when no GitHub token is found", async () => {
    // Override mock to exercise the missing-token branch.
    (
      mockTokenGet as unknown as {
        mockImplementation: (fn: () => Promise<null>) => void;
      }
    ).mockImplementation(async () => null);
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    await expect(
      SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx),
    ).rejects.toThrow("No GitHub token found");
  });

  it("heals a dangling repo connectionId via a live connection for the same repo", async () => {
    // The recorded connection was deleted (e.g. force-delete left the metadata
    // pointer dangling); another live connection covers the same repo. Its id
    // is conn_github_1 so buildCloneInfo resolves through the token mock above.
    const liveConnection = {
      id: "conn_github_1",
      status: "active",
      metadata: {
        repoScope: { installationId: 42, owner: "acme", repo: "app" },
      },
    };
    const updateSpy = mock(async () => {});
    const virtualMcp = makeVirtualMcp(ORG_ID, {
      ...BASE_METADATA,
      repository: { owner: "acme", name: "app", connectionId: "conn_gone" },
    });
    const ctx = makeCtx({
      virtualMcp,
      updateSpy,
      connections: {
        findById: mock(async (id: string) =>
          id === "conn_github_1" ? liveConnection : null,
        ),
        list: mock(async () => ({ items: [liveConnection], totalCount: 1 })),
      },
    });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    // The runner clones through the live connection, not the dangling one.
    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo?.connectionId).toBe("conn_github_1");

    // The heal is persisted so publish/credential-sync read the live id too.
    const persisted = (updateSpy.mock.calls as unknown[][]).find(
      (call) =>
        (call[2] as { metadata?: { repository?: { connectionId?: string } } })
          ?.metadata?.repository?.connectionId === "conn_github_1",
    );
    expect(persisted).toBeDefined();
    const meta = (
      persisted![2] as {
        metadata: {
          repository: { connectionId: string; installationId: number };
        };
      }
    ).metadata;
    expect(meta.repository.installationId).toBe(42);
  });

  it("keeps failing loudly when the dangling repo connection has no live replacement", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({
      virtualMcp,
      connectionRowExists: false,
      connections: {
        findById: mock(async (_id: string) => null),
        list: mock(async () => ({ items: [], totalCount: 0 })),
      },
    });

    // Never a silent anonymous-clone downgrade: no replacement → a loud
    // failure. The recorded connection row is gone, so buildCloneInfo reports
    // GITHUB_CONNECTION_MISSING ("link the repo again") rather than the
    // reconnect-GitHub advice that never fixes a dangling pointer.
    await expect(
      SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx),
    ).rejects.toThrow(SANDBOX_START_ERROR_CODES.githubConnectionMissing);
  });

  it("reports a deleted GitHub connection as missing, not unauthenticated", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp, connectionRowExists: false });

    await expect(
      SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx),
    ).rejects.toThrow(SANDBOX_START_ERROR_CODES.githubConnectionMissing);
  });

  it("ensureSandbox boots without a repository it cannot clone", async () => {
    const virtualMcp = makeVirtualMcp(ORG_ID, BASE_METADATA);
    const ctx = makeCtx({ virtualMcp, connectionRowExists: false });

    const entry = await ensureSandbox(
      { virtualMcpId: VMCP_ID, branch: BRANCH },
      ctx,
    );

    expect(entry.sandboxHandle).toBe("vm_xyz");
    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo).toBeUndefined();
  });

  it("refreshes an expired GitHub token before handing it to the runner", async () => {
    const pastExpiry = new Date(Date.now() - 60_000).toISOString();
    mockTokenGet.mockImplementation(async () => ({
      id: "dtok_1",
      connectionId: "conn_github_1",
      accessToken: "ghu_stale_token",
      refreshToken: "ghr_refresh_123",
      scope: "repo",
      expiresAt: pastExpiry,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      clientId: "Iv1.test_client",
      clientSecret: "test_secret",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
    }));
    mockRefreshAccessToken.mockImplementation(async () => ({
      success: true,
      accessToken: "ghu_refreshed_token",
      refreshToken: "ghr_refresh_456",
      expiresIn: 3600,
      scope: "repo",
    }));

    const virtualMcp = makeVirtualMcp("org_1", BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    await SANDBOX_START.handler(
      { virtualMcpId: "vmcp_1", branch: BRANCH },
      ctx,
    );

    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    expect(mockTokenUpsert).toHaveBeenCalledTimes(1);
    const upsertArg = (mockTokenUpsert.mock.calls as unknown[][])[0]![0] as {
      accessToken: string;
    };
    expect(upsertArg.accessToken).toBe("ghu_refreshed_token");

    const [, opts] = mockEnsure.mock.calls[0]! as [SandboxId, EnsureOptions];
    expect(opts.repo?.cloneUrl).toContain("ghu_refreshed_token");
    expect(opts.repo?.cloneUrl).not.toContain("ghu_stale_token");
  });

  it("reuses an existing hosted sandbox entry", async () => {
    const agentSandboxEntry: SandboxRecord = {
      sandboxHandle: "vm_agent-sandbox_existing",
      previewUrl: "https://agent-sandbox.preview/",
      createdAt: 123,
    };
    mockEnsure.mockImplementation(async () => ({
      handle: agentSandboxEntry.sandboxHandle,
      workdir: "/app",
      previewUrl: agentSandboxEntry.previewUrl,
      warmPoolAdopted: false,
      provider: "kubernetes",
    }));
    const metadata: Metadata = {
      ...BASE_METADATA,
      sandboxMap: {
        [USER_ID]: {
          [BRANCH]: { "agent-sandbox": agentSandboxEntry },
        },
      },
    };
    const virtualMcp = makeVirtualMcp(ORG_ID, metadata);
    const updateSpy = mock(async () => {});
    const ctx = makeCtx({ virtualMcp, updateSpy });

    const result = await SANDBOX_START.handler(
      { virtualMcpId: VMCP_ID, branch: BRANCH },
      ctx,
    );

    expect(result.isNewVm).toBe(false);
    const sandboxMapCall = (updateSpy.mock.calls as unknown[][]).find(
      (call) => {
        const meta = (call[2] as { metadata?: { sandboxMap?: SandboxMap } })
          .metadata;
        return meta?.sandboxMap?.[USER_ID]?.[BRANCH] !== undefined;
      },
    );
    expect(sandboxMapCall).toBeDefined();
    const updated = (
      sandboxMapCall![2] as { metadata: { sandboxMap: SandboxMap } }
    ).metadata;
    const branchMap = updated.sandboxMap[USER_ID]?.[BRANCH] as
      | Record<string, unknown>
      | undefined;
    expect(branchMap?.["agent-sandbox"]).toMatchObject({
      sandboxHandle: agentSandboxEntry.sandboxHandle,
    });
    expect(branchMap?.["local-api"]).toBeUndefined();
  });

  it("does not tear down anything when the existing entry is on the same runner", async () => {
    const sameRunnerEntry: SandboxRecord = {
      sandboxHandle: "vm_agent-sandbox_existing",
      previewUrl: "https://agent-sandbox.preview/",
    };
    const metadata: Metadata = {
      ...BASE_METADATA,
      sandboxMap: {
        [USER_ID]: {
          [BRANCH]: { "agent-sandbox": sameRunnerEntry },
        },
      },
    };
    const virtualMcp = makeVirtualMcp(ORG_ID, metadata);
    const ctx = makeCtx({ virtualMcp });

    await SANDBOX_START.handler({ virtualMcpId: VMCP_ID, branch: BRANCH }, ctx);

    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("throws RECONNECT_ERROR when refreshing an expired token fails", async () => {
    const pastExpiry = new Date(Date.now() - 60_000).toISOString();
    mockTokenGet.mockImplementation(async () => ({
      id: "dtok_1",
      connectionId: "conn_github_1",
      accessToken: "ghu_stale_token",
      refreshToken: "ghr_refresh_123",
      scope: "repo",
      expiresAt: pastExpiry,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      clientId: "Iv1.test_client",
      clientSecret: "test_secret",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
    }));
    mockRefreshAccessToken.mockImplementation(async () => ({
      success: false,
      permanent: true,
      status: 400,
      errorCode: "invalid_grant",
      error: "refresh token revoked",
    }));

    const virtualMcp = makeVirtualMcp("org_1", BASE_METADATA);
    const ctx = makeCtx({ virtualMcp });

    await expect(
      SANDBOX_START.handler({ virtualMcpId: "vmcp_1", branch: BRANCH }, ctx),
    ).rejects.toThrow(
      "GitHub token refresh failed — reconnect the mcp-github integration.",
    );
    expect(mockTokenDelete).toHaveBeenCalledWith("conn_github_1");
    expect(mockEnsure).not.toHaveBeenCalled();
  });
});
