import { describe, expect, it } from "bun:test";
import { organization } from "@decocms/better-auth/plugins";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { apiKey } from "better-auth/plugins";
import { apiKeyForSessionCall } from "../auth/api-key-permissions";
import { createBoundAuthClient } from "./context-factory";
import type { BetterAuthInstance } from "./studio-context";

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
