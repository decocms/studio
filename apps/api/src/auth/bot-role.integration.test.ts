import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Kysely } from "kysely";
import { BOT_EXTRAS_ROLE, BOT_ROLE } from "@decocms/shared/auth/roles";
import { fetchRolePermissions } from "../core/context-factory";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import type { Permission } from "../storage/types";
import { up as addChannelsToBotRoles } from "../../migrations/291-bot-role-channels";
import { up as addRegistryToBotRoles } from "../../migrations/296-bot-role-registry";
import { botRolePermission, ensureBotExtrasRole } from "./bot-role";

describe("bot roles", () => {
  let database: StudioDatabase;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const rows = (orgId: string, role = BOT_EXTRAS_ROLE) =>
    database.db
      .selectFrom("organizationRole")
      .select(["permission"])
      .where("organizationId", "=", orgId)
      .where("role", "=", role)
      .execute();

  // Migrations 291 and 296 ran on the per-org `bot` rows that 298 removes.
  const setBotRow = async (orgId: string, permission: Permission | string) => {
    await database.db
      .deleteFrom("organizationRole")
      .where("organizationId", "=", orgId)
      .where("role", "=", BOT_ROLE)
      .execute();
    await database.db
      .insertInto("organizationRole")
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        role: BOT_ROLE,
        permission:
          typeof permission === "string"
            ? permission
            : JSON.stringify(permission),
        createdAt: new Date().toISOString(),
      })
      .execute();
  };
  const botRow = async (orgId: string) => {
    const [row] = await rows(orgId, BOT_ROLE);
    return row ? (JSON.parse(row.permission) as Permission) : undefined;
  };

  it("creates the org's bot-extras role once, empty", async () => {
    await Promise.all([
      ensureBotExtrasRole(database.db, "org_1"),
      ensureBotExtrasRole(database.db, "org_1"),
    ]);
    await ensureBotExtrasRole(database.db, "org_1");

    expect(await rows("org_1")).toEqual([{ permission: "{}" }]);
    expect(
      await fetchRolePermissions(database.db, "org_1", BOT_EXTRAS_ROLE),
    ).toEqual({});
  });

  it("keeps what an org added to its bot-extras role", async () => {
    const custom = { self: ["AUTOMATION_LIST"], conn_example: ["SOME_TOOL"] };
    await database.db
      .updateTable("organizationRole")
      .set({ permission: JSON.stringify(custom) })
      .where("organizationId", "=", "org_1")
      .where("role", "=", BOT_EXTRAS_ROLE)
      .execute();

    await ensureBotExtrasRole(database.db, "org_1");

    expect(
      await fetchRolePermissions(database.db, "org_1", BOT_EXTRAS_ROLE),
    ).toEqual(custom);
    expect(await rows("org_456")).toHaveLength(0);
  });

  it("reads bot's statement from code, not from a stored row", async () => {
    await setBotRow("org_1", { self: ["SOMETHING_STALE"] });
    expect(await fetchRolePermissions(database.db, "org_1", BOT_ROLE)).toEqual(
      botRolePermission(),
    );
    expect(await fetchRolePermissions(database.db, "org_1", "user")).toBe(
      undefined,
    );
    await database.db.deleteFrom("organizationRole").execute();
  });

  it("adds channels to existing bot roles, keeping what they had (migration 291)", async () => {
    await setBotRow("org_1", { self: ["MONITORING_STATS", "AUTOMATION_LIST"] });
    await setBotRow("org_123", botRolePermission());
    await setBotRow("org_456", { self: ["*"] });

    await addChannelsToBotRoles(database.db as unknown as Kysely<unknown>);

    const self = (await botRow("org_1"))?.self;
    for (const tool of [
      "MONITORING_STATS",
      "AUTOMATION_LIST",
      "CHANNELS_CONVERSATION_LIST",
      "CHANNELS_ACTION_SEND",
    ])
      expect(self).toContain(tool);
    expect(await botRow("org_456")).toEqual({ self: ["*"] });
    // What the migration adds is what a new bot role got.
    expect((await botRow("org_123"))?.self).toEqual(botRolePermission().self);
  });

  it("adds the registry and connection create to existing bot roles (migration 296)", async () => {
    const custom = {
      self: ["MONITORING_STATS", "SOMETHING_AN_ORG_ADDED", "REGISTRY_ITEM_GET"],
      conn_example: ["SOME_TOOL"],
    };
    await setBotRow("org_1", custom);
    await setBotRow("org_test", "not json");
    // A role created before this change: the default without the new tools.
    const before = botRolePermission().self?.filter(
      (tool) =>
        tool !== "COLLECTION_CONNECTIONS_CREATE" && !tool.includes("REGISTRY"),
    );
    await setBotRow("org_123", { self: before ?? [] });

    const migrate = () =>
      addRegistryToBotRoles(database.db as unknown as Kysely<unknown>);
    await migrate();
    await migrate();

    const org1 = await botRow("org_1");
    const self = org1?.self ?? [];
    for (const tool of [
      "MONITORING_STATS",
      "SOMETHING_AN_ORG_ADDED",
      "REGISTRY_ITEM_SEARCH",
      "COLLECTION_REGISTRY_APP_LIST",
      "COLLECTION_CONNECTIONS_CREATE",
    ])
      expect(self).toContain(tool);
    expect(new Set(self).size).toBe(self.length);
    expect(self).not.toContain("COLLECTION_CONNECTIONS_UPDATE");
    expect(self).not.toContain("COLLECTION_CONNECTIONS_DELETE");
    expect(org1?.conn_example).toEqual(["SOME_TOOL"]);
    expect(await botRow("org_456")).toEqual({ self: ["*"] });
    const [unparsable] = await database.db
      .selectFrom("organizationRole")
      .select(["permission"])
      .where("organizationId", "=", "org_test")
      .where("role", "=", BOT_ROLE)
      .execute();
    expect(unparsable?.permission).toBe("not json");
    // What the migration adds is what a new bot role got.
    expect((await botRow("org_123"))?.self).toEqual(botRolePermission().self);
  });
});
