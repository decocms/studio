import { describe, expect, it } from "bun:test";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import type { StudioContext } from "@/core/studio-context";
import type { Permission } from "@/storage/types";
import { syncToolsCatalog } from "./agent-sandbox-fs";

const ORG_ID = "org_example";
const AGENT_ID = "vmcp_example";

const agent = {
  id: AGENT_ID,
  organization_id: ORG_ID,
  status: "active",
  metadata: {},
  connections: [
    {
      connection_id: "conn_a",
      selected_tools: null,
      selected_resources: null,
      selected_prompts: null,
    },
    {
      connection_id: "conn_b",
      selected_tools: ["READ", "WRITE"],
      selected_resources: null,
      selected_prompts: null,
    },
  ],
};

/** Rows the two reads `memberAuthority` makes return, by table. */
function fakeDb(rows: Record<string, unknown>) {
  return {
    selectFrom: (table: string) => {
      const query = {
        select: () => query,
        where: () => query,
        executeTakeFirst: async () => rows[table],
      };
      return query;
    },
  };
}

interface MintedKey {
  permissions: Record<string, string[]>;
  expiresIn: number;
  metadata: Record<string, unknown>;
}

/** Each key minted; the daemon call always succeeds. */
async function keysMintedFor(args: {
  role: string;
  rolePermission?: Permission;
  callerKey?: Permission;
  callerKeyMetadata?: Record<string, unknown>;
  callerKeyExpiresAt?: Date;
}): Promise<MintedKey[]> {
  const minted: MintedKey[] = [];
  const ctx = {
    organization: { id: ORG_ID, slug: "org-example" },
    auth: {
      user: { id: "user_1" },
      ...(args.callerKey
        ? {
            permissions: args.callerKey,
            apiKey: {
              id: "key_1",
              name: "narrow",
              userId: "user_1",
              metadata: args.callerKeyMetadata,
              expiresAt: args.callerKeyExpiresAt,
            },
          }
        : {}),
    },
    db: fakeDb({
      member: { role: args.role },
      organizationRole: args.rolePermission
        ? { permission: JSON.stringify(args.rolePermission) }
        : undefined,
    }),
    storage: {
      virtualMcps: { findById: async () => agent },
      connections: { list: async () => ({ items: [] }) },
    },
    boundAuth: {
      isApiKeyPrincipal: args.callerKey !== undefined,
      apiKey: {
        create: async (data: MintedKey) => {
          minted.push(data);
          return { key: "sk_example" };
        },
      },
    },
  } as unknown as StudioContext;
  const runner = {
    proxyDaemonRequest: async () => new Response("{}"),
  } as unknown as SandboxProvider;
  await syncToolsCatalog(ctx, runner, "handle_1", { virtualMcpId: AGENT_ID });
  return minted;
}

/** The permissions each minted key got. */
async function mintedFor(
  args: Parameters<typeof keysMintedFor>[0],
): Promise<Record<string, string[]>[]> {
  return (await keysMintedFor(args)).map((key) => key.permissions);
}

const devConnection = `dev_${AGENT_ID}`;

describe("syncToolsCatalog's tool-scripting key", () => {
  it("carries only the exposed tools a member's role allows", async () => {
    expect(
      await mintedFor({
        role: "support",
        rolePermission: { conn_a: ["LIST"], conn_b: ["READ", "DELETE"] },
      }),
    ).toEqual([{ conn_a: ["LIST"], conn_b: ["READ"] }]);
  });

  it("carries every exposed tool for an admin, never a wildcard resource", async () => {
    const [key] = await keysMintedFor({ role: "admin" });
    expect(key?.permissions).toEqual({
      conn_a: ["*"],
      conn_b: ["READ", "WRITE"],
      [devConnection]: ["*"],
    });
    expect(key?.permissions).not.toHaveProperty("*");
    // A session-started run: today's 1h key, with no inherited narrowing.
    expect(key?.expiresIn).toBe(3600);
    expect(key?.metadata).not.toHaveProperty("runScope");
    expect(key?.metadata).not.toHaveProperty("channelsScope");
  });

  it("is cut to a narrow calling key, not its admin owner's role", async () => {
    const runScope = "signed.run.scope";
    const channelsScope = { labelValueIds: ["chlv_example"] };
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    const [key, ...rest] = await keysMintedFor({
      role: "admin",
      callerKey: { conn_b: ["READ"], conn_c: ["*"] },
      callerKeyMetadata: { runScope, channelsScope },
      callerKeyExpiresAt: expiresAt,
    });
    expect(rest).toEqual([]);
    expect(key?.permissions).toEqual({ conn_b: ["READ"] });
    expect(key?.metadata).toMatchObject({ runScope, channelsScope });
    expect(key?.expiresIn).toBeLessThanOrEqual(30 * 60);
    expect(key?.expiresIn).toBeGreaterThan(29 * 60);
  });

  it("mints within a calling key, and nothing past it", async () => {
    expect(
      await mintedFor({
        role: "support",
        rolePermission: { conn_a: ["LIST"] },
        callerKey: { conn_a: ["LIST", "OTHER"] },
      }),
    ).toEqual([{ conn_a: ["LIST"] }]);
    expect(
      await mintedFor({
        role: "support",
        rolePermission: { conn_a: ["LIST"] },
        callerKey: { conn_b: ["READ"] },
      }),
    ).toEqual([]);
  });
});
