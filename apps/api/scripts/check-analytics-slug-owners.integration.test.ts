import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import pg from "pg";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { VirtualMCPStorage } from "../src/storage/virtual";
import { readSlugOwners, slugsOfMap } from "./check-analytics-slug-owners";

describe("check-analytics-slug-owners", () => {
  let database: StudioDatabase;
  let client: pg.Client;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
  });
  afterAll(async () => {
    await client?.end();
    await closeTestPgDatabase(database);
  });

  it("reads the map's file and refuses a line it can't read", () => {
    expect(
      slugsOfMap("# older sites\nshop,s1\n-,s2 # nobody's\n\n toys , d-t \r\n"),
    ).toEqual(["shop", "toys"]);
    expect(() => slugsOfMap("shop,s1\nshop")).toThrow("line 2");
  });

  it("flags every slug nobody proved, and every one with no row", async () => {
    const add = async (
      slug: string,
      source: string,
      organizationId: string | null,
      linked: boolean,
    ) => {
      const project = linked
        ? await new VirtualMCPStorage(database.db).create(
            organizationId!,
            "user_1",
            {
              title: `Project ${slug}`,
              metadata: null,
              connections: [],
              status: "active",
              pinned: false,
            },
          )
        : null;
      await sql`
        INSERT INTO org_sites
          (slug, organization_id, project_id, source, created_by, updated_by)
        VALUES (${slug}, ${organizationId}, ${project?.id ?? null}, ${source}, 'user_1', 'user_1')
      `.execute(database.db);
    };
    await add("imported", "deco-import", "org_1", true);
    await add("by-admin", "manual", "org_1", true);
    await add("created", "project-create", "org_1", true);
    await add("backfilled", "backfill", "org_1", false);
    await add("reserved", "manual", null, false);
    await add("s42", "deco-import", "org_1", true);
    await add("d-other", "manual", "org_1", false);

    const { owners, refusedNames } = await readSlugOwners(client, [
      "missing",
      "imported",
      "by-admin",
      "created",
      "backfilled",
      "reserved",
      "s42",
    ]);
    expect(owners.map((o) => [o.slug, o.check])).toEqual([
      ["missing", "NOT IN STUDIO"],
      ["imported", "confirm"],
      ["by-admin", "confirm"],
      ["created", "OWNER NOT PROVEN"],
      ["backfilled", "OWNER NOT PROVEN, NOT LINKED"],
      ["reserved", "NO ORGANIZATION, NOT LINKED"],
      ["s42", "REFUSED NAME"],
    ]);
    expect(owners[1]).toMatchObject({
      source: "deco-import",
      organization_id: "org_1",
      organization: "org_1",
      project: "Project imported",
      created_at: expect.any(Date),
      linked_at: expect.any(Date),
    });
    expect(refusedNames).toEqual(["d-other", "s42"]);
  });
});
