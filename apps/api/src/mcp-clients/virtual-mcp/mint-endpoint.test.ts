import { describe, expect, it } from "bun:test";
import { threadIdFromApiKey } from "@/core/context-factory";
import { mintRunScopeGrant, runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import {
  MissingOrganizationSlugError,
  mcpEndpointUrl,
  mcpKeyMetadata,
  mintMcpEndpoint,
  orgMcpServers,
  runKeyPermissions,
  uncredentialedRunEndpoint,
} from "./mint-endpoint";

const publicUrl = "https://studio.example.com";
const organization = { id: "org_1", slug: "acme" };

describe("mcpEndpointUrl", () => {
  it("points agent-tools at the agent's virtual MCP", () => {
    expect(
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir_123",
        organization,
        target: "agent-tools",
      }),
    ).toBe("https://studio.example.com/mcp/virtual-mcp/vir_123");
  });

  // The regression this whole change exists for: Decopilot aggregates no
  // connections, so an out-of-process harness pointed at its virtual MCP
  // connects successfully and sees zero tools. Management must NOT be
  // agent-scoped.
  it("points management at the org-scoped self MCP, ignoring the agent id", () => {
    const url = mcpEndpointUrl({
      publicUrl,
      agentId: "decopilot_org_1",
      organization,
      target: "management",
    });
    expect(url).toBe("https://studio.example.com/api/acme/mcp/self");
    expect(url).not.toContain("virtual-mcp");
    expect(url).not.toContain("decopilot_");
  });

  it("throws for a management endpoint with no slug, rather than building /api/undefined/", () => {
    expect(() =>
      mcpEndpointUrl({
        publicUrl,
        agentId: "decopilot_org_1",
        organization: { id: "org_1" },
        target: "management",
      }),
    ).toThrow(MissingOrganizationSlugError);
  });

  it("url-encodes the agent id so it can't break out of its path segment", () => {
    expect(
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir 1/2",
        organization,
        target: "agent-tools",
      }),
    ).toBe("https://studio.example.com/mcp/virtual-mcp/vir%201%2F2");
  });

  it("still resolves agent-tools without a slug — that path is not org-scoped", () => {
    expect(
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir_123",
        organization: { id: "org_1" },
        target: "agent-tools",
      }),
    ).toBe("https://studio.example.com/mcp/virtual-mcp/vir_123");
  });
});

describe("mcpEndpointUrl thread", () => {
  // The thread surface is scoped by PATH, not by a tool argument — the per-run
  // key is minted with full access, so a threadId input would let one run act on
  // another run's sandbox.
  it("a thread endpoint carries the thread id in the path", () => {
    expect(
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir_ignored",
        organization,
        target: "thread",
        threadId: "thrd 1/2",
      }),
    ).toBe("https://studio.example.com/api/acme/mcp/thread/thrd%201%2F2");
  });

  it("a thread endpoint without a thread id throws before a key is minted", () => {
    expect(() =>
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir_1",
        organization,
        target: "thread",
      }),
    ).toThrow(/threadId is required/);
  });

  it("a thread endpoint with no slug reports its own target, not 'management'", () => {
    expect(() =>
      mcpEndpointUrl({
        publicUrl,
        agentId: "vir_1",
        organization: { id: "org_1" },
        target: "thread",
        threadId: "thrd_1",
      }),
    ).toThrow(/"thread" MCP endpoint/);
  });
});

describe("orgMcpServers", () => {
  const headers = { Authorization: "Bearer k" };
  const servers = (
    connections: { id: string; title?: string | null; slug?: string | null }[],
  ) =>
    orgMcpServers({
      publicUrl,
      organizationSlug: "acme",
      headers,
      connections,
    });

  it("points each connection at the org-scoped proxy, with the run's key", () => {
    expect(servers([{ id: "conn_1", slug: "linear" }])).toEqual([
      {
        name: "linear",
        url: "https://studio.example.com/api/acme/mcp/conn_1",
        headers,
      },
    ]);
  });

  it("sanitizes a title into a name a client accepts", () => {
    expect(servers([{ id: "c", title: "Google Drive!" }])[0]?.name).toBe(
      "google-drive",
    );
  });

  it("prefers the slug over the title", () => {
    expect(
      servers([{ id: "c", slug: "gdrive", title: "Drive" }])[0]?.name,
    ).toBe("gdrive");
  });

  it("dedupes names so same-titled connections stay distinct servers", () => {
    expect(
      servers([
        { id: "c1", title: "Notion" },
        { id: "c2", title: "notion" },
        { id: "c3", title: "NOTION" },
      ]).map((server) => server.name),
    ).toEqual(["notion", "notion-2", "notion-3"]);
  });

  it("falls back to a usable name when there is nothing to derive one from", () => {
    expect(
      servers([{ id: "c1", title: "///" }, { id: "c2" }]).map((s) => s.name),
    ).toEqual(["mcp", "mcp-2"]);
  });

  it("url-encodes the connection id", () => {
    expect(servers([{ id: "a/b", title: "x" }])[0]?.url).toBe(
      "https://studio.example.com/api/acme/mcp/a%2Fb",
    );
  });
});

describe("runKeyPermissions", () => {
  const permissions = (grants: Record<string, string[]>) =>
    runKeyPermissions({ toolNames: ["TASK_BOARD_ITEM_UPDATE"], grants });

  it("names every mounted connection as its own resource", () => {
    // The regression this pins: a proxied call is authorized as
    // `{ <connectionId>: [<toolName>] }`, so a key that names only `self`
    // denies every org-MCP tool the run has.
    expect(permissions({ conn_1: ["*"], conn_2: ["READ"] })).toEqual({
      self: ["TASK_BOARD_ITEM_UPDATE"],
      conn_1: ["*"],
      conn_2: ["READ"],
    });
  });

  it("grants no wildcard resource — the key is not full access", () => {
    expect(permissions({ conn_1: ["*"] })["*"]).toBeUndefined();
  });

  it("is just the tool scope when the run mounts no connections", () => {
    expect(permissions({})).toEqual({ self: ["TASK_BOARD_ITEM_UPDATE"] });
  });
});

describe("mcpKeyMetadata", () => {
  const org = { id: "org_1", slug: "acme", name: "Acme" };

  it("binds a thread key to its thread, read back by the context factory", () => {
    const metadata = mcpKeyMetadata({
      organization: org,
      target: "thread",
      threadId: "thrd_1",
    });
    expect(metadata).toEqual({
      organization: org,
      threadGrant: expect.any(String),
    });
    expect(threadIdFromApiKey(metadata, org.id)).toBe("thrd_1");
    expect(threadIdFromApiKey(metadata, "org_2")).toBeUndefined();
  });

  it("binds no other key to a thread", () => {
    for (const target of ["agent-tools", "management"] as const) {
      const metadata = mcpKeyMetadata({
        organization: org,
        target,
        threadId: "thrd_1",
      });
      expect(metadata).toEqual({ organization: org });
      expect(threadIdFromApiKey(metadata, org.id)).toBeUndefined();
    }
  });

  it("keeps the run metadata beside the thread", () => {
    expect(
      mcpKeyMetadata({
        organization: org,
        target: "thread",
        threadId: "thrd_1",
        runMetadata: { tenant: "shop.example" },
      }),
    ).toEqual({
      organization: org,
      threadGrant: expect.any(String),
      runMetadata: { tenant: "shop.example" },
    });
  });

  it("signs a conversation scope in, bound to the org; none without one", () => {
    const metadata = mcpKeyMetadata({
      organization: org,
      target: "management",
      runScope: {
        conversations: [{ connectionId: "chc_1", conversationId: "a:b@g.us" }],
        canSend: true,
      },
    });
    expect(metadata.runScope).toEqual(expect.any(String));
    expect(runScopeFromApiKey(metadata, org.id)).toEqual({
      kind: "run",
      conversations: [{ connectionId: "chc_1", conversationId: "a:b@g.us" }],
      labelValueIds: [],
      canSend: true,
    });
    // Another org, or after the key's hour: nothing.
    expect(runScopeFromApiKey(metadata, "org_2")?.conversations).toEqual([]);
    expect(
      runScopeFromApiKey(metadata, org.id, Date.now() + 3_601_000)?.canSend,
    ).toBe(false);
    expect(
      mcpKeyMetadata({ organization: org, target: "management" }),
    ).not.toHaveProperty("runScope");
  });
});

describe("mintMcpEndpoint", () => {
  it("has no default allowlist: the key gets exactly what the caller passes", async () => {
    const minted: unknown[] = [];
    const ctx = {
      boundAuth: {
        apiKey: {
          create: async (data: { permissions: unknown }) => {
            minted.push(data.permissions);
            return { key: "sk_example" };
          },
        },
      },
    } as unknown as StudioContext;
    await mintMcpEndpoint(
      ctx,
      "vmcp_1",
      organization,
      "tool-scripting",
      "agent-tools",
      undefined,
      { conn_a: ["READ"] },
    );
    expect(minted).toEqual([{ conn_a: ["READ"] }]);

    const withoutAllowlist = () =>
      // @ts-expect-error the allowlist is required; there is no wildcard default
      mintMcpEndpoint(ctx, "vmcp_1", organization, "k", "agent-tools");
    expect(typeof withoutAllowlist).toBe("function");
  });

  /** A context that acts as an API key, and the keys minted through it. */
  function keyContext(parent?: {
    permissions: Record<string, string[]>;
    metadata?: Record<string, unknown>;
    expiresAt?: Date;
  }) {
    const minted: {
      permissions: Record<string, string[]>;
      expiresIn: number;
      metadata: Record<string, unknown>;
    }[] = [];
    const ctx = {
      auth: parent
        ? {
            permissions: parent.permissions,
            apiKey: {
              id: "key_1",
              name: "narrow",
              userId: "user_1",
              metadata: parent.metadata,
              expiresAt: parent.expiresAt,
            },
          }
        : {},
      boundAuth: {
        isApiKeyPrincipal: parent !== undefined,
        apiKey: {
          create: async (data: (typeof minted)[number]) => {
            minted.push(data);
            return { key: "sk_example" };
          },
        },
      },
    } as unknown as StudioContext;
    return { ctx, minted };
  }

  // What `mcpForRun` asks for when the dispatcher is an admin.
  const adminRunKey = runKeyPermissions({
    toolNames: ["TASK_BOARD_LIST", "TASK_BOARD_UPDATE", "TASK_ADD_REPO"],
    grants: { conn_a: ["*"], conn_b: ["*"] },
  });
  const mintRunKey = (ctx: StudioContext) =>
    mintMcpEndpoint(
      ctx,
      "vmcp_1",
      organization,
      "claude-code-run",
      "thread",
      "thrd_1",
      adminRunKey,
    );

  it("mints a session-started run's key as asked, for an hour, with no inherited scope", async () => {
    const { ctx, minted } = keyContext();
    const endpoint = await mintRunKey(ctx);
    expect(endpoint?.headers.Authorization).toBe("Bearer sk_example");
    expect(minted).toHaveLength(1);
    expect(minted[0]?.permissions).toEqual(adminRunKey);
    expect(minted[0]?.expiresIn).toBe(3600);
    expect(minted[0]?.metadata).not.toHaveProperty("runScope");
    expect(minted[0]?.metadata).not.toHaveProperty("channelsScope");
  });

  it("cuts a key-started run's key to the calling key, with its scope and lifetime", async () => {
    const parentExpiresAt = Date.now() + 20 * 60_000;
    const runScope = mintRunScopeGrant(
      {
        conversations: [{ connectionId: "conn_a", conversationId: "conv_1" }],
        canSend: false,
      },
      organization.id,
      parentExpiresAt,
    );
    const channelsScope = { labelValueIds: ["chlv_example"] };
    const { ctx, minted } = keyContext({
      permissions: { self: ["TASK_BOARD_LIST"], conn_a: ["READ"] },
      metadata: { runScope, channelsScope },
      expiresAt: new Date(parentExpiresAt),
    });
    const endpoint = await mintRunKey(ctx);
    const [key] = minted;
    expect(key?.permissions).toEqual({
      self: ["TASK_BOARD_LIST"],
      conn_a: ["READ"],
    });
    expect(key?.metadata).toMatchObject({ runScope, channelsScope });
    expect(key?.expiresIn).toBeLessThanOrEqual(20 * 60);
    expect(endpoint?.expiresAt).toBeLessThanOrEqual(parentExpiresAt);
    // The parent's signed scope is kept as it is, and reads back for the
    // child's whole life, which ends no later than the parent's.
    const childEnd = Date.now() + (key?.expiresIn ?? 0) * 1000 - 1;
    expect(
      runScopeFromApiKey(key?.metadata, organization.id, childEnd),
    ).toMatchObject({
      conversations: [{ connectionId: "conn_a", conversationId: "conv_1" }],
    });
    // Its own thread grant still binds it to the run's thread.
    expect(threadIdFromApiKey(key?.metadata, organization.id)).toBe("thrd_1");
  });

  it("mints nothing when the calling key allows none of the run's surface", async () => {
    const { ctx, minted } = keyContext({ permissions: { conn_z: ["*"] } });
    expect(await mintRunKey(ctx)).toBeNull();
    expect(minted).toEqual([]);
  });
});

describe("uncredentialedRunEndpoint", () => {
  it("names the run's thread endpoint and carries no credential", () => {
    const endpoint = uncredentialedRunEndpoint({
      publicUrl,
      organization,
      threadId: "thrd_1",
    });
    expect(endpoint.url).toBe(`${publicUrl}/api/acme/mcp/thread/thrd_1`);
    expect(endpoint.headers).toEqual({ "x-org-id": "org_1" });
    expect(endpoint.expiresAt).toBeGreaterThan(Date.now());
  });
});
