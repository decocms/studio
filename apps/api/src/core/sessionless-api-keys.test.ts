import { describe, expect, it } from "bun:test";
import { organization } from "@decocms/better-auth/plugins";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { apiKey } from "better-auth/plugins";
import { apiKeyForSessionCall } from "../auth/api-key-permissions";
import { API_KEY_DELETE } from "../tools/apiKeys/delete";
import { API_KEY_LIST } from "../tools/apiKeys/list";
import { createBoundAuthClient } from "./context-factory";
import { listApiKeysForUser } from "./sessionless-api-keys";
import type { BetterAuthInstance, StudioContext } from "./studio-context";

/**
 * API key list and delete for callers Better Auth holds no session for, against
 * a real Better Auth: the Studio CLI's MCP OAuth token can; a Studio JWT can't.
 */

async function setup() {
  const table = (): Record<string, unknown>[] => [];
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-test-secret-test-secret",
    database: memoryAdapter({
      user: table(),
      session: table(),
      account: table(),
      verification: table(),
      apikey: table(),
      organization: table(),
      member: table(),
      invitation: table(),
    }),
    emailAndPassword: { enabled: true },
    // Lowercase hex ids: the memory adapter sorts strings with localeCompare
    // but compares them with `>`, which agree only on such ids. Postgres
    // sorts and compares with the same collation, so any id works there.
    advanced: {
      database: {
        generateId: () => crypto.randomUUID().replaceAll("-", ""),
      },
    },
    plugins: [
      organization(),
      apiKey({
        enableMetadata: true,
        enableSessionForAPIKeys: true,
        customAPIKeyGetter: apiKeyForSessionCall,
      }),
    ],
  });
  const signUp = async (email: string) =>
    (
      await auth.api.signUpEmail({
        body: { email, password: "password-123", name: email },
      })
    ).user;
  const me = await signUp("owner@example.com");
  const other = await signUp("other@example.com");
  const mint = (userId: string, name: string) =>
    auth.api.createApiKey({
      body: {
        userId,
        name,
        permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
        metadata: {
          organization: { id: "org_a" },
          channelsScope: { labelValueIds: ["chlv_1"], visibility: "external" },
        },
      },
    });
  const mine = await mint(me.id, "mine");
  const theirs = await mint(other.id, "theirs");
  return { auth, me, other, mine, theirs };
}

const remaining = async (auth: BetterAuthInstance, userId: string) =>
  (
    await (
      await auth.$context
    ).adapter.findMany<{ id: string }>({
      model: "apikey",
      where: [{ field: "userId", value: userId }],
    })
  ).map((row) => row.id);

const bindAs =
  (authMethod: "mcpOAuth" | "studioJwt") =>
  (auth: BetterAuthInstance, userId: string) =>
    createBoundAuthClient({
      auth,
      authMethod,
      headers: new Headers({ Authorization: "Bearer not-a-session" }),
      userId,
      role: "owner",
    });

describe("API keys for a Studio JWT caller (a downstream MCP server)", () => {
  const bind = bindAs("studioJwt");

  it("can't list or delete the user's keys", async () => {
    const { auth, me, mine } = await setup();
    const studioAuth = auth as unknown as BetterAuthInstance;
    const client = bind(studioAuth, me.id);
    await expect(client.apiKey.list()).rejects.toThrow();
    await expect(client.apiKey.delete(mine.id)).rejects.toThrow();
    expect(await remaining(studioAuth, me.id)).toEqual([mine.id]);
  });
});

describe.each(["mcpOAuth"] as const)(
  "API keys for a %s caller",
  (authMethod) => {
    const bind = bindAs(authMethod);

    it("lists the caller's own keys, parsed, without the key hash", async () => {
      const { auth, me, mine } = await setup();
      const keys = await bind(
        auth as unknown as BetterAuthInstance,
        me.id,
      ).apiKey.list();
      expect(keys.map((key) => key.id)).toEqual([mine.id]);
      expect(keys[0]?.metadata).toEqual({
        organization: { id: "org_a" },
        channelsScope: { labelValueIds: ["chlv_1"], visibility: "external" },
      });
      expect(keys[0]?.permissions).toEqual({
        self: ["CHANNELS_MESSAGE_LIST"],
      });
      expect(keys[0]).not.toHaveProperty("key");
    });

    it("deletes the caller's own key and no one else's", async () => {
      const { auth, me, other, mine, theirs } = await setup();
      const studioAuth = auth as unknown as BetterAuthInstance;
      const client = bind(studioAuth, me.id);
      await expect(client.apiKey.delete(theirs.id)).rejects.toThrow(
        "not found",
      );
      expect(await remaining(studioAuth, other.id)).toEqual([theirs.id]);
      await client.apiKey.delete(mine.id);
      expect(await remaining(studioAuth, me.id)).toEqual([]);
    });
  },
);

/**
 * Better Auth's adapter returns at most `defaultFindManyLimit` rows (100 here,
 * as in Better Auth's default) when no limit is given. A user with more keys
 * than that must still see, update and revoke every one of them.
 */
describe("a user with more API keys than one adapter page", () => {
  const ORG_KEYS = 150;

  async function seed() {
    const { auth, me } = await setup();
    const studioAuth = auth as unknown as BetterAuthInstance;
    const inOrg: string[] = [];
    for (let i = 0; i < ORG_KEYS; i++) {
      const key = await auth.api.createApiKey({
        body: {
          userId: me.id,
          name: `key ${i + 1}`,
          permissions: { self: ["API_KEY_LIST"] },
          metadata: { organization: { id: "org_b" } },
        },
      });
      inOrg.push(key.id);
      // Keys of another organization, mixed in.
      if (i % 10 === 0) {
        await auth.api.createApiKey({
          body: {
            userId: me.id,
            name: `elsewhere ${i}`,
            permissions: { self: ["API_KEY_LIST"] },
            metadata: { organization: { id: "org_c" } },
          },
        });
      }
    }
    return { auth, studioAuth, me, inOrg };
  }

  const toolCtx = (
    client: ReturnType<ReturnType<typeof bindAs>>,
    userId: string,
  ) =>
    ({
      auth: { user: { id: userId, role: "owner" } },
      organization: { id: "org_b", slug: "org-b", name: "org b" },
      access: { check: async () => {} },
      boundAuth: client,
    }) as unknown as StudioContext;

  it.each(["mcpOAuth", "session", "apiKey"] as const)(
    "lists every key of the organization for a %s caller",
    async (authMethod) => {
      const { studioAuth, me, inOrg } = await seed();
      const client = createBoundAuthClient({
        auth: studioAuth,
        authMethod,
        headers: new Headers(),
        userId: me.id,
        role: "owner",
      });
      const keys = await client.apiKey.list({ organizationId: "org_b" });
      expect(keys.map((key) => key.id).sort()).toEqual([...inOrg].sort());
      // Unfiltered: these, the other organization's 15 and the setup's one.
      expect((await client.apiKey.list()).length).toBe(ORG_KEYS + 15 + 1);
    },
  );

  it("reads every page when there are more keys than one page", async () => {
    const { studioAuth, me, inOrg } = await seed();
    const keys = await listApiKeysForUser(studioAuth, me.id, {
      organizationId: "org_b",
      pageSize: 7,
    });
    expect(keys.map((key) => key.id).sort()).toEqual([...inOrg].sort());
    expect(
      await listApiKeysForUser(studioAuth, me.id, { pageSize: 7 }),
    ).toHaveLength(ORG_KEYS + 15 + 1);
  });

  it("API_KEY_LIST returns all of them and API_KEY_DELETE revokes the 150th", async () => {
    const { studioAuth, me, inOrg } = await seed();
    const client = bindAs("mcpOAuth")(studioAuth, me.id);
    const ctx = toolCtx(client, me.id);

    const { items } = await API_KEY_LIST.handler({}, ctx);
    expect(items).toHaveLength(ORG_KEYS);

    const last = inOrg[ORG_KEYS - 1] as string;
    expect(await client.apiKey.get(last)).toMatchObject({
      id: last,
      metadata: { organization: { id: "org_b" } },
    });
    expect(await API_KEY_DELETE.handler({ keyId: last }, ctx)).toEqual({
      success: true,
      keyId: last,
    });
    expect(await client.apiKey.get(last)).toBeNull();
    expect(await remaining(studioAuth, me.id)).not.toContain(last);
  });

  it("get finds only the caller's own key", async () => {
    const { auth, me, other, mine, theirs } = await setup();
    const client = bindAs("mcpOAuth")(
      auth as unknown as BetterAuthInstance,
      me.id,
    );
    expect((await client.apiKey.get(mine.id))?.id).toBe(mine.id);
    expect(await client.apiKey.get(theirs.id)).toBeNull();
    expect(await client.apiKey.get("missing")).toBeNull();
    expect(other.id).not.toBe(me.id);
  });
});
