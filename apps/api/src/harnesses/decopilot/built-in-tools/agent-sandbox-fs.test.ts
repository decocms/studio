import { describe, expect, it } from "bun:test";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import { checkApiKeyPermission } from "@/auth/api-key-permissions";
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

/** The permissions each minted key got; the daemon call always succeeds. */
async function mintedFor(args: {
  role: string;
  rolePermission?: Permission;
  callerKey?: Permission;
}): Promise<Record<string, string[]>[]> {
  const minted: Record<string, string[]>[] = [];
  const ctx = {
    organization: { id: ORG_ID, slug: "org-example" },
    auth: {
      user: { id: "user_1" },
      permissions: args.callerKey,
      permissionsOrganizationId: args.callerKey ? ORG_ID : undefined,
    },
    db: fakeDb({
      member: { role: args.role },
      organizationRole: args.rolePermission
        ? { permission: JSON.stringify(args.rolePermission) }
        : undefined,
    }),
    storage: {
      virtualMcps: {
        findById: async (id: string) => (id === AGENT_ID ? agent : null),
      },
      connections: { list: async () => ({ items: [] }) },
    },
    access: {
      canGrant: async (requested: Permission) =>
        checkApiKeyPermission(args.callerKey ?? {}, requested),
    },
    boundAuth: {
      isApiKeyPrincipal: args.callerKey !== undefined,
      apiKey: {
        create: async (data: { permissions: Record<string, string[]> }) => {
          minted.push(data.permissions);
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
    const [permissions] = await mintedFor({ role: "admin" });
    expect(permissions).toEqual({
      conn_a: ["*"],
      conn_b: ["READ", "WRITE"],
      [devConnection]: ["*"],
    });
    expect(permissions).not.toHaveProperty("*");
  });

  it("cuts the surface down to a calling key instead of skipping", async () => {
    expect(
      await mintedFor({
        role: "support",
        rolePermission: { conn_a: ["LIST"] },
        callerKey: { conn_a: ["LIST", "OTHER"] },
      }),
    ).toEqual([{ conn_a: ["LIST"] }]);
    // An admin's surface is wider than this key: the key gets the overlap.
    const [permissions] = await mintedFor({
      role: "admin",
      callerKey: { conn_a: ["*", "!DROP"], conn_b: ["READ", "DELETE"] },
    });
    expect(permissions).toEqual({ conn_a: ["*", "!DROP"], conn_b: ["READ"] });
  });

  it("mints nothing when a calling key shares no tool with the surface", async () => {
    expect(
      await mintedFor({
        role: "support",
        rolePermission: { conn_a: ["LIST"] },
        callerKey: { conn_b: ["READ"] },
      }),
    ).toEqual([]);
  });
});
