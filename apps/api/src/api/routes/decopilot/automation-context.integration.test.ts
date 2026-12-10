import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { ContextFactory } from "@/core/context-factory";
import type { StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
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
