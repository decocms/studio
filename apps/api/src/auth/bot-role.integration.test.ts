import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Kysely } from "kysely";
import { BOT_ROLE } from "@decocms/shared/auth/roles";
import { fetchRolePermissions } from "../core/context-factory";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { up as addChannelsToBotRoles } from "../../migrations/291-bot-role-channels";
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

  it("adds channels to existing bot roles, keeping what they had (migration 291)", async () => {
    // org_1's role holds the custom grant the previous test left.
    await ensureBotRole(database.db, "org_456");
    await database.db
      .updateTable("organizationRole")
      .set({ permission: JSON.stringify({ self: ["*"] }) })
      .where("organizationId", "=", "org_456")
      .where("role", "=", BOT_ROLE)
      .execute();

    await addChannelsToBotRoles(database.db as unknown as Kysely<unknown>);

    const self = (await fetchRolePermissions(database.db, "org_1", BOT_ROLE))
      ?.self;
    for (const tool of [
      "MONITORING_STATS",
      "AUTOMATION_LIST",
      "CHANNELS_CONVERSATION_LIST",
      "CHANNELS_ACTION_SEND",
    ])
      expect(self).toContain(tool);
    expect(
      await fetchRolePermissions(database.db, "org_456", BOT_ROLE),
    ).toEqual({ self: ["*"] });
    // What the migration adds is what a new bot role gets.
    expect(
      (await fetchRolePermissions(database.db, "org_123", BOT_ROLE))?.self,
    ).toEqual(botRolePermission().self);
  });
});
