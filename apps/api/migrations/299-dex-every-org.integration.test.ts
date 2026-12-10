/**
 * Migration 299 adds Dex to every live org that lacks it, and leaves
 * automations (Dex: alerts included) alone.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import type { StudioDatabase } from "../src/database";
import { up as up299 } from "./299-dex-every-org";

const DEX_ID = "user_dex";

describe("migration 299 — Dex in every org", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    // org_1, org_test: live, no Dex. org_123: Dex already an admin.
    // org_456: archived. org_extra: unreadable metadata.
    await sql`
      INSERT INTO organization (id, name, slug, "createdAt")
      VALUES ('org_extra', 'Extra', 'org_extra', now())
    `.execute(database.db);
    for (const [id, metadata] of [
      ["org_456", JSON.stringify({ archived: true })],
      ["org_extra", "not json"],
    ]) {
      await sql`UPDATE organization SET metadata = ${metadata} WHERE id = ${id}`.execute(
        database.db,
      );
    }
    for (const [orgId, active] of [
      ["org_1", true],
      ["org_test", false],
    ] as const) {
      await sql`
        INSERT INTO automations
          (id, organization_id, name, active, created_by, messages, models,
           virtual_mcp_id, system_key, created_at, updated_at)
        VALUES (${`auto_dex_alerts_${orgId}`}, ${orgId}, 'Dex: alerts', ${active},
          'user_1', '[]', '{}', ${`decopilot_${orgId}`}, 'dex_alerts', '', '')
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const addDex = async (verified = true) => {
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX_ID}, 'dex@deco.bot', ${verified}, 'Dex', now(), now())
    `.execute(database.db);
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES ('mem_dex_admin', 'org_123', ${DEX_ID}, 'admin', now())
    `.execute(database.db);
  };

  const migrate = () => up299(database.db as unknown as Kysely<unknown>);

  const alertsActive = async () =>
    Object.fromEntries(
      (
        await sql<{ organization_id: string; active: boolean }>`
          SELECT organization_id, active FROM automations
          WHERE system_key = 'dex_alerts'
        `.execute(database.db)
      ).rows.map((r) => [r.organization_id, r.active]),
    );

  const dexMemberships = async () =>
    (
      await sql<{ organizationId: string; role: string }>`
        SELECT "organizationId", role FROM member
        WHERE "userId" = ${DEX_ID} ORDER BY "organizationId"
      `.execute(database.db)
    ).rows;

  const botExtrasOrgs = async () =>
    (
      await sql<{ organizationId: string; permission: string }>`
        SELECT "organizationId", permission FROM "organizationRole"
        WHERE role = 'bot-extras' ORDER BY "organizationId"
      `.execute(database.db)
    ).rows;

  it("adds Dex to live orgs without it, once, and leaves alerts alone", async () => {
    await addDex();
    await migrate();
    await migrate();

    expect(await dexMemberships()).toEqual([
      { organizationId: "org_1", role: "bot,bot-extras" },
      { organizationId: "org_123", role: "admin" },
      { organizationId: "org_extra", role: "bot,bot-extras" },
      { organizationId: "org_test", role: "bot,bot-extras" },
    ]);
    expect(await botExtrasOrgs()).toEqual([
      { organizationId: "org_1", permission: "{}" },
      { organizationId: "org_extra", permission: "{}" },
      { organizationId: "org_test", permission: "{}" },
    ]);
    expect(await alertsActive()).toEqual({ org_1: true, org_test: false });
  });

  it("does nothing without a verified Dex user", async () => {
    await migrate();
    expect(await botExtrasOrgs()).toEqual([]);
    expect(
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM member`.execute(
          database.db,
        )
      ).rows[0]?.n,
    ).toBe(0);

    await addDex(false);
    await migrate();
    expect(await dexMemberships()).toEqual([
      { organizationId: "org_123", role: "admin" },
    ]);
    expect(await botExtrasOrgs()).toEqual([]);
  });
});
