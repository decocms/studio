import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { apiKey } from "better-auth/plugins";
import { sql } from "kysely";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { API_KEY_MIN_EXPIRES_IN_DAYS } from "@/auth/api-key-expiry";
import { ContextFactory } from "@/core/context-factory";
import type { BetterAuthInstance, StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { parentKeyOf } from "@/tools/apiKeys/key-metadata";
import { createAutomationContextFactory } from "./automation-context";

/**
 * A bot's automation runs (e.g. its alert runs) act as `bot,bot-extras`: the
 * static `bot` statement and the org's stored `bot-extras` row, each read
 * through the bound client against real Postgres.
 */

const ORG = "org_1";
const BOT_USER = "user_1";

describe("automation context for a bot member", () => {
  let database: StudioDatabase;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-bot', ${BOT_USER}, ${ORG}, ${BOT_MEMBER_ROLE}, now())
    `.execute(database.db);
    // The context the factory starts from when there is no request: it
    // replaces auth and access, and rebinds these org-scoped facets.
    ContextFactory.set(
      async () =>
        ({
          authInstance: { api: {} },
          auth: {},
          baseUrl: "https://studio.example.com",
          storage: {
            threads: { setOrganizationId: () => {} },
            asyncResearchJobs: { setOrganizationId: () => {} },
          },
        }) as unknown as StudioContext,
    );
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const setExtras = async (permission: Record<string, string[]>) => {
    await database.db
      .deleteFrom("organizationRole")
      .where("organizationId", "=", ORG)
      .execute();
    await database.db
      .insertInto("organizationRole")
      .values({
        id: crypto.randomUUID(),
        organizationId: ORG,
        role: "bot-extras",
        permission: JSON.stringify(permission),
        createdAt: new Date().toISOString(),
      })
      .execute();
  };

  const contextFor = async () => {
    const ctx = await createAutomationContextFactory({ db: database.db })(
      ORG,
      BOT_USER,
    );
    if (!ctx) throw new Error("expected a context for the bot member");
    return ctx;
  };

  it("grants bot's tools and bot-extras' tools, and nothing else", async () => {
    await setExtras({ self: ["COLLECTION_CONNECTIONS_UPDATE"] });
    const ctx = await contextFor();

    expect(await ctx.access.can("CHANNELS_ACTION_SEND")).toBe(true);
    expect(await ctx.access.can("COLLECTION_CONNECTIONS_UPDATE")).toBe(true);
    expect(await ctx.access.can("COLLECTION_CONNECTIONS_DELETE")).toBe(false);
  });

  // The runs Dex answers in a founder's org with: the thread gate and the
  // hosted harness build their context with this factory, as the run's user.
  it("grants a founder org's Dex its bot tools with an empty bot-extras, and no more", async () => {
    await setExtras({});
    const ctx = await contextFor();

    expect(await ctx.access.can("CHANNELS_CONVERSATION_LIST")).toBe(true);
    expect(await ctx.access.can("CHANNELS_ACTION_SEND")).toBe(true);
    expect(await ctx.access.can("ORGANIZATION_MEMBER_ADD")).toBe(false);
  });

  // Documents current behaviour, not a feature: each role's statement is
  // checked on its own and the results are OR-ed, so a `!TOOL` in bot-extras
  // does not take away a tool that `bot` grants.
  it("documents that a deny in bot-extras does not remove a bot tool", async () => {
    await setExtras({ self: ["*", "!CHANNELS_ACTION_SEND"] });
    const ctx = await contextFor();

    expect(await ctx.access.can("CHANNELS_ACTION_SEND")).toBe(true);
  });
});

/**
 * A durable run an API key started is rebuilt as that key, read again from
 * Better Auth's table on every rebuild: the key's allowlist, never its owner's
 * role, and no authority once the key is gone.
 */
const authOver = (database: StudioDatabase) =>
  betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-test-secret-test-secret",
    database: { db: database.db, type: "postgres" },
    plugins: [
      apiKey({
        enableMetadata: true,
        keyExpiration: { minExpiresIn: API_KEY_MIN_EXPIRES_IN_DAYS },
      }),
    ],
  });

describe("automation context for a run an API key started", () => {
  const OWNER = "user_123";
  let database: StudioDatabase;
  let auth: ReturnType<typeof authOver>;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-owner', ${OWNER}, ${ORG}, 'owner', now())
    `.execute(database.db);
    auth = authOver(database);
    const authInstance = auth as unknown as BetterAuthInstance;
    ContextFactory.set(
      async () =>
        ({
          authInstance,
          auth: {},
          baseUrl: "https://studio.example.com",
          storage: {
            threads: { setOrganizationId: () => {} },
            asyncResearchJobs: { setOrganizationId: () => {} },
          },
        }) as unknown as StudioContext,
    );
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const channelsScope = { labelValueIds: ["chlv_example"] };
  const mintKey = async (organizationId = ORG) =>
    (
      await auth.api.createApiKey({
        body: {
          userId: OWNER,
          name: "narrow",
          permissions: { self: ["TASK_BOARD_LIST"] },
          expiresIn: 3600,
          metadata: { organization: { id: organizationId }, channelsScope },
        },
      })
    ).id;
  const rebuild = (apiKeyId?: string) =>
    createAutomationContextFactory({ db: database.db })(
      ORG,
      OWNER,
      apiKeyId ? { apiKeyId } : undefined,
    );

  it("authorizes as the key's allowlist, not the owner's role", async () => {
    const ctx = await rebuild(await mintKey());
    if (!ctx) throw new Error("expected a context for a live key");

    expect(ctx.boundAuth.isApiKeyPrincipal).toBe(true);
    expect(await ctx.access.can("TASK_BOARD_LIST")).toBe(true);
    expect(await ctx.access.can("ORGANIZATION_DELETE")).toBe(false);
    expect(await ctx.access.canGrant({ self: ["TASK_BOARD_LIST"] })).toBe(true);
    expect(await ctx.access.canGrant({ self: ["*"] })).toBe(false);
    // What the run's own keys are cut to and inherit.
    const parent = parentKeyOf(ctx);
    expect(parent?.permissions).toEqual({ self: ["TASK_BOARD_LIST"] });
    expect(parent?.metadata).toMatchObject({ channelsScope });
    expect(parent?.expiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps a session-started run as the owner, as before", async () => {
    const ctx = await rebuild();
    if (!ctx) throw new Error("expected a context for the owner");

    expect(ctx.boundAuth.isApiKeyPrincipal).toBe(false);
    expect(ctx.auth.apiKey).toBeUndefined();
    expect(parentKeyOf(ctx)).toBeNull();
    expect(await ctx.access.can("ORGANIZATION_DELETE")).toBe(true);
  });

  it("gives no authority once the key is revoked", async () => {
    const id = await mintKey();
    await sql`DELETE FROM apikey WHERE id = ${id}`.execute(database.db);
    expect(await rebuild(id)).toBeNull();
  });

  it("gives no authority once the key is disabled or expired", async () => {
    const disabled = await mintKey();
    await sql`UPDATE apikey SET enabled = false WHERE id = ${disabled}`.execute(
      database.db,
    );
    expect(await rebuild(disabled)).toBeNull();

    const expired = await mintKey();
    await sql`
      UPDATE apikey SET "expiresAt" = now() - interval '1 minute'
      WHERE id = ${expired}
    `.execute(database.db);
    expect(await rebuild(expired)).toBeNull();
  });

  it("gives no authority for another organization's key", async () => {
    expect(await rebuild(await mintKey("org_123"))).toBeNull();
  });
});
