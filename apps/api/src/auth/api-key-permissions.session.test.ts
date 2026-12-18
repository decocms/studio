import { describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { apiKey } from "@better-auth/api-key";
import { organization } from "better-auth/plugins";
import { createBoundAuthClient } from "../core/context-factory";
import type { BetterAuthInstance } from "../core/studio-context";
import { apiKeyForSessionCall } from "./api-key-permissions";
import { API_KEY_SCHEMA_OPTIONS } from "./schema-options";

const STUDIO = "http://localhost:3000";

async function setup() {
  const table = (): Record<string, unknown>[] => [];
  const auth = betterAuth({
    baseURL: STUDIO,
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
        ...API_KEY_SCHEMA_OPTIONS,
        enableMetadata: true,
        enableSessionForAPIKeys: true,
        customAPIKeyGetter: apiKeyForSessionCall,
      }),
    ],
  });
  const { user } = await auth.api.signUpEmail({
    body: { email: "owner@example.com", password: "password-123", name: "O" },
  });
  const org = await auth.api.createOrganization({
    body: { name: "Acme", slug: "acme", userId: user.id },
  });
  const key = await auth.api.createApiKey({
    body: {
      userId: user.id,
      permissions: { conn_1: ["SOME_TOOL"] },
      metadata: { organization: { id: org!.id } },
    },
  });
  return { auth, user, org: org!, key };
}

describe("API keys and Better Auth sessions", () => {
  it("does not treat a Bearer API key as the owner's session on /api/auth/*", async () => {
    const { auth, key } = await setup();
    const bearer = { Authorization: `Bearer ${key.key}` };
    const get = (path: string) =>
      auth.handler(
        new Request(`${STUDIO}/api/auth${path}`, { headers: bearer }),
      );

    const session = await get("/get-session");
    expect(session.status).toBe(200);
    expect(await session.json()).toBeNull();
    expect((await get("/organization/list")).status).toBe(401);
    expect((await get("/api-key/list")).status).toBe(401);
    // A route that reads the session with the request's headers in-process.
    expect(
      await auth.api.getSession({ headers: new Headers(bearer) }),
    ).toBeNull();
  });

  it("keeps verification and Studio's own calls for an authorized key", async () => {
    const { auth, user, org, key } = await setup();
    const verified = await auth.api.verifyApiKey({ body: { key: key.key } });
    expect(verified.valid).toBe(true);

    const boundAuth = createBoundAuthClient({
      auth: auth as unknown as BetterAuthInstance,
      authMethod: "apiKey",
      headers: new Headers({ Authorization: `Bearer ${key.key}` }),
      userId: user.id,
      apiKeyId: key.id,
      permissions: { conn_1: ["SOME_TOOL"] },
      organizationId: org.id,
    });
    expect((await boundAuth.apiKey.list()).keys.map((k) => k.id)).toEqual([
      key.id,
    ]);
    expect((await boundAuth.organization.list()).map((o) => o.id)).toEqual([
      org.id,
    ]);
  });
});
