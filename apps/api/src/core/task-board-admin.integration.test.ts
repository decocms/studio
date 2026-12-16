import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { getSettings, setGlobalSettings } from "../settings";
import { isTaskBoardAdminUser } from "./task-board-admin";

describe("isTaskBoardAdminUser", () => {
  let database: StudioDatabase;
  const settings = getSettings();

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    setGlobalSettings({ ...settings, taskBoardAdminOrgIds: ["org_1"] });
    for (const [userId, orgId, role] of [
      ["user_1", "org_1", "user"],
      ["user_123", "org_1", BOT_MEMBER_ROLE],
      ["user_test", "org_1", `admin,${BOT_MEMBER_ROLE}`],
      ["test_user", "org_123", "owner"],
    ]) {
      await sql`
        INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
        VALUES (${`mem_${userId}`}, ${userId}, ${orgId}, ${role}, now())
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    setGlobalSettings(settings);
    await closeTestPgDatabase(database);
  });

  it("counts a person's membership of an admin org, not a bot's", async () => {
    expect(await isTaskBoardAdminUser(database.db, "user_1")).toBe(true);
    expect(await isTaskBoardAdminUser(database.db, "user_123")).toBe(false);
    expect(await isTaskBoardAdminUser(database.db, "user_test")).toBe(false);
    expect(await isTaskBoardAdminUser(database.db, "test_user")).toBe(false);
  });
});
