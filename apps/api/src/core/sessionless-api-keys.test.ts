import { describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { apiKey } from "@better-auth/api-key";
import { organization } from "better-auth/plugins";
import { apiKeyForSessionCall } from "../auth/api-key-permissions";
import { API_KEY_DELETE } from "../tools/apiKeys/delete";
import { API_KEY_LIST } from "../tools/apiKeys/list";
import { createBoundAuthClient } from "./context-factory";
import {
  apiKeyCreators,
  deleteApiKeyForOrganization,
  getApiKeyForOrganization,
  listApiKeysForOrganization,
  listApiKeysForUser,
  pageApiKeys,
} from "./sessionless-api-keys";
import type {
  ApiKeyPage,
  BetterAuthInstance,
  StudioContext,
} from "./studio-context";
import { API_KEY_SCHEMA_OPTIONS } from "../auth/schema-options";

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
        ...API_KEY_SCHEMA_OPTIONS,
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
      where: [{ field: "referenceId", value: userId }],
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
      const { keys, nextCursor } = await bind(
        auth as unknown as BetterAuthInstance,
        me.id,
      ).apiKey.list();
      expect(nextCursor).toBeNull();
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
  // Seeding 165 keys one at a time takes about as long as bun's 5s default on CI.
  const SEEDED_MS = 30_000;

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

  /** Every page of `list`, following the cursors. */
  async function allPages(
    list: (cursor: string | null) => Promise<ApiKeyPage>,
  ) {
    const pages: ApiKeyPage[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(cursor);
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    return pages;
  }

  it.each(["mcpOAuth", "session", "apiKey"] as const)(
    "pages every key of the organization for a %s caller",
    async (authMethod) => {
      const { studioAuth, me, inOrg } = await seed();
      const client = createBoundAuthClient({
        auth: studioAuth,
        authMethod,
        headers: new Headers(),
        userId: me.id,
        role: "owner",
      });
      const pages = await allPages((cursor) =>
        client.apiKey.list({ organizationId: "org_b", cursor }),
      );
      // 50, 50 and 50: the last page full, and no empty page after it.
      expect(pages.map((page) => page.keys.length)).toEqual([50, 50, 50]);
      const ids = pages.flatMap((page) => page.keys.map((key) => key.id));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.sort()).toEqual([...inOrg].sort());
      // Unfiltered: these, the other organization's 15 and the setup's one.
      const unfiltered = await allPages((cursor) =>
        client.apiKey.list({ limit: 200, cursor }),
      );
      expect(unfiltered.map((page) => page.keys.length)).toEqual([
        ORG_KEYS + 15 + 1,
      ]);
    },
    SEEDED_MS,
  );

  it(
    "fills a page past the rows the exact match drops",
    async () => {
      const { studioAuth, me, inOrg } = await seed();
      // One key of every three passes; each page still holds 7 until the end.
      const passes = new Set(inOrg.filter((_, i) => i % 3 === 0));
      const pages = await allPages((cursor) =>
        listApiKeysForUser(studioAuth, me.id, {
          organizationId: "org_b",
          match: (key) => passes.has(key.id),
          limit: 7,
          cursor,
        }),
      );
      const sizes = pages.map((page) => page.keys.length);
      expect(sizes.slice(0, -1).every((size) => size === 7)).toBe(true);
      expect(sizes.at(-1)).toBeGreaterThan(0);
      const ids = pages.flatMap((page) => page.keys.map((key) => key.id));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.sort()).toEqual([...passes].sort());
    },
    SEEDED_MS,
  );

  it(
    "clamps the page size to 1..200",
    async () => {
      const { studioAuth, me } = await seed();
      const list = (limit: number) =>
        listApiKeysForUser(studioAuth, me.id, { limit });
      expect((await list(0)).keys).toHaveLength(1);
      expect((await list(1000)).keys).toHaveLength(ORG_KEYS + 15 + 1);
      expect((await listApiKeysForUser(studioAuth, me.id)).keys).toHaveLength(
        50,
      );
    },
    SEEDED_MS,
  );

  it(
    "pages a list read in full the same way",
    async () => {
      const { studioAuth, me, inOrg } = await seed();
      const { keys: all } = await listApiKeysForUser(studioAuth, me.id, {
        limit: 200,
      });
      const pages = await allPages(async (cursor) =>
        pageApiKeys([...all].reverse(), { organizationId: "org_b", cursor }),
      );
      expect(pages.map((page) => page.keys.length)).toEqual([50, 50, 50]);
      expect(
        pages.flatMap((page) => page.keys.map((key) => key.id)).sort(),
      ).toEqual([...inOrg].sort());
    },
    SEEDED_MS,
  );

  it(
    "API_KEY_LIST pages all of them and API_KEY_DELETE revokes the 150th",
    async () => {
      const { studioAuth, me, inOrg } = await seed();
      const client = bindAs("mcpOAuth")(studioAuth, me.id);
      const ctx = toolCtx(client, me.id);

      const first = await API_KEY_LIST.handler({}, ctx);
      expect(first.items).toHaveLength(50);
      expect(first.next_cursor).not.toBeNull();

      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof API_KEY_LIST.handler>> =
          await API_KEY_LIST.handler({ cursor }, ctx);
        ids.push(...page.items.map((item) => item.id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.sort()).toEqual([...inOrg].sort());

      const big = await API_KEY_LIST.handler({ limit: 200 }, ctx);
      expect(big.items).toHaveLength(ORG_KEYS);
      expect(big.next_cursor).toBeNull();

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
    },
    SEEDED_MS,
  );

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

describe("an organization's API keys, whoever created them", () => {
  it("lists every member's keys of the organization, paged, without the key hash", async () => {
    const { auth, mine, theirs } = await setup();
    const studioAuth = auth as unknown as BetterAuthInstance;
    const [low, high] = [mine.id, theirs.id].sort() as [string, string];
    const first = await listApiKeysForOrganization(studioAuth, "org_a", {
      limit: 1,
    });
    expect(first.keys.map((key) => key.id)).toEqual([low]);
    expect(first.keys[0]).not.toHaveProperty("key");
    const second = await listApiKeysForOrganization(studioAuth, "org_a", {
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second).toEqual({
      keys: [expect.objectContaining({ id: high })],
      nextCursor: null,
    });
    expect(
      (await listApiKeysForOrganization(studioAuth, "org_b")).keys,
    ).toEqual([]);
    expect(
      (
        await listApiKeysForOrganization(studioAuth, "org_a", {
          match: (key) => key.id === theirs.id,
        })
      ).keys.map((key) => key.id),
    ).toEqual([theirs.id]);
  });

  it("gets and deletes a member's key only for its own organization", async () => {
    const { auth, other, theirs } = await setup();
    const studioAuth = auth as unknown as BetterAuthInstance;
    expect(
      (await getApiKeyForOrganization(studioAuth, "org_a", theirs.id))?.id,
    ).toBe(theirs.id);
    expect(
      await getApiKeyForOrganization(studioAuth, "org_b", theirs.id),
    ).toBeNull();
    expect(
      await getApiKeyForOrganization(studioAuth, "org_a", "missing"),
    ).toBeNull();

    await expect(
      deleteApiKeyForOrganization(studioAuth, "org_b", theirs.id),
    ).rejects.toThrow("API Key not found");
    expect(await remaining(studioAuth, other.id)).toEqual([theirs.id]);
    await deleteApiKeyForOrganization(studioAuth, "org_a", theirs.id);
    expect(await remaining(studioAuth, other.id)).toEqual([]);
  });

  it("names the creators in one lookup, skipping users that are gone", async () => {
    const { auth, me, other } = await setup();
    const creators = await apiKeyCreators(
      auth as unknown as BetterAuthInstance,
      [me.id, other.id, me.id, "user_gone"],
    );
    expect([...creators.values()]).toHaveLength(2);
    expect(creators.get(other.id)).toEqual({
      id: other.id,
      name: "other@example.com",
      email: "other@example.com",
    });
    expect(creators.has("user_gone")).toBe(false);
  });
});
