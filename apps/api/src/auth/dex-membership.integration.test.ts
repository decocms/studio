import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { Hono } from "hono";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import type { Env } from "../api/hono-env";
import { ADMIN_API_PREFIX, createAdminRoutes } from "../api/routes/admin";
import { createBoundAuthClient } from "../core/context-factory";
import type { BetterAuthInstance, StudioContext } from "../core/studio-context";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { getSettings, setGlobalSettings } from "../settings";
import { ORGANIZATION_MEMBER_REMOVE } from "../tools/organization/member-remove";
import { addDexToNewOrg } from "./bot-role";
import { auth, authOrganizationApi } from "./index";

/**
 * Dex joins every org as it is created, with Dex: alerts on like every
 * built-in and its own Dex built-in, and nobody can take it out: through Studio's own Better Auth
 * config against real Postgres.
 */

const DEX_ID = "user_dex";
const ADMIN_TOKEN = "test-deployment-admin-token";
const settings = getSettings();

describe("Dex in every org", () => {
  let database: StudioDatabase;
  let headers: Headers;
  let ownerId: string;

  const createOrg = async () => {
    const org = await auth.api.createOrganization({
      headers,
      body: {
        name: "Example Org",
        slug: `example-${crypto.randomUUID().slice(0, 8)}`,
      },
    });
    if (!org) throw new Error("expected an organization");
    return org.id;
  };

  const dexRole = async (organizationId: string) =>
    (
      await database.db
        .selectFrom("member")
        .select("role")
        .where("organizationId", "=", organizationId)
        .where("userId", "=", DEX_ID)
        .executeTakeFirst()
    )?.role;

  const dexAlerts = (organizationId: string) =>
    database.db
      .selectFrom("automations")
      .select("active")
      .where("organization_id", "=", organizationId)
      .where("system_key", "=", "dex_alerts")
      .execute();

  /** The member-remove tool as the org's owner calls it from Studio. */
  const removeWithTool = (organizationId: string, memberIdOrEmail: string) =>
    ORGANIZATION_MEMBER_REMOVE.handler({ memberIdOrEmail }, {
      auth: { user: { id: ownerId } },
      organization: { id: organizationId },
      access: { check: async () => {} },
      boundAuth: createBoundAuthClient({
        auth: auth as unknown as BetterAuthInstance,
        authMethod: "session",
        headers,
        role: "owner",
        userId: ownerId,
        organizationId,
      }),
    } as unknown as StudioContext);

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const signedUp = await auth.api.signUpEmail({
      body: {
        email: `alice-${crypto.randomUUID()}@example.com`,
        password: "password-123456",
        name: "Alice",
      },
      returnHeaders: true,
    });
    ownerId = signedUp.response.user.id;
    headers = new Headers({
      cookie: signedUp.headers.get("set-cookie")?.split(";")[0] ?? "",
    });
  });

  afterAll(async () => {
    setGlobalSettings(settings);
    await closeTestPgDatabase(database);
  });

  it("creates an org without Dex where there is no Dex user", async () => {
    const orgId = await createOrg();
    expect(await dexRole(orgId)).toBeUndefined();
  });

  it("adds Dex as bot,bot-extras with an empty bot-extras role and alerts on", async () => {
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX_ID}, 'dex@deco.bot', true, 'Dex', now(), now())
    `.execute(database.db);

    const orgId = await createOrg();

    expect(await dexRole(orgId)).toBe(BOT_MEMBER_ROLE);
    const roles = await database.db
      .selectFrom("organizationRole")
      .select(["role", "permission"])
      .where("organizationId", "=", orgId)
      .execute();
    expect(roles).toEqual([{ role: "bot-extras", permission: "{}" }]);
    expect(await dexAlerts(orgId)).toEqual([{ active: true }]);
    // Dex's own built-in, made by Dex, on every channel of the org.
    const dex = await database.db
      .selectFrom("automations as a")
      .innerJoin("automation_triggers as t", "t.automation_id", "a.id")
      .select(["a.active", "a.created_by", "t.type", "t.connection_id"])
      .where("a.organization_id", "=", orgId)
      .where("a.system_key", "=", "dex")
      .execute();
    expect(dex).toEqual([
      {
        active: true,
        created_by: DEX_ID,
        type: "channel_trigger",
        connection_id: null,
      },
    ]);
  });

  it("skips an org Dex created itself", async () => {
    const orgId = await createOrg();
    await database.db
      .deleteFrom("member")
      .where("organizationId", "=", orgId)
      .where("userId", "=", DEX_ID)
      .execute();
    await addDexToNewOrg(database.db, authOrganizationApi, orgId, DEX_ID);
    expect(await dexRole(orgId)).toBeUndefined();
  });

  it("lets an operator add Dex through the admin route as bot,bot-extras", async () => {
    const orgId = await createOrg();
    await database.db
      .deleteFrom("member")
      .where("organizationId", "=", orgId)
      .where("userId", "=", DEX_ID)
      .execute();
    setGlobalSettings({ ...settings, deploymentAdminToken: ADMIN_TOKEN });
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("studioContext", { auth: {} } as StudioContext);
      await next();
    });
    app.route(ADMIN_API_PREFIX, createAdminRoutes());

    const res = await app.request(`${ADMIN_API_PREFIX}/orgs/${orgId}/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-deployment-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({ email: "dex@deco.bot", role: "bot" }),
    });

    expect(res.status).toBe(200);
    expect(await dexRole(orgId)).toBe(BOT_MEMBER_ROLE);
  });

  it("won't take the bot role from Dex", async () => {
    const orgId = await createOrg();
    const { id: memberId } = await database.db
      .selectFrom("member")
      .select("id")
      .where("organizationId", "=", orgId)
      .where("userId", "=", DEX_ID)
      .executeTakeFirstOrThrow();
    await expect(
      auth.api.updateMemberRole({
        headers,
        body: { organizationId: orgId, memberId, role: ["user"] },
      }),
    ).rejects.toThrow("keeps its bot role");
    expect(await dexRole(orgId)).toBe(BOT_MEMBER_ROLE);
  });

  it("refuses to remove Dex, through Better Auth and the member-remove tool", async () => {
    const orgId = await createOrg();

    await expect(
      auth.api.removeMember({
        headers,
        body: { organizationId: orgId, memberIdOrEmail: "dex@deco.bot" },
      }),
    ).rejects.toThrow("Bot members can't be removed");
    await expect(removeWithTool(orgId, "dex@deco.bot")).rejects.toThrow(
      "Bot members can't be removed",
    );
    expect(await dexRole(orgId)).toBe(BOT_MEMBER_ROLE);
  });

  it("still removes a person", async () => {
    const orgId = await createOrg();
    for (const [id, email] of [
      ["user_bob", "bob@example.com"],
      ["user_carol", "carol@example.com"],
    ]) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${id}, ${email}, true, ${id}, now(), now())
        ON CONFLICT (id) DO NOTHING
      `.execute(database.db);
      await sql`
        INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
        VALUES (${`mem_${id}_${orgId}`}, ${orgId}, ${id}, 'user', now())
      `.execute(database.db);
    }

    await auth.api.removeMember({
      headers,
      body: { organizationId: orgId, memberIdOrEmail: "bob@example.com" },
    });
    await removeWithTool(orgId, "carol@example.com");

    const left = await database.db
      .selectFrom("member")
      .select("userId")
      .where("organizationId", "=", orgId)
      .where("userId", "in", ["user_bob", "user_carol"])
      .execute();
    expect(left).toEqual([]);
  });
});
