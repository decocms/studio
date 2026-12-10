/**
 * Migration 299 turns Dex: alerts off where Dex isn't a member, then adds Dex
 * to every live org that lacks it and wasn't removed from it by a person.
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
    // org_1: live, no Dex. org_123: Dex already an admin. org_456: archived.
    // org_test: a person removed Dex. org_extra: unreadable metadata.
    await sql`
      INSERT INTO organization (id, name, slug, "createdAt")
      VALUES ('org_extra', 'Extra', 'org_extra', now())
    `.execute(database.db);
    for (const [id, metadata] of [
      ["org_456", JSON.stringify({ archived: true })],
      ["org_test", JSON.stringify({ dexRemovedAt: "2026-01-01T00:00:00Z" })],
      ["org_extra", "not json"],
    ]) {
      await sql`UPDATE organization SET metadata = ${metadata} WHERE id = ${id}`.execute(
        database.db,
      );
    }
    for (const orgId of [
      "org_1",
      "org_123",
      "org_456",
      "org_test",
      "org_extra",
    ]) {
      await sql`
        INSERT INTO automations
          (id, organization_id, name, active, created_by, messages, models,
           virtual_mcp_id, system_key, created_at, updated_at)
        VALUES (${`auto_dex_alerts_${orgId}`}, ${orgId}, 'Dex: alerts', true,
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

  it("turns alerts off where Dex isn't a member and adds Dex to live orgs", async () => {
    await addDex();
    await migrate();
    await migrate();

    expect(await alertsActive()).toEqual({
      org_1: false,
      org_123: true,
      org_456: false,
      org_test: false,
      org_extra: false,
    });
    expect(await dexMemberships()).toEqual([
      { organizationId: "org_1", role: "bot,bot-extras" },
      { organizationId: "org_123", role: "admin" },
      { organizationId: "org_extra", role: "bot,bot-extras" },
    ]);
    expect(await botExtrasOrgs()).toEqual([
      { organizationId: "org_1", permission: "{}" },
      { organizationId: "org_extra", permission: "{}" },
    ]);
  });

  it("only turns alerts off when there is no verified Dex user", async () => {
    await migrate();
    expect(await alertsActive()).toEqual({
      org_1: false,
      org_123: false,
      org_456: false,
      org_test: false,
      org_extra: false,
    });
    expect(await botExtrasOrgs()).toEqual([]);
    expect(
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM member`.execute(
          database.db,
        )
      ).rows[0]?.n,
    ).toBe(0);
  });

  it("adds no one for an unverified Dex address", async () => {
    await addDex(false);
    await migrate();
    expect(await dexMemberships()).toEqual([
      { organizationId: "org_123", role: "admin" },
    ]);
    expect(await botExtrasOrgs()).toEqual([]);
  });
});
