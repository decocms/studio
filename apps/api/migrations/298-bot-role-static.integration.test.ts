/**
 * Migration 298 moves each org's `bot` role row into `bot-extras` and makes
 * bot members `bot,bot-extras`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import type { StudioDatabase } from "../src/database";
import { up as up298 } from "./298-bot-role-static";

// Tools in the migration's frozen snapshot, not the live constant.
const SNAPSHOT_TOOLS = [
  "AUTOMATION_CREATE",
  "CHANNELS_ACTION_SEND",
  "MONITORING_STATS",
  "REGISTRY_ITEM_GET",
];

describe("migration 298 — static bot role", () => {
  let database: StudioDatabase;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  async function addRole(orgId: string, role: string, permission: unknown) {
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES (gen_random_uuid()::text, ${orgId}, ${role},
        ${typeof permission === "string" ? permission : JSON.stringify(permission)}, now())
    `.execute(database.db);
  }

  async function addMember(userId: string, orgId: string, role: string) {
    await sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES (gen_random_uuid()::text, ${userId}, ${orgId}, ${role}, now())
    `.execute(database.db);
  }

  async function roles() {
    const { rows } = await sql<{
      organizationId: string;
      role: string;
      permission: string;
    }>`
      SELECT "organizationId", role, permission FROM "organizationRole"
      ORDER BY "organizationId", role
    `.execute(database.db);
    return rows.map((row) => ({
      ...row,
      permission: JSON.parse(row.permission),
    }));
  }

  async function memberRoles() {
    const { rows } = await sql<{ userId: string; role: string }>`
      SELECT "userId", role FROM member ORDER BY "userId"
    `.execute(database.db);
    return Object.fromEntries(rows.map((row) => [row.userId, row.role]));
  }

  it("carries extras into bot-extras, drops bot rows and updates bot members", async () => {
    // Only snapshot tools: nothing to carry over.
    await addRole("org_1", "bot", { self: SNAPSHOT_TOOLS });
    await addMember("user_1", "org_1", "bot");
    // A stale subset plus an org's own additions, with an existing bot-extras.
    await addRole("org_123", "bot", {
      self: [...SNAPSHOT_TOOLS.slice(0, 2), "AUTOMATION_LIST"],
      conn_example: ["SOME_TOOL"],
    });
    await addRole("org_123", "bot-extras", { self: ["THREAD_LIST"] });
    await addMember("user_123", "org_123", "bot");
    // A bot member with no bot row.
    await addMember("user_test", "org_456", "bot");
    // An unreadable bot row; the bot here is an admin and stays one.
    await addRole("org_test", "bot", "not json");
    await addMember("test_user", "org_test", "admin");

    const migrate = () => up298(database.db as unknown as Kysely<unknown>);
    await migrate();
    await migrate();

    expect(await roles()).toEqual([
      { organizationId: "org_1", role: "bot-extras", permission: {} },
      {
        organizationId: "org_123",
        role: "bot-extras",
        permission: {
          self: ["AUTOMATION_LIST", "THREAD_LIST"],
          conn_example: ["SOME_TOOL"],
        },
      },
      { organizationId: "org_456", role: "bot-extras", permission: {} },
      { organizationId: "org_test", role: "bot-extras", permission: {} },
    ]);
    expect(await memberRoles()).toEqual({
      test_user: "admin",
      user_1: "bot,bot-extras",
      user_123: "bot,bot-extras",
      user_test: "bot,bot-extras",
    });
  });
});
