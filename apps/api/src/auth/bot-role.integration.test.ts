import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BOT_ROLE } from "@decocms/shared/auth/roles";
import { fetchRolePermissions } from "../core/context-factory";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { botRolePermission, ensureBotRole } from "./bot-role";

describe("ensureBotRole", () => {
  let database: StudioDatabase;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const rows = (orgId: string) =>
    database.db
      .selectFrom("organizationRole")
      .select(["permission"])
      .where("organizationId", "=", orgId)
      .where("role", "=", BOT_ROLE)
      .execute();

  it("creates the org's bot role once, with the platform permission", async () => {
    await ensureBotRole(database.db, "org_1");
    await ensureBotRole(database.db, "org_1");

    expect(await rows("org_1")).toHaveLength(1);
    expect(await fetchRolePermissions(database.db, "org_1", BOT_ROLE)).toEqual(
      botRolePermission(),
    );
  });

  it("keeps what an org changed in its own bot role", async () => {
    const custom = { self: ["MONITORING_STATS", "AUTOMATION_LIST"] };
    await database.db
      .updateTable("organizationRole")
      .set({ permission: JSON.stringify(custom) })
      .where("organizationId", "=", "org_1")
      .where("role", "=", BOT_ROLE)
      .execute();

    await ensureBotRole(database.db, "org_1");

    expect(await fetchRolePermissions(database.db, "org_1", BOT_ROLE)).toEqual(
      custom,
    );
  });

  it("keeps each org's role apart", async () => {
    await ensureBotRole(database.db, "org_123");
    expect(await rows("org_123")).toHaveLength(1);
    expect(await rows("org_456")).toHaveLength(0);
  });
});
