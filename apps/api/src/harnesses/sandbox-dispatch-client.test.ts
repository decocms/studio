import { describe, expect, spyOn, test } from "bun:test";
import type { UIMessageChunk } from "ai";
import type { EnsureOptions } from "@decocms/sandbox/provider";
import { harnessRunResultSchema } from "@decocms/sandbox/dispatch/schemas";
import { getDecopilotId, WellKnownOrgMCPId } from "@decocms/shared/sdk";
import { connectionGrantsFor } from "./org-mcp-grants";
import { withModelMetadata } from "./with-model-metadata";
import {
  cancelDaemonRun,
  daemonHoldsRun,
  describeTermination,
  dispatchWithContinuation,
  errorForTerminal,
  harnessRunsInSandbox,
  harnessSessionKey,
  isRunSuperseded,
  isStudioOwnedConnection,
  orgOutputFallbackInstruction,
  runConnectionCandidates,
  sandboxContextInstruction,
  sandboxStateInstruction,
  selectRunConnections,
  runKeyRequest,
  runStudioSurface,
  runSurfaceFor,
  studioCliForRun,
  isUnreachableStatus,
  ndjsonLines,
  pushSandboxEnv,
  RunDetachedError,
  RunSupersededError,
  SandboxUnreachableError,
  reattachBackoffMs,
  streamSilence,
} from "./sandbox-dispatch-client";
import { runAccessFor } from "./run-access";
import {
  mcpEndpointHeaders,
  mcpKeyMetadata,
} from "@/mcp-clients/virtual-mcp/mint-endpoint";
import { AUTOMATION_THREAD_KEY } from "@/storage/automations";
import { sandboxPathsAsUploads } from "@/tools/task-board/description-uploads";

function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

const chunk = (type: string, extra: Record<string, unknown> = {}) =>
  ({ type, ...extra }) as UIMessageChunk;

/** A dispatch that streams `chunks`, then optionally dies. */
const dispatch = (chunks: UIMessageChunk[], err?: Error) =>
  async function* () {
    for (const c of chunks) yield c;
    if (err) throw err;
  };

const collect = async (it: AsyncIterable<UIMessageChunk>) => {
  const out: UIMessageChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
};

describe("isStudioOwnedConnection", () => {
  const orgId = "org_1";

  test.each([
    ["self", WellKnownOrgMCPId.SELF],
    ["registry", WellKnownOrgMCPId.REGISTRY],
    ["community registry", WellKnownOrgMCPId.COMMUNITY_REGISTRY],
    ["dev assets", WellKnownOrgMCPId.DEV_ASSETS],
    ["reports", WellKnownOrgMCPId.REPORTS],
  ])("excludes the %s connection", (_name, wellKnownId) => {
    expect(isStudioOwnedConnection(orgId, wellKnownId(orgId))).toBe(true);
  });

  test("does not exclude a real user-configured connection", () => {
    expect(isStudioOwnedConnection(orgId, "conn_abc123")).toBe(false);
  });
});

describe("runConnectionCandidates", () => {
  const organization = { id: "org_1", slug: "example-org" };
  const homeAgent = getDecopilotId(organization.id);
  const chatThread = {
    id: "thrd_1",
    trigger_id: null,
    metadata: { runtime: "sandbox" },
  };
  const connections = [
    { id: "conn_a", status: "active" },
    { id: "conn_b", status: "active" },
    { id: "conn_excluded", status: "active" },
    { id: "conn_inactive", status: "error" },
    { id: WellKnownOrgMCPId.SELF(organization.id), status: "active" },
  ];
  type Args = Parameters<typeof runConnectionCandidates>[0];
  /** One dispatch on the default agent; `linked` is what the board-link lookup answers, or throws. */
  const dispatch = async (
    overrides: Partial<Args> & { flags?: Record<string, unknown> | null } = {},
    linked: string[] | Error = [],
  ) => {
    const { flags = {}, ...args } = overrides;
    const lookups: string[] = [];
    let lists = 0;
    const { candidates, homeChat } = await runConnectionCandidates({
      organization,
      agentId: homeAgent,
      runClass: undefined,
      agentRead: Promise.resolve({ connections: [] }),
      settingsRead: Promise.resolve({
        flags,
        coding_agent_mcp_excluded: ["conn_excluded"],
      }),
      threadRead: Promise.resolve(chatThread),
      listConnections: async () => {
        lists++;
        return connections;
      },
      linkedTaskIds: async (threadId) => {
        lookups.push(threadId);
        if (linked instanceof Error) throw linked;
        return linked;
      },
      isDexDmRun: async () => false,
      ...args,
    });
    return { ids: candidates.map((c) => c.id), homeChat, lookups, lists };
  };
  const everyOrgConnection = ["conn_a", "conn_b"];
  const ownOnly = Promise.resolve({
    connections: [{ connection_id: "conn_a" }],
  });

  test("flag unset: a home chat gets every active, non-excluded, non-Studio connection", async () => {
    for (const flags of [
      {},
      null,
      { home_chat_org_connections: null },
      { home_chat_org_connections: true },
    ]) {
      expect(await dispatch({ flags })).toEqual({
        ids: everyOrgConnection,
        homeChat: true,
        lookups: ["thrd_1"],
        lists: 1,
      });
    }
    expect(
      (await dispatch({ settingsRead: Promise.resolve(null) })).ids,
    ).toEqual(["conn_a", "conn_b", "conn_excluded"]);
  });

  test("only an explicit false turns it off, without asking the board", async () => {
    const off = await dispatch({ flags: { home_chat_org_connections: false } });
    expect(off.ids).toEqual([]);
    expect(off.lookups).toEqual([]);
  });

  test("a project chat gets only its agent's connections and never asks the board", async () => {
    const run = await dispatch({ agentId: "vir_project", agentRead: ownOnly });
    expect(run.ids).toEqual(["conn_a"]);
    expect(run.homeChat).toBe(false);
    expect(run.lookups).toEqual([]);
  });

  test("board and reviewer runs never ask the board, even on a linked thread", async () => {
    for (const runClass of ["new_task", "reviewer", "retry"]) {
      const run = await dispatch({ runClass, agentRead: ownOnly }, ["tbi_1"]);
      expect(run.ids).toEqual(["conn_a"]);
      expect(run.lookups).toEqual([]);
    }
  });

  test("Jira and trigger threads never ask the board", async () => {
    for (const thread of [
      { id: "thrd_1", trigger_id: null, metadata: { source: "jira" } },
      { id: "thrd_1", trigger_id: "trg_1", metadata: {} },
    ]) {
      const run = await dispatch({ threadRead: Promise.resolve(thread) });
      expect(run.ids).toEqual([]);
      expect(run.lookups).toEqual([]);
    }
  });

  test("an automation's manual Run, which has no trigger id, is not a home chat and never asks the board", async () => {
    const thread = {
      id: "thrd_1",
      trigger_id: null,
      metadata: { runtime: "sandbox", [AUTOMATION_THREAD_KEY]: "auto_1" },
    };
    const run = await dispatch({
      threadRead: Promise.resolve(thread),
      agentRead: ownOnly,
    });
    expect(run.ids).toEqual(["conn_a"]);
    expect(run.lookups).toEqual([]);
  });

  test("Dex's runs in a founder's direct chat count as a home chat, under the flag, the exclusions and the default agent", async () => {
    const thread = {
      id: "thrd_1",
      trigger_id: null,
      metadata: { [AUTOMATION_THREAD_KEY]: "auto_1" },
    };
    const asked: (string | undefined)[] = [];
    const isDexDmRun = async (automationId: string | undefined) => {
      asked.push(automationId);
      return true;
    };
    const dm = { runClass: "new_task", isDexDmRun };
    const morning = { threadRead: Promise.resolve(thread), isDexDmRun };
    for (const run of [dm, morning]) {
      expect(await dispatch(run, ["tbi_1"])).toEqual({
        ids: everyOrgConnection,
        homeChat: true,
        lookups: [],
        lists: 1,
      });
      for (const not of [
        { flags: { home_chat_org_connections: false } },
        { agentId: "vir_project" },
      ]) {
        expect((await dispatch({ ...run, ...not })).homeChat).toBe(false);
      }
    }
    expect(asked).toEqual([undefined, "auto_1"]);
  });

  test("a direct chat lookup that throws leaves the run its agent's connections", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const run = await dispatch({
        runClass: "new_task",
        agentRead: ownOnly,
        isDexDmRun: async () => {
          throw new Error("lookup failed for org_1");
        },
      });
      expect(run).toMatchObject({ ids: ["conn_a"], homeChat: false });
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("org_1");
    } finally {
      warn.mockRestore();
    }
  });

  test("a thread that is missing or cannot be read is not a home chat", async () => {
    for (const read of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error("read failed")),
    ]) {
      const run = await dispatch({ threadRead: read() });
      expect(run.ids).toEqual([]);
      expect(run.lookups).toEqual([]);
    }
  });

  test("a chat on the default agent whose thread is linked to a card is not a home chat", async () => {
    const run = await dispatch({}, ["tbi_1"]);
    expect(run.ids).toEqual([]);
    expect(run.homeChat).toBe(false);
    expect(run.lookups).toEqual(["thrd_1"]);
  });

  test("a board-link lookup that throws leaves the run its agent's connections and logs one line", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const run = await dispatch(
        { agentRead: ownOnly },
        new Error("lookup failed for thrd_1 in org_1"),
      );
      expect(run.ids).toEqual(["conn_a"]);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("home chat board-link lookup failed");
      expect(line).not.toContain("thrd_1");
      expect(line).not.toContain("org_1");
    } finally {
      warn.mockRestore();
    }
  });

  test("the org-wide opt-in still gives a board run every connection", async () => {
    const run = await dispatch({
      runClass: "new_task",
      flags: { coding_agent_org_mcps: true, home_chat_org_connections: false },
    });
    expect(run.ids).toEqual(everyOrgConnection);
    expect(run.lookups).toEqual([]);
  });

  test("an org without a slug gets no candidates and reads nothing", async () => {
    expect(await dispatch({ organization: { id: "org_1" } })).toEqual({
      ids: [],
      homeChat: false,
      lookups: [],
      lists: 0,
    });
  });

  test("a non-admin dispatcher is cut to what their role grants", async () => {
    expect(
      connectionGrantsFor({
        role: "support",
        roleStatements: [{ conn_a: ["LIST_ORDERS"] }],
        connectionIds: (await dispatch()).ids,
      }),
    ).toEqual({ conn_a: ["LIST_ORDERS"] });
  });
});

describe("selectRunConnections", () => {
  const organizationId = "org_1";
  const connections = [
    { id: "conn_github", status: "active" },
    { id: "conn_vtex", status: "active" },
    { id: "conn_broken", status: "error" },
    { id: WellKnownOrgMCPId.SELF(organizationId), status: "active" },
  ];

  test("mounts a sandbox sign-in connection without the agent or the org-wide flag, unless excluded", () => {
    const figma = {
      id: "conn_figma",
      status: "active",
      connection_url: "https://mcp.figma.com/mcp",
    };
    const select = (excludedIds?: Set<string>) =>
      selectRunConnections({
        organizationId,
        orgWide: false,
        ownIds: new Set<string>(),
        excludedIds,
        connections: [...connections, figma],
      }).map((c) => c.id);
    expect(select()).toEqual(["conn_figma"]);
    expect(select(new Set(["conn_figma"]))).toEqual([]);
  });

  test("mounts the agent's own connections without the org-wide flag", () => {
    expect(
      selectRunConnections({
        organizationId,
        orgWide: false,
        ownIds: new Set(["conn_github", "conn_broken"]),
        connections,
      }).map((c) => c.id),
    ).toEqual(["conn_github"]);
  });

  test("mounts nothing when the agent aggregates nothing and the org opted out", () => {
    expect(
      selectRunConnections({
        organizationId,
        orgWide: false,
        ownIds: new Set<string>(),
        connections,
      }),
    ).toEqual([]);
  });

  test("the org-wide flag adds the rest, minus Studio's own and erroring ones", () => {
    expect(
      selectRunConnections({
        organizationId,
        orgWide: true,
        ownIds: new Set<string>(),
        connections,
      }).map((c) => c.id),
    ).toEqual(["conn_github", "conn_vtex"]);
  });

  // The point of the exclusion list: the org-wide opt-in is all-or-nothing,
  // and some connections are the wrong tool for a coding run even so.
  test("an excluded connection is not mounted under the org-wide flag", () => {
    expect(
      selectRunConnections({
        organizationId,
        orgWide: true,
        ownIds: new Set<string>(),
        excludedIds: new Set(["conn_vtex"]),
        connections,
      }).map((c) => c.id),
    ).toEqual(["conn_github"]);
  });

  // An exclusion someone set explicitly must not be silently reinstated
  // because the connection also happens to be aggregated on the agent.
  test("an exclusion outranks the agent's own aggregation", () => {
    expect(
      selectRunConnections({
        organizationId,
        orgWide: false,
        ownIds: new Set(["conn_github", "conn_vtex"]),
        excludedIds: new Set(["conn_github"]),
        connections,
      }).map((c) => c.id),
    ).toEqual(["conn_vtex"]);
  });

  test("an empty or absent exclusion list changes nothing", () => {
    for (const excludedIds of [undefined, new Set<string>()]) {
      expect(
        selectRunConnections({
          organizationId,
          orgWide: true,
          ownIds: new Set<string>(),
          excludedIds,
          connections,
        }).map((c) => c.id),
      ).toEqual(["conn_github", "conn_vtex"]);
    }
  });
});

describe("runStudioSurface", () => {
  const connections = [
    { id: "conn_own" },
    { id: "conn_other" },
    { id: "conn_figma", connection_url: "https://mcp.figma.com/mcp" },
  ];
  const surface = (
    overrides: { selfTools?: string[]; organizationSlug?: string } = {},
  ) => {
    const { organizationSlug = "acme", ...others } = overrides;
    const { mounted, ...rest } = runStudioSurface({
      access: runAccessFor({
        organization: { id: "org_1", slug: organizationSlug },
        runClass: undefined,
        threadId: "thrd_1",
      }),
      selfTools: ["CONNECTION_TOOL_CALL"],
      ...others,
      connections,
      ownIds: new Set(["conn_own"]),
    });
    return { mounted: mounted.map((c) => c.id), ...rest };
  };

  test("calls the agent's own through Studio, keeps sign-in servers, and sends the CLI", () => {
    expect(surface()).toEqual({
      mounted: ["conn_figma"],
      studioCli: { org: "acme" },
    });
  });

  // A reviewer's or Jira run's key has no CONNECTION_TOOL_CALL.
  test("still mounts the agent's own when the key cannot call them through Studio", () => {
    expect(surface({ selfTools: ["TASK_BOARD_ITEM_LIST"] })).toEqual({
      mounted: ["conn_own", "conn_figma"],
      studioCli: { org: "acme" },
    });
  });

  test("no slug, no CLI", () => {
    expect(surface({ organizationSlug: "" })).toEqual({
      mounted: ["conn_own", "conn_figma"],
    });
  });
});

/**
 * The org, key and CLI surface of a run, assembled the way `mcpForRun` does it.
 * The expected values are what the run got when it took the org off the
 * context, so a trigger reading differently from `RunAccess` breaks here.
 */
describe("run surface assembly", () => {
  const organization = {
    id: "org_example",
    slug: "example-org",
    name: "Example Org",
  };
  const publicUrl = "https://studio.example.test";
  const connections = [
    { id: "conn_own", title: "Own", slug: "own" },
    { id: "conn_other", title: "Other", slug: "other" },
    {
      id: "conn_figma",
      title: "Figma",
      slug: "figma",
      connection_url: "https://mcp.figma.com/mcp",
    },
  ];
  const key = {
    headers: mcpEndpointHeaders("key_run", organization),
    expiresAt: 1_900_000_000_000,
  };
  const assemble = (runClass: string | undefined, selfTools: string[]) => {
    const access = runAccessFor({
      organization,
      runClass,
      threadId: "thrd_example",
    });
    const request = runKeyRequest({
      access,
      threadId: "thrd_example",
      toolNames: [...selfTools, "cms:read"],
      grants: { conn_own: ["*"], conn_figma: ["*"] },
      runMetadata: { runClass: runClass ?? "" },
    });
    const { threadGrant, ...metadata } = mcpKeyMetadata({
      organization: request.organization,
      target: request.target,
      threadId: request.threadId,
      runMetadata: request.runMetadata,
    });
    const surface = runSurfaceFor({
      access,
      key,
      publicUrl,
      selfTools,
      connections,
      ownIds: new Set(["conn_own"]),
      projectMetadata: null,
    });
    return {
      request: { ...request, runMetadata: undefined },
      metadata,
      hasThreadGrant: typeof threadGrant === "string",
      orgHeader: mcpEndpointHeaders("key_run", request.organization)[
        "x-org-id"
      ],
      mounted: surface.mounted.map((connection) => connection.id),
      servers: surface.servers,
      studioCli: surface.studioCli,
    };
  };
  const selfTools = ["TASK_BOARD_ITEM_LIST", "CONNECTION_TOOL_CALL"];

  test("a chat run gets the host org's key, CLI and servers", () => {
    expect(assemble(undefined, selfTools)).toEqual({
      request: {
        organization,
        apiKeyName: "claude-code-run",
        target: "thread",
        threadId: "thrd_example",
        permissions: {
          self: ["TASK_BOARD_ITEM_LIST", "CONNECTION_TOOL_CALL", "cms:read"],
          conn_own: ["*"],
          conn_figma: ["*"],
        },
        runMetadata: undefined,
      },
      metadata: { organization, runMetadata: { runClass: "" } },
      hasThreadGrant: true,
      orgHeader: "org_example",
      mounted: ["conn_figma"],
      servers: [
        {
          name: "figma",
          url: "https://studio.example.test/api/example-org/mcp/conn_figma",
          headers: key.headers,
        },
      ],
      studioCli: {
        org: "example-org",
        orgs: { "example-org": key },
      },
    });
  });

  // A channel message runs as a card (`new_task`) or as the bot's chat.
  test("a channel card run gets the same org, key, CLI and servers as a chat", () => {
    const chat = assemble(undefined, selfTools);
    const channel = assemble("new_task", selfTools);
    expect({
      ...channel,
      metadata: { ...channel.metadata, runMetadata: undefined },
    }).toEqual({
      ...chat,
      metadata: { ...chat.metadata, runMetadata: undefined },
    });
    expect(channel.metadata.runMetadata).toEqual({ runClass: "new_task" });
  });

  test("without CONNECTION_TOOL_CALL the agent's own is mounted under the host slug", () => {
    const run = assemble("new_task", ["TASK_BOARD_ITEM_LIST"]);
    expect(run.mounted).toEqual(["conn_own", "conn_figma"]);
    expect(run.servers.map((server) => server.url)).toEqual([
      "https://studio.example.test/api/example-org/mcp/conn_own",
      "https://studio.example.test/api/example-org/mcp/conn_figma",
    ]);
    expect(run.studioCli).toEqual({
      org: "example-org",
      orgs: { "example-org": key },
    });
  });

  test("an org without a slug gets no CLI and no servers", () => {
    const access = runAccessFor({
      organization: { id: "org_example" },
      runClass: undefined,
      threadId: "thrd_example",
    });
    const surface = runSurfaceFor({
      access,
      key,
      publicUrl,
      selfTools,
      connections,
      ownIds: new Set(["conn_own"]),
      projectMetadata: null,
    });
    expect(surface).toEqual({
      mounted: [connections[0]!, connections[2]!],
      servers: [],
    });
  });

  test("an Editor v8 project keeps connectionApps beside the org tokens", () => {
    const surface = runSurfaceFor({
      access: runAccessFor({
        organization,
        runClass: undefined,
        threadId: "thrd_example",
      }),
      key,
      publicUrl,
      selfTools,
      connections: [],
      ownIds: new Set(),
      projectMetadata: { editorV8: true },
    });
    expect(surface.studioCli).toEqual({
      org: "example-org",
      connectionApps: true,
      orgs: { "example-org": key },
    });
  });
});

describe("harnessSessionKey", () => {
  const turn = (overrides: Record<string, unknown> = {}) =>
    ({
      threadId: "thrd_1",
      userMessage: { parts: [{ type: "text", text: "first" }] },
      workspace: { cwd: null },
      mode: "default",
      mcp: {
        url: "https://studio.test/mcp",
        headers: { a: "1" },
        expiresAt: 1,
      },
      ...overrides,
    }) as unknown as Parameters<typeof harnessSessionKey>[0];

  test("a follow-up with a new message, title and MCP bearer keeps the session", () => {
    expect(
      harnessSessionKey(
        turn({
          userMessage: { parts: [{ type: "text", text: "second" }] },
          currentThreadTitle: "Named",
          mcp: {
            url: "https://studio.test/mcp",
            headers: { a: "2" },
            expiresAt: 2,
          },
        }),
      ),
    ).toBe(harnessSessionKey(turn()));
  });

  test("a new run key in the CLI's org tokens keeps the session, as it does in `mcp`", () => {
    const cli = (bearer: string) => ({
      org: "example-org",
      orgs: {
        "example-org": {
          headers: { Authorization: `Bearer ${bearer}` },
          expiresAt: 1,
        },
      },
    });
    expect(harnessSessionKey(turn({ studioCli: cli("key_second") }))).toBe(
      harnessSessionKey(turn({ studioCli: cli("key_first") })),
    );
    expect(harnessSessionKey(turn({ studioCli: cli("key_first") }))).toBe(
      harnessSessionKey(turn({ studioCli: { org: "example-org" } })),
    );
    expect(
      harnessSessionKey(turn({ studioCli: { org: "example-org" } })),
    ).not.toBe(harnessSessionKey(turn()));
  });

  test("a renewed token of a server the sandbox signs in to directly gets a new session, a new run key on the others doesn't", () => {
    const key = (tokens: { direct: string; run: string }) =>
      harnessSessionKey(
        turn({
          orgMcps: [
            {
              name: "figma",
              url: "https://mcp.figma.com/mcp",
              headers: { Authorization: `Bearer ${tokens.direct}` },
            },
            {
              name: "tracker",
              url: "https://studio.test/api/example-org/mcp/conn_tracker",
              headers: { Authorization: `Bearer ${tokens.run}` },
            },
          ],
        }),
      );
    const first = key({ direct: "token_first", run: "key_first" });
    expect(key({ direct: "token_first", run: "key_second" })).toBe(first);
    expect(key({ direct: "token_second", run: "key_first" })).not.toBe(first);
  });

  test("anything that shapes the session gets a new one", () => {
    expect(harnessSessionKey(turn({ mode: "plan" }))).not.toBe(
      harnessSessionKey(turn()),
    );
    expect(
      harnessSessionKey(
        turn({
          mcp: { url: "https://other.test/mcp", headers: {}, expiresAt: 1 },
        }),
      ),
    ).not.toBe(harnessSessionKey(turn()));
  });

  // A kept CLI process holds one memory folder for its whole life.
  test("a different memory, or none, never reuses a kept session", () => {
    const mine = { enabled: true, directory: "users/user_1" };
    const keys = [
      harnessSessionKey(turn()),
      harnessSessionKey(turn({ memory: { enabled: false } })),
      harnessSessionKey(turn({ memory: mine })),
      harnessSessionKey(
        turn({ memory: { enabled: true, directory: "users/user_2" } }),
      ),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(harnessSessionKey(turn({ memory: { ...mine } }))).toBe(keys[2]!);
  });
});

describe("harnessRunsInSandbox", () => {
  test("claude-code is sandbox-hosted", () => {
    expect(harnessRunsInSandbox("claude-code")).toBe(true);
    expect(harnessRunsInSandbox("codex")).toBe(true);
  });

  test("decopilot is not — it runs in-process", () => {
    expect(harnessRunsInSandbox("decopilot")).toBe(false);
  });
});

describe("the dispatch result wire", () => {
  test("a clean run parses to chunks and no error", () => {
    const parsed = harnessRunResultSchema.parse({
      chunks: [{ type: "start" }, { type: "finish" }],
      error: null,
    });
    expect(parsed.chunks).toHaveLength(2);
    expect(parsed.error).toBeNull();
  });

  test("a crash carries its partial chunks alongside the error", () => {
    const parsed = harnessRunResultSchema.parse({
      chunks: [{ type: "start" }],
      error: { code: "harness_crashed", message: "boom" },
    });
    expect(parsed.chunks).toEqual([{ type: "start" }]);
    expect(parsed.error).toEqual({ code: "harness_crashed", message: "boom" });
  });

  test("a missing error field is the same as none", () => {
    expect(harnessRunResultSchema.parse({ chunks: [] }).error).toBeNull();
  });

  test("a body without chunks is malformed, not an empty run", () => {
    // The client throws on this rather than recording a silent success.
    expect(harnessRunResultSchema.safeParse({ error: null }).success).toBe(
      false,
    );
    expect(harnessRunResultSchema.safeParse(null).success).toBe(false);
  });

  test("keepalive whitespace before the body stays parseable", () => {
    // The daemon pads a quiet run with newlines so the transport doesn't hang
    // up; `res.json()` has to skip them without any framing.
    expect(
      harnessRunResultSchema.parse(
        JSON.parse('\n\n\n{"chunks":[],"error":null}'),
      ).chunks,
    ).toEqual([]);
  });

  test("`done` marks the run's last frame, and defaults to false", () => {
    // The client tells "the run ended" from "the pod vanished mid-turn" by this
    // flag alone, so an absent one must never read as a finished run.
    expect(harnessRunResultSchema.parse({ chunks: [], done: true }).done).toBe(
      true,
    );
    expect(harnessRunResultSchema.parse({ chunks: [] }).done).toBe(false);
  });
});

describe("ndjsonLines", () => {
  test("a corrupt line throws a clear error instead of a bare SyntaxError", async () => {
    const seen: unknown[] = [];
    let thrown: unknown;
    try {
      for await (const line of ndjsonLines(
        bodyOf('{"chunks":[]}\nnot json\n'),
      )) {
        seen.push(line);
      }
    } catch (err) {
      thrown = err;
    }
    expect(seen).toEqual([{ chunks: [] }]);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/non-JSON line/);
  });

  test("a socket closed mid-stream is unreachable, so the run continues", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"chunks":[]}\n'));
      },
      pull(controller) {
        controller.error(
          new Error("The socket connection was closed unexpectedly."),
        );
      },
    });
    const seen: unknown[] = [];
    let thrown: unknown;
    try {
      for await (const line of ndjsonLines(body)) seen.push(line);
    } catch (err) {
      thrown = err;
    }
    expect(seen).toEqual([{ chunks: [] }]);
    expect(thrown).toBeInstanceOf(SandboxUnreachableError);
    // The daemon may still have the run, so it is worth re-attaching to.
    expect((thrown as SandboxUnreachableError).streamLost).toBe(true);
  });

  test("a chunk boundary mid multi-byte character does not lose the rest of the line", async () => {
    // "日" is 3 UTF-8 bytes (E6 97 A5); split the read right after the first.
    const text = '{"chunks":[],"note":"日本語"}\n';
    const bytes = new TextEncoder().encode(text);
    const cut = bytes.indexOf(0xe6) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });
    const seen: unknown[] = [];
    for await (const line of ndjsonLines(body)) seen.push(line);
    expect(seen).toEqual([{ chunks: [], note: "日本語" }]);
  });

  test("a runaway line without a newline is refused instead of buffered forever", async () => {
    // No trailing newline — the whole thing is one buffered, unterminated tail.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`{"x":"${"a".repeat(70_000_000)}`),
        );
        controller.close();
      },
    });
    let thrown: unknown;
    try {
      for await (const _ of ndjsonLines(body)) void _;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/without a newline/);
  });

  test("a non-transport read failure stays terminal", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("unauthorized"));
      },
    });
    let thrown: unknown;
    try {
      for await (const _ of ndjsonLines(body)) void _;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(SandboxUnreachableError);
  });
});

describe("isUnreachableStatus", () => {
  test("404/410/5xx are the pod being gone", () => {
    // 404: the proxy found no sandbox. 410: the claim was reaped.
    for (const status of [404, 410, 500, 502, 503]) {
      expect(isUnreachableStatus(status)).toBe(true);
    }
  });

  test("the daemon's own rejections are not", () => {
    // These fail the same way on a fresh pod, so continuing there just burns a
    // boot and a model turn.
    for (const status of [400, 401, 403, 409]) {
      expect(isUnreachableStatus(status)).toBe(false);
    }
  });
});

describe("pushSandboxEnv", () => {
  const fakeProvider = (proxyDaemonRequest: () => Promise<Response>) =>
    ({ proxyDaemonRequest }) as unknown as Parameters<typeof pushSandboxEnv>[0];

  test("a wedged/dead daemon is retriable, not a hard failure", async () => {
    const provider = fakeProvider(() => {
      throw new Error("The operation was aborted due to timeout");
    });
    let thrown: unknown;
    try {
      await pushSandboxEnv(provider, "handle-1", { FOO: "bar" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SandboxUnreachableError);
  });

  test("the daemon's own rejection of the config is a hard failure", async () => {
    const provider = fakeProvider(
      async () => new Response("bad env", { status: 400 }),
    );
    let thrown: unknown;
    try {
      await pushSandboxEnv(provider, "handle-1", { FOO: "bar" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).not.toBeInstanceOf(SandboxUnreachableError);
    expect(thrown).toBeInstanceOf(Error);
  });

  test("a 401/404/410/5xx status from the daemon is retriable, not a hard failure", async () => {
    for (const status of [401, 404, 410, 503]) {
      const provider = fakeProvider(
        async () => new Response("gone", { status }),
      );
      let thrown: unknown;
      try {
        await pushSandboxEnv(provider, "handle-1", { FOO: "bar" }, 1);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SandboxUnreachableError);
    }
  });

  test("waits out a gateway error from a waking VM instead of failing the turn", async () => {
    const statuses = [502, 503, 204];
    let calls = 0;
    const provider = fakeProvider(
      async () => new Response(null, { status: statuses[calls++] }),
    );
    await pushSandboxEnv(provider, "handle-1", { FOO: "bar" }, 1);
    expect(calls).toBe(3);
  });

  test("gives up on a VM that never wakes, with the last status", async () => {
    let calls = 0;
    const provider = fakeProvider(async () => {
      calls++;
      return new Response("bad gateway", { status: 502 });
    });
    let thrown: unknown;
    try {
      await pushSandboxEnv(provider, "handle-1", { FOO: "bar" }, 1);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SandboxUnreachableError);
    expect(String(thrown)).toContain("502");
    expect(calls).toBe(6);
  });

  test("a 404 is the sandbox gone, not waking — no wait", async () => {
    let calls = 0;
    const provider = fakeProvider(async () => {
      calls++;
      return new Response("gone", { status: 404 });
    });
    await pushSandboxEnv(provider, "handle-1", { FOO: "bar" }, 1).catch(
      () => {},
    );
    expect(calls).toBe(1);
  });
});

describe("cancelDaemonRun", () => {
  test("DELETEs the turn's run on the daemon", async () => {
    const calls: { handle: string; path: string; method: string }[] = [];
    const provider = {
      proxyDaemonRequest: async (
        handle: string,
        path: string,
        init: { method: string },
      ) => {
        calls.push({ handle, path, method: init.method });
        return new Response(null, { status: 204 });
      },
    } as unknown as Parameters<typeof cancelDaemonRun>[0];
    await cancelDaemonRun(provider, "handle-1", "thread-1:fence-1");
    expect(calls).toEqual([
      {
        handle: "handle-1",
        path: "/_sandbox/runs/thread-1%3Afence-1",
        method: "DELETE",
      },
    ]);
  });

  test("never throws: a dead or rejecting daemon leaves the stop to its grace", async () => {
    const throwing = {
      proxyDaemonRequest: async () => {
        throw new Error("connection refused");
      },
    } as unknown as Parameters<typeof cancelDaemonRun>[0];
    const rejecting = {
      proxyDaemonRequest: async () => new Response("nope", { status: 503 }),
    } as unknown as Parameters<typeof cancelDaemonRun>[0];
    await expect(cancelDaemonRun(throwing, "h", "r")).resolves.toBeUndefined();
    await expect(cancelDaemonRun(rejecting, "h", "r")).resolves.toBeUndefined();
  });
});

describe("dispatchWithContinuation", () => {
  test("a healthy dispatch is forwarded verbatim", async () => {
    const seen: Array<{ reason: string } | null> = [];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (resume) => {
          seen.push(resume);
          return dispatch([chunk("start"), chunk("finish")])();
        },
      }),
    );
    expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
    expect(seen).toEqual([null]);
  });

  test("a lost sandbox continues the turn: partial work kept, resume passed, second `start` dropped", async () => {
    const resumes: Array<{ reason: string } | null> = [];
    let attempt = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (resume) => {
          resumes.push(resume);
          attempt++;
          return attempt === 1
            ? dispatch(
                [chunk("start", { messageId: "msg_a" }), chunk("text-delta")],
                new SandboxUnreachableError("pod gone"),
              )()
            : dispatch([
                chunk("start", { messageId: "msg_b" }),
                chunk("text-delta"),
                chunk("finish"),
              ])();
        },
      }),
    );
    // The interrupted attempt's chunks reach the projector, then the
    // continuation extends the SAME message — its `start` (which would re-id
    // that message) is dropped.
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "text-delta",
      "finish",
    ]);
    expect((chunks[0] as { messageId?: string }).messageId).toBe("msg_a");
    // The second dispatch is told it is continuing, and why.
    expect(resumes[0]).toBeNull();
    expect(resumes[1]?.reason).toContain("pod gone");
  });

  test("a continuation does not re-stamp model metadata", async () => {
    // Mirrors the real `dispatchOnce`, which wraps each attempt in `withModelMetadata`.
    let attempt = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (resume) => {
          attempt++;
          const first = attempt === 1;
          return withModelMetadata(
            first
              ? dispatch(
                  [chunk("start"), chunk("text-delta")],
                  new SandboxUnreachableError("pod gone"),
                )()
              : dispatch([chunk("start"), chunk("finish")])(),
            resume ? null : "claude-sonnet-5",
            "anthropic",
          );
        },
      }),
    );
    expect(chunks.filter((c) => c.type === "message-metadata")).toHaveLength(1);
  });

  test("an attempt that died before streaming anything lets the continuation open the message", async () => {
    // Dropping this `start` too left the run with parts and no message: the
    // projector never opened one, so the turn rendered empty.
    let attempt = 0;
    const resumes: Array<{ reason: string } | null> = [];
    const revalidations: boolean[] = [];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (resume, revalidate) => {
          resumes.push(resume);
          revalidations.push(revalidate);
          return ++attempt === 1
            ? dispatch([], new SandboxUnreachableError("pod never answered"))()
            : dispatch([
                chunk("start", { messageId: "msg_b" }),
                chunk("finish"),
              ])();
        },
      }),
    );
    expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
    expect((chunks[0] as { messageId?: string }).messageId).toBe("msg_b");
    expect(resumes).toEqual([null, null]);
    expect(revalidations).toEqual([false, true]);
  });

  test("a caller-supplied resume drops the harness's first `start` too", async () => {
    // The run already streamed on another pod, so this dispatch's `start` would
    // re-id a message the projector has written parts for.
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: { reason: "the previous studio process stopped" },
        aborted: () => false,
        dispatchOnce: () =>
          dispatch([chunk("start"), chunk("text-delta"), chunk("finish")])(),
      }),
    );
    expect(chunks.map((c) => c.type)).toEqual(["text-delta", "finish"]);
  });

  test("a harness failure is NOT continued — that turn already reported its terminal", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      dispatchOnce: () => {
        attempts++;
        return dispatch([chunk("start")], new Error("harness_crashed: boom"))();
      },
    });
    await expect(collect(run)).rejects.toThrow("harness_crashed");
    expect(attempts).toBe(1);
  });

  test("an aborted run is not continued", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => true,
      dispatchOnce: () => {
        attempts++;
        return dispatch([], new SandboxUnreachableError("pod gone"))();
      },
    });
    await expect(collect(run)).rejects.toThrow("pod gone");
    expect(attempts).toBe(1);
  });

  test("a sandbox that keeps dying fails the run instead of looping", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      maxAttempts: 2,
      dispatchOnce: () => {
        attempts++;
        return dispatch([], new SandboxUnreachableError("pod gone again"))();
      },
    });
    await expect(collect(run)).rejects.toThrow("pod gone again");
    expect(attempts).toBe(2);
  });

  // The budget is CONSECUTIVE no-progress failures. A run that streamed work
  // between two unrelated apiserver hangups is the case this exists for: the
  // old lifetime count failed it on the second break however long it had run.
  test("a dispatch that made progress resets the continuation budget", async () => {
    let attempts = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        maxAttempts: 2,
        dispatchOnce: () => {
          attempts++;
          if (attempts === 3) return dispatch([chunk("finish")])();
          return dispatch(
            [chunk("start"), chunk("text-delta")],
            new SandboxUnreachableError("pod gone"),
          )();
        },
      }),
    );
    expect(attempts).toBe(3);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "text-delta",
      "finish",
    ]);
  });

  // Progress must reset the consecutive no-progress budget to zero, not one.
  test("progress grants the full consecutive-failure budget again, not one less", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      maxAttempts: 2,
      dispatchOnce: () => {
        attempts++;
        if (attempts === 1) {
          return dispatch(
            [chunk("start"), chunk("text-delta")],
            new SandboxUnreachableError("pod gone"),
          )();
        }
        return dispatch([], new SandboxUnreachableError("pod gone again"))();
      },
    });
    await expect(collect(run)).rejects.toThrow("pod gone again");
    // attempt 1 progresses; attempts 2-3 spend the full maxAttempts budget again.
    expect(attempts).toBe(3);
  });

  test("the total ceiling stops a pod that dies after every chunk", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      maxAttempts: 2,
      maxTotalAttempts: 3,
      dispatchOnce: () => {
        attempts++;
        return dispatch(
          [chunk("text-delta")],
          new SandboxUnreachableError("pod gone yet again"),
        )();
      },
    });
    await expect(collect(run)).rejects.toThrow("pod gone yet again");
    expect(attempts).toBe(3);
  });

  // A displaced attempt must NOT continue: continuing re-dispatches the same
  // runId, which takes the run back off the successor that displaced us — the
  // two attempts would trade it back and forth until maxAttempts.
  test("a superseded attempt stops instead of taking the run back", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      dispatchOnce: () => {
        attempts++;
        return dispatch(
          [chunk("start"), chunk("text-delta")],
          new RunSupersededError("a newer dispatch took over this run"),
        )();
      },
    });
    await expect(collect(run)).rejects.toThrow("a newer dispatch took over");
    expect(attempts).toBe(1);
  });

  test("a deserialized superseded error (after DBOS replay) stops without retrying", async () => {
    // DBOS serializes errors, losing subclasses; the `superseded` property survives.
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      dispatchOnce: () => {
        attempts++;
        const err = new RunSupersededError("a newer dispatch took over");
        const deserialized = Object.assign(
          new Error(err.message),
          JSON.parse(JSON.stringify({ ...err })),
        );
        return dispatch([chunk("start"), chunk("text-delta")], deserialized)();
      },
    });
    await expect(collect(run)).rejects.toThrow("a newer dispatch took over");
    expect(attempts).toBe(1);
  });
});

describe("dispatchWithContinuation — a sandbox still waking", () => {
  const envPushTimeout = () =>
    new SandboxUnreachableError(
      "could not push the model env to the sandbox: The operation timed out",
    );
  const silent = () =>
    new SandboxUnreachableError(
      "no output from the sandbox for 90s",
      undefined,
      {
        silentSince: 1_000,
      },
    );

  test("an attempt that got nothing out of the sandbox restarts it on the next one", async () => {
    const recovers: unknown[] = [];
    const before = Date.now();
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (_resume, _revalidate, recover) => {
          recovers.push(recover);
          return recovers.length === 1
            ? dispatch([], envPushTimeout())()
            : dispatch([chunk("start"), chunk("finish")])();
        },
      }),
    );
    expect(recovers[0]).toBeUndefined();
    const [, second] = recovers as Array<{ step: string; silentSince: number }>;
    expect(second?.step).toBe("restart");
    // Since the failed attempt started, not the epoch.
    expect(second?.silentSince).toBeGreaterThanOrEqual(before);
  });

  // The failure that ended runs as unreachable without the restart ever being
  // tried: the env push timed out on a VM still waking, and the next dispatch
  // went silent. Both spent the no-progress budget.
  test("an env-push timeout then a silence reaches the restart and then a replacement", async () => {
    const recovers: Array<{ step: string } | undefined> = [];
    let recovered: "restarted" | "replaced" | undefined;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        maxAttempts: 2,
        recovered: () => recovered,
        dispatchOnce: (_resume, _revalidate, recover) => {
          recovers.push(recover);
          // What the provider reports for the ensure this attempt asked for.
          recovered =
            recover?.step === "restart"
              ? "restarted"
              : recover?.step === "replace"
                ? "replaced"
                : undefined;
          if (recovers.length === 1) return dispatch([], envPushTimeout())();
          if (recovers.length === 2) return dispatch([], silent())();
          return dispatch([chunk("start"), chunk("finish")])();
        },
      }),
    );
    expect(recovers.map((r) => r?.step)).toEqual([
      undefined,
      "restart",
      "replace",
    ]);
    expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
  });

  test("a provider that does not restart still gives up after two attempts without progress", async () => {
    let attempts = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      maxAttempts: 2,
      recovered: () => undefined,
      dispatchOnce: () => {
        attempts++;
        return dispatch([], attempts === 1 ? envPushTimeout() : silent())();
      },
    });
    await expect(collect(run)).rejects.toThrow("no output from the sandbox");
    expect(attempts).toBe(2);
  });

  test("a stream that broke is continued without a restart, progress or not", async () => {
    for (const before of [[], [chunk("start"), chunk("text-delta")]]) {
      const recovers: unknown[] = [];
      await collect(
        dispatchWithContinuation({
          runId: "run_1",
          resume: null,
          aborted: () => false,
          dispatchOnce: (_resume, _revalidate, recover) => {
            recovers.push(recover);
            return recovers.length === 1
              ? dispatch(
                  before,
                  new SandboxUnreachableError(
                    "the sandbox stream broke mid-run",
                    undefined,
                    { streamLost: true },
                  ),
                )()
              : dispatch([chunk("finish")])();
          },
        }),
      );
      expect(recovers).toEqual([undefined, undefined]);
    }
  });

  test("a stream that broke after progress is continued without a restart", async () => {
    const recovers: unknown[] = [];
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        dispatchOnce: (_resume, _revalidate, recover) => {
          recovers.push(recover);
          return recovers.length === 1
            ? dispatch(
                [chunk("start"), chunk("text-delta")],
                new SandboxUnreachableError("the sandbox stream broke mid-run"),
              )()
            : dispatch([chunk("finish")])();
        },
      }),
    );
    expect(recovers).toEqual([undefined, undefined]);
  });
});

describe("daemonHoldsRun", () => {
  test("a daemon that answers the detach can take a re-attach", () => {
    // 204: it let go of the stream it was still writing into.
    expect(daemonHoldsRun(204)).toBe(true);
    // 409: nothing attached — it saw the drop, or no longer has the run.
    expect(daemonHoldsRun(409)).toBe(true);
  });

  test("anything else needs the continuation's ensure", () => {
    // 401: a daemon recreated under the claim, on a token we do not hold.
    for (const status of [null, 401, 404, 410, 500, 502, 503]) {
      expect(daemonHoldsRun(status)).toBe(false);
    }
  });
});

describe("dispatchWithContinuation — re-attach on a lost stream", () => {
  type Call = {
    resume: { reason: string } | null;
    revalidate: boolean;
    recover: unknown;
    reattach: boolean;
  };
  const silent = () =>
    new SandboxUnreachableError(
      "no output from the sandbox for 90s",
      undefined,
      {
        silentSince: 1_000,
      },
    );

  test("a silent stream on a daemon that still answers re-attaches to the same run", async () => {
    const calls: Call[] = [];
    let probes = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => {
          probes++;
          return true;
        },
        dispatchOnce: (resume, revalidate, recover, reattach) => {
          calls.push({ resume, revalidate, recover, reattach });
          return calls.length === 1
            ? dispatch([chunk("start"), chunk("text-delta")], silent())()
            : // The daemon replays what it buffered, then the run goes on.
              dispatch([chunk("text-delta"), chunk("finish")])();
        },
      }),
    );
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "text-delta",
      "finish",
    ]);
    expect(probes).toBe(1);
    // No revalidation and no restart: either would disturb the live run.
    expect(calls[1]).toMatchObject({
      revalidate: false,
      recover: undefined,
      reattach: true,
    });
  });

  test("a stream cut short or broken is re-attached too", async () => {
    for (const lost of [
      new SandboxUnreachableError(
        "the sandbox stream broke mid-run",
        undefined,
        {
          streamLost: true,
        },
      ),
      new SandboxUnreachableError(
        "the sandbox stopped streaming after 3 chunks without finishing the run",
        undefined,
        { streamLost: true },
      ),
    ]) {
      const calls: Call[] = [];
      await collect(
        dispatchWithContinuation({
          runId: "run_1",
          resume: null,
          aborted: () => false,
          releaseLostStream: async () => true,
          dispatchOnce: (resume, revalidate, recover, reattach) => {
            calls.push({ resume, revalidate, recover, reattach });
            return calls.length === 1
              ? dispatch([chunk("start")], lost)()
              : dispatch([chunk("finish")])();
          },
        }),
      );
      expect(calls.map((c) => c.reattach)).toEqual([false, true]);
    }
  });

  test("a sandbox that never answered the dispatch is not probed for a run", async () => {
    let probes = 0;
    const calls: Call[] = [];
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => {
          probes++;
          return true;
        },
        dispatchOnce: (resume, revalidate, recover, reattach) => {
          calls.push({ resume, revalidate, recover, reattach });
          return calls.length === 1
            ? dispatch(
                [],
                new SandboxUnreachableError("sandbox dispatch failed (503)"),
              )()
            : dispatch([chunk("start"), chunk("finish")])();
        },
      }),
    );
    expect(probes).toBe(0);
    expect(calls[1]).toMatchObject({ revalidate: true, reattach: false });
  });

  test("a daemon that does not answer the probe goes to the continuation path", async () => {
    const calls: Call[] = [];
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => false,
        dispatchOnce: (resume, revalidate, recover, reattach) => {
          calls.push({ resume, revalidate, recover, reattach });
          return calls.length === 1
            ? dispatch([chunk("start"), chunk("text-delta")], silent())()
            : dispatch([chunk("finish")])();
        },
      }),
    );
    expect(calls[1]).toMatchObject({
      revalidate: true,
      recover: { step: "restart", silentSince: 1_000 },
      reattach: false,
    });
    expect(calls[1]?.resume?.reason).toContain("no output from the sandbox");
  });

  test("a probe that throws is a daemon that did not answer", async () => {
    const calls: Call[] = [];
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: () => Promise.reject(new Error("ECONNREFUSED")),
        dispatchOnce: (resume, revalidate, recover, reattach) => {
          calls.push({ resume, revalidate, recover, reattach });
          return calls.length === 1
            ? dispatch([chunk("start")], silent())()
            : dispatch([chunk("finish")])();
        },
      }),
    );
    expect(calls.map((c) => c.reattach)).toEqual([false, false]);
  });

  test("failed re-attaches spend none of the continuation budget, then the pod is revalidated", async () => {
    const calls: Call[] = [];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        maxAttempts: 2,
        maxReattaches: 2,
        releaseLostStream: async () => true,
        dispatchOnce: (resume, revalidate, recover, reattach) => {
          calls.push({ resume, revalidate, recover, reattach });
          return calls.length < 4
            ? dispatch(calls.length === 1 ? [chunk("start")] : [], silent())()
            : dispatch([chunk("text-delta"), chunk("finish")])();
        },
      }),
    );
    expect(calls.map((c) => [c.reattach, c.revalidate])).toEqual([
      [false, false],
      [true, false],
      [true, false],
      [false, true],
    ]);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "finish",
    ]);
  });

  test("a run whose stream cannot be re-attached nor continued fails as unreachable", async () => {
    let dispatches = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      maxAttempts: 2,
      maxReattaches: 2,
      releaseLostStream: async () => true,
      dispatchOnce: () => {
        dispatches++;
        return dispatch([], silent())();
      },
    });
    const err = await collect(run).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxUnreachableError);
    expect((err as Error).message).toStartWith("[SANDBOX_UNREACHABLE]");
    // first dispatch, two re-attaches, one continuation on a revalidated pod.
    expect(dispatches).toBe(4);
  });

  test("progress between losses grants the re-attach budget again, up to the total cap", async () => {
    const reattachFlags: boolean[] = [];
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        maxReattaches: 1,
        maxTotalReattaches: 3,
        // Keep the continuation from ending the run first.
        maxAttempts: 10,
        maxTotalAttempts: 10,
        releaseLostStream: async () => true,
        dispatchOnce: (_resume, _revalidate, _recover, reattach) => {
          reattachFlags.push(reattach);
          if (reattachFlags.length > 5) return dispatch([chunk("finish")])();
          return dispatch([chunk("text-delta")], silent())();
        },
      }),
    );
    // Three re-attaches, each after progress, then the cap hands the next loss
    // to the continuation path.
    expect(reattachFlags).toEqual([false, true, true, true, false, false]);
  });
});

// Which terminal code continues the turn, which drops it quietly, and which
// fails it. `sandbox_gone` is the one that changed: the daemon reported an
// evicted pod as `cancelled`, so a turn nobody stopped was settled as a
// deliberate cancel and never retried.
describe("errorForTerminal", () => {
  test("a sandbox that could not finish is continuable, not a failure", () => {
    const err = errorForTerminal("sandbox_gone", "the sandbox stopped mid-run");
    expect(err).toBeInstanceOf(SandboxUnreachableError);
    expect(isRunSuperseded(err)).toBe(false);
  });

  test("a takeover stops this attempt quietly", () => {
    const err = errorForTerminal("superseded", "a newer dispatch took over");
    expect(isRunSuperseded(err)).toBe(true);
    expect(err).not.toBeInstanceOf(SandboxUnreachableError);
  });

  // A cancel a human asked for, and a harness that really crashed, are the
  // run's own outcome — continuing either would re-run work that already ended.
  test("a run this pod left is neither continued here nor failed", () => {
    expect(errorForTerminal("detached", "")).toBeInstanceOf(RunDetachedError);
  });

  // The daemon's own check found no outbound network: a restart keeps the
  // same network, so the continuation replaces the sandbox.
  test("a sandbox that lost its network is continued on a replacement, with its reason", () => {
    const reason =
      "[SANDBOX_UNREACHABLE] the sandbox lost its internet access: api.example.test:443 did not answer for 60s";
    const err = errorForTerminal("sandbox_offline", reason);
    expect(err).toBeInstanceOf(SandboxUnreachableError);
    expect((err as SandboxUnreachableError).recoverWith).toBe("replace");
    expect((err as SandboxUnreachableError).streamLost).toBe(false);
    expect(err.message).toBe(reason);
  });

  test("a real terminal fails the run", () => {
    for (const code of ["cancelled", "harness_crashed", "bad_input"]) {
      const err = errorForTerminal(code, "why");
      expect(err).not.toBeInstanceOf(SandboxUnreachableError);
      expect(isRunSuperseded(err)).toBe(false);
      expect(err.message).toBe(`${code}: why`);
    }
  });
});

describe("isRunSuperseded", () => {
  test("recognizes a superseded attempt", () => {
    expect(isRunSuperseded(new RunSupersededError("taken over"))).toBe(true);
  });

  test("does not mistake other failures for a takeover", () => {
    expect(isRunSuperseded(new SandboxUnreachableError("pod gone"))).toBe(
      false,
    );
    expect(isRunSuperseded(new Error("cancelled: run cancelled"))).toBe(false);
    expect(isRunSuperseded(undefined)).toBe(false);
  });

  // The error is thrown from inside a DBOS step, which serializes it into the
  // durable journal and rebuilds a PLAIN Error on replay — the subclass is gone,
  // so `instanceof` silently reports false and the run gets failed after all.
  // Only an own-enumerable property survives that round trip.
  test("survives the DBOS step boundary, where the subclass does not", () => {
    const thrown = new RunSupersededError("taken over");
    const replayed = Object.assign(
      new Error(thrown.message),
      JSON.parse(JSON.stringify({ ...thrown })),
    );
    expect(replayed instanceof RunSupersededError).toBe(false);
    expect(isRunSuperseded(replayed)).toBe(true);
  });
});

describe("describeTermination", () => {
  test("an OOM kill names the limit, because that is the actionable part", () => {
    expect(
      describeTermination({
        reason: "OOMKilled",
        oomKilled: true,
        exitCode: 137,
        memoryLimit: "4Gi",
      }),
    ).toBe(
      "it was killed by the kernel for exceeding its memory limit (memory limit 4Gi) — OOMKilled",
    );
  });

  test("an OOM kill still reports without a known limit", () => {
    expect(
      describeTermination({ reason: "OOMKilled", oomKilled: true }),
    ).toContain("OOMKilled");
  });

  // Null is what makes the caller fall back to its unqualified message, so
  // "nothing to add" must never render as a sentence.
  test("nothing to add returns null, not a sentence", () => {
    expect(describeTermination(null)).toBeNull();
    expect(
      describeTermination({ reason: "Completed", oomKilled: false }),
    ).toBeNull();
  });

  test("any other termination reason is reported with its exit code", () => {
    expect(
      describeTermination({ reason: "Error", oomKilled: false, exitCode: 1 }),
    ).toBe("the sandbox container terminated with reason Error (exit code 1)");
  });
});

describe("a lost sandbox's cause reaches the agent and the thread", () => {
  test("the continuation is told it was an OOM, and what to do about it", async () => {
    const resumes: Array<{ reason: string } | null> = [];
    let attempt = 0;
    await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        lastHandle: () => "thread-abc",
        describeTermination: async (handle) =>
          handle === "thread-abc"
            ? "it was OOMKilled (memory limit 4Gi)"
            : null,
        dispatchOnce: (resume) => {
          resumes.push(resume);
          return ++attempt === 1
            ? dispatch(
                [chunk("start")],
                new SandboxUnreachableError("stream broke"),
              )()
            : dispatch([chunk("start"), chunk("finish")])();
        },
      }),
    );
    expect(resumes[1]?.reason).toContain("OOMKilled");
    expect(resumes[1]?.reason).toContain("memory limit 4Gi");
    // Without these the model re-runs the step that was killed, or reports
    // edits it only remembers making.
    expect(resumes[1]?.reason).toContain("re-read the files");
    expect(resumes[1]?.reason).toContain("split it");
  });

  test("the last attempt's failure carries the OOM into the run's error, exactly one prefix", async () => {
    let thrown: unknown;
    try {
      await collect(
        dispatchWithContinuation({
          runId: "run_1",
          resume: null,
          aborted: () => false,
          maxAttempts: 1,
          lastHandle: () => "thread-abc",
          describeTermination: async () =>
            "it was OOMKilled (memory limit 4Gi)",
          dispatchOnce: () =>
            dispatch([], new SandboxUnreachableError("stream broke"))(),
        }),
      );
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as Error).message;
    expect(message).toContain("stream broke");
    expect(message).toContain("OOMKilled");
    // The prefix is what marks the failure transient downstream; doubling it
    // would still match, but the user reads this string.
    expect(message.match(/\[SANDBOX_UNREACHABLE\]/g)).toHaveLength(1);
  });

  test("an unknowable termination leaves the message it already had", async () => {
    let thrown: unknown;
    try {
      await collect(
        dispatchWithContinuation({
          runId: "run_1",
          resume: null,
          aborted: () => false,
          maxAttempts: 1,
          lastHandle: () => "thread-abc",
          describeTermination: async () => null,
          dispatchOnce: () =>
            dispatch([], new SandboxUnreachableError("stream broke"))(),
        }),
      );
    } catch (err) {
      thrown = err;
    }
    expect((thrown as Error).message).toBe(
      "[SANDBOX_UNREACHABLE] stream broke",
    );
  });

  test("a probe that throws never fails the run it was explaining", async () => {
    let attempt = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        lastHandle: () => "thread-abc",
        describeTermination: async () => {
          throw new Error("kube api down");
        },
        dispatchOnce: () =>
          ++attempt === 1
            ? dispatch([], new SandboxUnreachableError("stream broke"))()
            : dispatch([chunk("start"), chunk("finish")])(),
      }),
    );
    expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
  });
});

describe("describeTermination — eviction", () => {
  // An eviction was explicitly in the "carries no information" list, so a run
  // whose pod was taken away for filling a volume reported only that the
  // sandbox went away. The kubelet's message names the resource and the limit,
  // which is the difference between an unexplained failure and a fixable one.
  test("names the resource the pod ran out of", () => {
    const text = describeTermination({
      reason: "Evicted",
      oomKilled: false,
      evictionMessage:
        'Usage of EmptyDir volume "tmp" exceeds the limit "1Gi".',
    });

    expect(text).toContain("evicted");
    expect(text).toContain('EmptyDir volume "tmp"');
    expect(text).toContain('"1Gi"');
  });

  // Retrying an eviction onto a fresh pod hits the same cap, so the text has to
  // say so — otherwise the run loops and every attempt reads as bad luck.
  test("says a retry will hit the same limit", () => {
    expect(
      describeTermination({ reason: "Evicted", oomKilled: false }),
    ).toContain("same limit");
  });
});

describe("sandboxStateInstruction", () => {
  const withRepo = {
    cwd: "/repo",
    repo: { owner: "acme", name: "web", linked: true },
    branch: "sandbox/thread-thrd_abc",
  } as const;
  const emptyCheckoutDir = {
    cwd: "/repo",
    branch: "sandbox/thread-thrd_abc",
  } as const;
  const sharedSandbox = { cwd: null };
  const noRepository = [emptyCheckoutDir, sharedSandbox];

  // The whole point is that Studio ANSWERS this rather than making the model
  // find out: both wrong guesses cost the run minutes (a needless cold start,
  // or polling a port nothing listens on).
  test("a warm pod is told not to install or start a second server", () => {
    expect(sandboxStateInstruction(true, withRepo)).toBe(
      "Your sandbox is WARM: the repository is cloned, its dependencies are " +
        "already installed, and the dev server is already running and " +
        "hot-reloading your edits. Do not install anything and do not start a " +
        "second server — find the running one's port (`ss -ltnp`) and use it.",
    );
  });

  test("a cold pod with a repository is told nothing is installed", () => {
    expect(sandboxStateInstruction(false, withRepo)).toBe(
      "Your sandbox is a bare CHECKOUT: nothing is installed and no dev server " +
        "is running. Usually you don't need one — read the code path end to " +
        "end, run the repo's tests, `curl` the LIVE site. If you must see your " +
        "change rendered, install and start the server ONCE in the background " +
        "and poll until it answers; it is a cold start, so expect minutes.",
    );
  });

  // Told it had a checkout, a chat with no repository went looking for one.
  test("a run with no repository is not told it has a checkout", () => {
    for (const workspace of noRepository) {
      const text = sandboxStateInstruction(false, workspace);
      expect(text).toStartWith("No repository is attached to this run.");
      for (const absent of ["CHECKOUT", "dev server", "tests", "LIVE site"]) {
        expect(text).not.toContain(absent);
      }
    }
  });

  test("a run with no repository is told what outlives the sandbox", () => {
    for (const workspace of noRepository) {
      const text = sandboxStateInstruction(false, workspace);
      expect(text).toContain("outside `/app/org/` is deleted with the sandbox");
      expect(text).toContain("`/app/org/output/`");
    }
  });

  test("a run in an empty checkout directory is told how to attach a repository", () => {
    const text = sandboxStateInstruction(false, emptyCheckoutDir);
    expect(text).toContain("you can still write and run code in it");
    expect(text).toContain("the Studio tool `TASK_ADD_REPO`");
    expect(text).toContain("with no arguments it lists them");
    expect(text).toContain("Never clone with an access token typed into a");
  });

  // Asked for a repository's issues, a chat ran `gh` with no login, then looked for a GitHub connection.
  test("a run in an empty checkout directory is told issues and pull requests go through the repository", () => {
    const text = sandboxStateInstruction(false, emptyCheckoutDir);
    expect(text).toContain("lives in its repositories, not in a connection");
    expect(text).toContain("(code, issues, pull requests)");
    expect(text).toContain("(`gh` or `glab`), which have no login before that");
  });

  // `TASK_ADD_REPO` clones into the run's own checkout directory, which a run on a shared sandbox does not have.
  test("a run on a shared sandbox is not pointed at TASK_ADD_REPO", () => {
    const text = sandboxStateInstruction(false, sharedSandbox);
    expect(text).not.toContain("TASK_ADD_REPO");
    expect(text).not.toContain("working directory");
  });

  // Only a claim that names a repository adopts a warm pod, so the pod wins over a workspace read before it.
  test("a warm pod keeps the warm text whatever the workspace says", () => {
    for (const workspace of noRepository) {
      expect(sandboxStateInstruction(true, workspace)).toBe(
        sandboxStateInstruction(true, withRepo),
      );
    }
  });

  // No hedging in any branch — a "may be running" would put the model right
  // back to checking, which is what this replaced.
  test("no branch hedges", () => {
    for (const warm of [true, false]) {
      for (const workspace of [withRepo, ...noRepository]) {
        expect(sandboxStateInstruction(warm, workspace)).not.toContain("may");
      }
    }
  });
});

describe("orgOutputFallbackInstruction", () => {
  const text = orgOutputFallbackInstruction("thrd_abc");

  test("names the run's own folder in the outputs mount, never /tmp", () => {
    expect(text).toContain("/app/org/output");
    expect(text).toContain("/app/org/.outputs/thrd_abc/");
    expect(text).toContain("never use `/tmp`");
  });

  test("only while the mount point exists, never by creating it", () => {
    expect(text).toContain("but `/app/org/.outputs` does");
    expect(text).toContain("Never create `/app/org/.outputs` yourself");
  });

  // The instruction is only worth giving if a comment that follows it renders.
  test("points at a path task comments turn into an image", () => {
    const shot = "/app/org/.outputs/thrd_abc/qa/after.png";
    expect(text).toContain(shot.slice(0, shot.lastIndexOf("qa/")));
    expect(sandboxPathsAsUploads(`![after](${shot})`, "acme")).toBe(
      "![after](/api/acme/fs/outputs/read?path=thrd_abc%2Fqa%2Fafter.png)",
    );
  });
});

describe("studioCliForRun", () => {
  test("sends the CLI surface unchanged with editor v8 off", () => {
    expect(studioCliForRun({ org: "acme" }, undefined)).toEqual({
      org: "acme",
    });
    expect(studioCliForRun({ org: "acme" }, { editorV8: false })).toEqual({
      org: "acme",
    });
  });

  test("turns on connection apps with editor v8", () => {
    expect(studioCliForRun({ org: "acme" }, { editorV8: true })).toEqual({
      org: "acme",
      connectionApps: true,
    });
  });
});

describe("sandboxContextInstruction", () => {
  const workspace = {
    cwd: "/repo",
    repo: { owner: "acme", name: "web", linked: true },
    branch: "dev-abc123",
  } as const;
  const editorV8 = { editorV8: true };

  test("a watched coding session in an Editor v8 project gets the Site Editor text", () => {
    const text = sandboxContextInstruction({
      warmPoolAdopted: false,
      workspace,
      interactive: true,
      projectMetadata: editorV8,
    });
    expect(text).toContain("npx deco schema push --draft dev-abc123");
    expect(text).toContain("Do not start another dev server");
    expect(text).not.toContain("bare CHECKOUT");
  });

  test("anything else keeps the sandbox state text", () => {
    const cases: Omit<
      Parameters<typeof sandboxContextInstruction>[0],
      "warmPoolAdopted"
    >[] = [
      { interactive: false, projectMetadata: editorV8, workspace },
      { interactive: true, projectMetadata: {}, workspace },
      { interactive: true, projectMetadata: null, workspace },
      {
        interactive: true,
        projectMetadata: editorV8,
        workspace: { cwd: "/repo", branch: "dev-abc123" },
      },
      {
        interactive: true,
        projectMetadata: editorV8,
        workspace: { cwd: null },
      },
      {
        interactive: true,
        projectMetadata: editorV8,
        workspace: { ...workspace, branch: "sandbox/thread-thrd_1-conn_1" },
      },
    ];
    for (const args of cases) {
      expect(
        sandboxContextInstruction({ warmPoolAdopted: false, ...args }),
      ).toBe(sandboxStateInstruction(false, args.workspace));
    }
  });
});

describe("a sandbox that goes silent, by the keepalive its daemon advertises", () => {
  test("2s keepalives: silent after 6s, and the run gives up a minute after the last byte", () => {
    const headers = new Headers({ "x-sandbox-keepalive-ms": "2000" });
    expect(streamSilence(headers)).toEqual({
      silenceMs: 6_000,
      giveUpAfterMs: 60_000,
    });
  });

  test("re-attaches back off: at once, then 2s, 4s, 8s, 16s, and 16s from there", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(reattachBackoffMs)).toEqual([
      0, 2_000, 4_000, 8_000, 16_000, 16_000, 16_000,
    ]);
  });

  test("a daemon that advertises nothing, or nonsense, keeps the 90s and the continuation", () => {
    for (const value of [null, "", "abc", "0", "-2000", "1.5"]) {
      const headers = new Headers();
      if (value !== null) headers.set("x-sandbox-keepalive-ms", value);
      expect(streamSilence(headers)).toEqual({ silenceMs: 90_000 });
    }
  });

  /** A body that sends one keepalive, then nothing ever again. */
  const stalled = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("\n"));
      },
    });

  test("a stalled stream from a fast daemon is called silent, with when to give up", async () => {
    const startedAt = Date.now();
    let error: unknown;
    try {
      for await (const _ of ndjsonLines(stalled(), undefined, {
        silenceMs: 30,
        giveUpAfterMs: 50,
      }))
        void _;
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SandboxUnreachableError);
    const lost = error as SandboxUnreachableError;
    expect(lost.giveUpBy).toBeGreaterThanOrEqual(startedAt + 50);
    expect(lost.giveUpBy).toBeLessThan(startedAt + 1_000);
  });

  test("an old daemon's stalled stream is not called silent on the short timeout", async () => {
    let close = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("\n"));
        close = () => controller.close();
      },
    });
    const reading = (async () => {
      for await (const _ of ndjsonLines(
        body,
        undefined,
        streamSilence(new Headers()),
      ))
        void _;
      return "ended";
    })().catch(() => "failed");
    const outcome = await Promise.race([
      reading,
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 200)),
    ]);
    expect(outcome).toBe("waiting");
    close();
    expect(await reading).toBe("ended");
  });

  const silentFast = (giveUpBy: number) =>
    new SandboxUnreachableError(
      "no output from the sandbox for 6s (3 keepalives missed)",
      undefined,
      { silentSince: giveUpBy - 10_000, giveUpBy },
    );

  test("past the deadline the sandbox is restarted and the turn continues there", async () => {
    const startedAt = Date.now();
    const giveUpBy = startedAt + 100;
    let attempts = 0;
    let cancelled = 0;
    let gaveUp: AbortSignal | undefined;
    let continued: EnsureOptions["recover"];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => true,
        cancelRun: async () => {
          cancelled++;
        },
        dispatchOnce: (_resume, _revalidate, recover, reattach, attempt) => {
          attempts++;
          if (attempts === 1) {
            return dispatch([chunk("start")], silentFast(giveUpBy))();
          }
          if (reattach) {
            gaveUp = attempt.signal;
            // The re-attach never gets a byte back.
            return (async function* () {
              await new Promise((resolve) => setTimeout(resolve, 2_000));
              yield* dispatch([], new Error("not reached in time"))();
            })();
          }
          continued = recover;
          return dispatch([
            chunk("start"),
            chunk("text-delta"),
            chunk("finish"),
          ])();
        },
      }),
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(attempts).toBe(3);
    expect(gaveUp?.aborted).toBe(true);
    expect(continued?.step).toBe("restart");
    // The continuation's takeover leaves one writer; a tombstone would refuse it.
    expect(cancelled).toBe(0);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "finish",
    ]);
  });

  test("a daemon that does not answer the detach goes to the continuation", async () => {
    const recovers: EnsureOptions["recover"][] = [];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: () => new Promise(() => {}),
        dispatchOnce: (_resume, _revalidate, recover) => {
          recovers.push(recover);
          return recovers.length === 1
            ? dispatch([chunk("start")], silentFast(Date.now() + 50))()
            : dispatch([chunk("finish")])();
        },
      }),
    );
    expect(recovers.map((r) => r?.step)).toEqual([undefined, "restart"]);
    expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
  });

  test("a continuation that cannot reach any sandbox fails clearly and stops the run", async () => {
    let attempts = 0;
    let cancelled = 0;
    const run = dispatchWithContinuation({
      runId: "run_1",
      resume: null,
      aborted: () => false,
      releaseLostStream: async () => false,
      cancelRun: async () => {
        cancelled++;
      },
      dispatchOnce: () => {
        attempts++;
        return attempts === 1
          ? dispatch([chunk("start")], silentFast(Date.now() + 50))()
          : dispatch(
              [],
              new SandboxUnreachableError(
                "could not reach the sandbox daemon: connect timeout",
              ),
            )();
      },
    });
    await expect(collect(run)).rejects.toThrow(
      "[SANDBOX_UNREACHABLE] could not reach the sandbox daemon",
    );
    expect(attempts).toBe(3);
    expect(cancelled).toBe(1);
  });

  // The daemon's own check found no outbound network and ended the run.
  test("a sandbox without network is replaced, not restarted, and the turn continues", async () => {
    const recovers: EnsureOptions["recover"][] = [];
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => true,
        dispatchOnce: (_resume, _revalidate, recover) => {
          recovers.push(recover);
          return recovers.length === 1
            ? dispatch(
                [chunk("start"), chunk("text-delta")],
                errorForTerminal(
                  "sandbox_offline",
                  "[SANDBOX_UNREACHABLE] the sandbox lost its internet access: api.example.test:443 did not answer for 60s",
                ),
              )()
            : dispatch([chunk("text-delta"), chunk("finish")])();
        },
      }),
    );
    expect(recovers.map((r) => r?.step)).toEqual([undefined, "replace"]);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "text-delta",
      "finish",
    ]);
  });

  // A network blip: the daemon cannot be reached for a moment, then can. The
  // run stays on the same sandbox, uncommitted work and all.
  test("a daemon that answers a later detach gets the run back on the same sandbox", async () => {
    let detaches = 0;
    let attempts = 0;
    let cancelled = 0;
    const startedAt = Date.now();
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => ++detaches > 1,
        cancelRun: async () => {
          cancelled++;
        },
        dispatchOnce: (_resume, _revalidate, recover, reattach) => {
          attempts++;
          if (attempts === 1) {
            return dispatch(
              [chunk("start")],
              silentFast(Date.now() + 10_000),
            )();
          }
          expect(reattach).toBe(true);
          expect(recover).toBeUndefined();
          return dispatch([chunk("text-delta"), chunk("finish")])();
        },
      }),
    );
    expect(detaches).toBe(2);
    // The second detach waited out the first backoff step.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900);
    expect(cancelled).toBe(0);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "finish",
    ]);
  });

  // A stream that stalled in the proxy path while the run kept going.
  test("a re-attach that hears from the daemon in time carries on with the run", async () => {
    let attempts = 0;
    const chunks = await collect(
      dispatchWithContinuation({
        runId: "run_1",
        resume: null,
        aborted: () => false,
        releaseLostStream: async () => true,
        dispatchOnce: (_resume, _revalidate, _recover, reattach, attempt) => {
          attempts++;
          if (attempts === 1) {
            return dispatch(
              [chunk("start"), chunk("text-delta")],
              silentFast(Date.now() + 100),
            )();
          }
          expect(reattach).toBe(true);
          return (async function* () {
            attempt.onRead();
            // Quiet past the deadline: the keepalive already proved it alive.
            await new Promise((resolve) => setTimeout(resolve, 200));
            yield chunk("text-delta");
            yield chunk("finish");
          })();
        },
      }),
    );
    expect(attempts).toBe(2);
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "text-delta",
      "text-delta",
      "finish",
    ]);
  });
});
