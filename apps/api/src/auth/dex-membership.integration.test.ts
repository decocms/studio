import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import {
  addDexToNewOrg,
  clearDexRemoved,
  DEX_REMOVED_AT_KEY,
  markDexRemoved,
} from "./bot-role";
import { auth, authOrganizationApi } from "./index";
import { Hono } from "hono";
import { ADMIN_API_PREFIX, createAdminRoutes } from "../api/routes/admin";
import type { Env } from "../api/hono-env";
import type { StudioContext } from "../core/studio-context";
import { getSettings, setGlobalSettings } from "../settings";

/**
 * Dex joins every org as it is created, with Dex: alerts off, through Studio's
 * own Better Auth config against real Postgres, and stays out of an org a
 * person removed it from until someone puts it back.
 */

const DEX_ID = "user_dex";
const ADMIN_TOKEN = "test-deployment-admin-token";
const settings = getSettings();

describe("Dex in every org", () => {
  let database: StudioDatabase;
  let headers: Headers;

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

  const metadata = async (organizationId: string) => {
    const row = await database.db
      .selectFrom("organization")
      .select("metadata")
      .where("id", "=", organizationId)
      .executeTakeFirstOrThrow();
    return JSON.parse(row.metadata ?? "{}") as Record<string, unknown>;
  };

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

  it("adds Dex as bot,bot-extras with an empty bot-extras role", async () => {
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
    expect(await dexAlerts(orgId)).toEqual([{ active: false }]);
  });

  it("lets an operator put Dex back, clearing the removal but leaving alerts off", async () => {
    const orgId = await createOrg();
    await auth.api.removeMember({
      headers,
      body: { organizationId: orgId, memberIdOrEmail: "dex@deco.bot" },
    });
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
    expect(DEX_REMOVED_AT_KEY in (await metadata(orgId))).toBe(false);
    expect(await dexAlerts(orgId)).toEqual([{ active: false }]);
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

  it("records a person removing Dex, keeping the org's other metadata", async () => {
    const orgId = await createOrg();
    await database.db
      .updateTable("organization")
      .set({ metadata: JSON.stringify({ theme: "dark" }) })
      .where("id", "=", orgId)
      .execute();

    await auth.api.removeMember({
      headers,
      body: { organizationId: orgId, memberIdOrEmail: "dex@deco.bot" },
    });

    expect(await dexRole(orgId)).toBeUndefined();
    const after = await metadata(orgId);
    expect(after.theme).toBe("dark");
    expect(typeof after[DEX_REMOVED_AT_KEY]).toBe("string");

    // Nothing puts it back on its own.
    await addDexToNewOrg(database.db, authOrganizationApi, orgId, "someone");
    expect(await dexRole(orgId)).toBeUndefined();

    await clearDexRemoved(database.db, orgId);
    expect(await metadata(orgId)).toEqual({ theme: "dark" });
  });

  it("marks unreadable metadata without failing, and skips an org Dex created", async () => {
    const orgId = await createOrg();
    await database.db
      .updateTable("organization")
      .set({ metadata: "not json" })
      .where("id", "=", orgId)
      .execute();
    await markDexRemoved(database.db, orgId);
    expect(Object.keys(await metadata(orgId))).toEqual([DEX_REMOVED_AT_KEY]);

    await database.db
      .deleteFrom("member")
      .where("userId", "=", DEX_ID)
      .execute();
    const other = await createOrg();
    await database.db
      .deleteFrom("member")
      .where("organizationId", "=", other)
      .where("userId", "=", DEX_ID)
      .execute();
    await addDexToNewOrg(database.db, authOrganizationApi, other, DEX_ID);
    expect(await dexRole(other)).toBeUndefined();
  });
});
