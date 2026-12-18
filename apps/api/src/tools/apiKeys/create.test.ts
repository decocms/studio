import { describe, expect, it } from "bun:test";
// Load the tool registry first: create reaches it through its imports, and
// importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import { checkApiKeyPermission } from "@/auth/api-key-permissions";
import { AccessControl } from "@/core/access-control";
import { mintRunScopeGrant, runScopeFromApiKey } from "@/core/run-scope";
import type { BoundAuthClient, StudioContext } from "@/core/studio-context";
import type { Permission } from "@/storage/types";
import { API_KEY_CREATE } from "./create";

const DAY = 86_400;

function contextRecordingCreate() {
  const calls: { expiresIn?: number }[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: "org_1", slug: "org-1" },
    access: { check: async () => {}, canGrant: async () => true },
    boundAuth: {
      apiKey: {
        create: async (data: { name: string; expiresIn?: number }) => {
          calls.push({ expiresIn: data.expiresIn });
          return {
            id: "key_1",
            name: data.name,
            key: "secret",
            permissions: {},
            expiresAt: data.expiresIn
              ? new Date(Date.now() + data.expiresIn * 1000)
              : null,
            createdAt: new Date(),
          };
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, calls };
}

const create = (ctx: StudioContext, expiresIn?: number | null) =>
  API_KEY_CREATE.handler(
    {
      name: "k",
      permissions: { self: ["ORGANIZATION_GET"] },
      ...(expiresIn !== undefined ? { expiresIn } : {}),
    },
    ctx,
  );

describe("API_KEY_CREATE expiry", () => {
  it("expires in 90 days when expiresIn is omitted", async () => {
    const { ctx, calls } = contextRecordingCreate();
    const result = await create(ctx);
    expect(calls).toEqual([{ expiresIn: 90 * DAY }]);
    expect(result.expiresAt).not.toBeNull();
  });

  it("never expires when expiresIn is null", async () => {
    const { ctx, calls } = contextRecordingCreate();
    const result = await create(ctx, null);
    expect(calls).toEqual([{ expiresIn: undefined }]);
    expect(result.expiresAt).toBeNull();
  });

  it("passes an explicit expiresIn through", async () => {
    const { ctx, calls } = contextRecordingCreate();
    await create(ctx, 7 * DAY);
    expect(calls).toEqual([{ expiresIn: 7 * DAY }]);
  });
});

/**
 * An API-key principal as `createBoundAuthClient` builds one: its own
 * allowlist is the whole decision, through the real `AccessControl`.
 */
function keyPrincipalContext(parent: {
  permissions: Permission;
  metadata?: Record<string, unknown>;
}) {
  const calls: { metadata?: Record<string, unknown> }[] = [];
  const boundAuth = {
    isApiKeyPrincipal: true,
    hasPermission: async (requested: Permission) =>
      checkApiKeyPermission(parent.permissions, requested),
    apiKey: {
      create: async (data: {
        name: string;
        metadata?: Record<string, unknown>;
      }) => {
        calls.push({ metadata: data.metadata });
        return {
          id: "key_child",
          name: data.name,
          key: "secret",
          permissions: {},
          expiresAt: null,
          createdAt: new Date(),
        };
      },
    },
  };
  const ctx = {
    auth: {
      apiKey: {
        id: "key_parent",
        name: "parent",
        userId: "user_1",
        metadata: parent.metadata,
      },
    },
    organization: { id: "org_example", slug: "org-example" },
    access: new AccessControl(
      "user_1",
      "API_KEY_CREATE",
      boundAuth as unknown as BoundAuthClient,
    ),
    boundAuth,
  } as unknown as StudioContext;
  return { ctx, calls };
}

describe("API_KEY_CREATE by an API-key principal", () => {
  const parentPermissions = { self: ["API_KEY_CREATE", "ORGANIZATION_GET"] };

  it("refuses a child wider than the parent key", async () => {
    for (const permissions of [
      { self: ["API_KEY_CREATE", "API_KEY_DELETE"] } as Permission,
      { self: ["*"] },
      { "*": ["*"] },
    ]) {
      const { ctx, calls } = keyPrincipalContext({
        permissions: parentPermissions,
      });
      await expect(
        API_KEY_CREATE.handler({ name: "child", permissions }, ctx),
      ).rejects.toThrow("Insufficient privileges");
      expect(calls).toEqual([]);
    }
  });

  it("refuses a wildcard child of a parent with a denial", async () => {
    const { ctx } = keyPrincipalContext({
      permissions: { self: ["*", "!API_KEY_DELETE"] },
    });
    await expect(
      API_KEY_CREATE.handler(
        { name: "child", permissions: { self: ["*"] } },
        ctx,
      ),
    ).rejects.toThrow("Insufficient privileges");
  });

  it("creates a child within the parent key", async () => {
    const { ctx, calls } = keyPrincipalContext({
      permissions: parentPermissions,
    });
    await API_KEY_CREATE.handler(
      { name: "child", permissions: { self: ["ORGANIZATION_GET"] } },
      ctx,
    );
    expect(calls).toHaveLength(1);
  });

  it("gives the child the parent's channelsScope over the input's", async () => {
    const channelsScope = {
      labelValueIds: ["chlv_example"],
      visibility: "external",
    };
    for (const metadata of [
      undefined,
      { channelsScope: { labelValueIds: ["chlv_other"] }, note: "kept" },
    ]) {
      const { ctx, calls } = keyPrincipalContext({
        permissions: parentPermissions,
        metadata: { channelsScope },
      });
      await API_KEY_CREATE.handler(
        {
          name: "child",
          permissions: { self: ["ORGANIZATION_GET"] },
          ...(metadata ? { metadata } : {}),
        },
        ctx,
      );
      expect(calls[0]?.metadata?.channelsScope).toEqual(channelsScope);
      if (metadata) expect(calls[0]?.metadata?.note).toBe("kept");
    }
  });

  it("gives the child the parent's signed runScope over the input's", async () => {
    const runScope = mintRunScopeGrant(
      {
        conversations: [
          { connectionId: "chc_example", conversationId: "group@g.us" },
        ],
        canSend: true,
      },
      "org_example",
      Date.now() + 60_000,
    );
    const { ctx, calls } = keyPrincipalContext({
      permissions: parentPermissions,
      metadata: { runScope },
    });
    await API_KEY_CREATE.handler(
      {
        name: "child",
        permissions: { self: ["ORGANIZATION_GET"] },
        metadata: {
          runScope: mintRunScopeGrant(
            { labelValueIds: ["chlv_other"], canSend: true },
            "org_example",
            Date.now() + 60_000,
          ),
        },
      },
      ctx,
    );
    expect(calls[0]?.metadata?.runScope).toBe(runScope);
    expect(
      runScopeFromApiKey(calls[0]?.metadata, "org_example")?.conversations,
    ).toEqual([{ connectionId: "chc_example", conversationId: "group@g.us" }]);
  });

  it("leaves the input's metadata alone for a parent with no narrowing", async () => {
    const { ctx, calls } = keyPrincipalContext({
      permissions: parentPermissions,
    });
    const channelsScope = { labelValueIds: ["chlv_example"] };
    await API_KEY_CREATE.handler(
      {
        name: "child",
        permissions: { self: ["ORGANIZATION_GET"] },
        metadata: { channelsScope },
      },
      ctx,
    );
    expect(calls[0]?.metadata?.channelsScope).toEqual(channelsScope);
  });
});
