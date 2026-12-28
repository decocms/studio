/**
 * Migration 283 moves legacy `auto` join modes to `request`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import type { StudioDatabase } from "../src/database";
import { OrganizationDomainStorage } from "../src/storage/organization-domains";
import { up as up283 } from "./283-organization-domains-retire-auto-join";

const ORG = "org_1";

describe("migration 283 — retire auto-join", () => {
  let database: StudioDatabase;
  let storage: OrganizationDomainStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    storage = new OrganizationDomainStorage(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  beforeEach(async () => {
    await database.db.deleteFrom("organization_domains").execute();
  });

  async function seed(domain: string, joinMode: string): Promise<void> {
    await sql`
      INSERT INTO organization_domains
        (id, organization_id, domain, join_mode, verification_status,
         verification_method, verified_at, created_at, updated_at)
      VALUES
        (gen_random_uuid()::text, ${ORG}, ${domain}, ${joinMode}, 'verified',
         'email', now(), now(), now())
    `.execute(database.db);
  }

  async function storedJoinModes(): Promise<Record<string, string>> {
    const result = await sql<{ domain: string; join_mode: string }>`
      SELECT domain, join_mode FROM organization_domains
    `.execute(database.db);
    return Object.fromEntries(result.rows.map((r) => [r.domain, r.join_mode]));
  }

  it("moves auto rows to request and leaves off and request alone", async () => {
    await seed("auto.example.com", "auto");
    await seed("off.example.com", "off");
    await seed("request.example.com", "request");

    // biome-ignore lint/suspicious/noExplicitAny: migration accepts the test Kysely instance
    await up283(database.db as any);

    expect(await storedJoinModes()).toEqual({
      "auto.example.com": "request",
      "off.example.com": "off",
      "request.example.com": "request",
    });
  });

  it("reads a legacy auto row as request before the migration runs", async () => {
    await seed("auto.example.com", "auto");

    const [record] = await storage.getAllByDomain("auto.example.com");

    expect(record?.joinMode).toBe("request");
    expect((await storedJoinModes())["auto.example.com"]).toBe("auto");
  });
});
