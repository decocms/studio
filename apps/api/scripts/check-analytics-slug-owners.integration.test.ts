import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import pg from "pg";
import { provenAnalyticsSiteId } from "../src/analytics/site-id";
import type { StudioContext } from "../src/core/studio-context";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { VirtualMCPStorage } from "../src/storage/virtual";
import { OrgSiteStorage } from "../src/storage/org-sites";
import { siteSlugAvailability } from "../src/hosted/claim-site";
import {
  blocks,
  HAND_OVER_SQL,
  parseArgs,
  readSlugOwners,
  reserveSlugs,
  slugsOfMap,
} from "./check-analytics-slug-owners";

describe("check-analytics-slug-owners", () => {
  let database: StudioDatabase;
  let client: pg.Client;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
  });
  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });
  afterAll(async () => {
    await client?.end();
    await closeTestPgDatabase(database);
  });

  it("reads the map's file and refuses a line it can't read", () => {
    expect(
      slugsOfMap(
        "# older sites\nshop,s1\n-,s2 # nobody's\n\n toys , d-t \r\nshop,s3\n",
      ),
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
      "Shop",
    ]);
    expect(owners.map((o) => [o.slug, o.check])).toEqual([
      ["missing", "NOT IN STUDIO"],
      ["imported", "confirm"],
      ["by-admin", "confirm"],
      ["created", "OWNER NOT PROVEN"],
      ["backfilled", "OWNER NOT PROVEN, NOT LINKED"],
      ["reserved", "RESERVED"],
      ["s42", "REFUSED NAME"],
      ["Shop", "NOT A SLUG"],
    ]);
    expect(owners.filter(blocks).map((o) => o.slug)).toEqual([
      "missing",
      "created",
      "backfilled",
      "Shop",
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

  describe("--reserve", () => {
    const project = (
      title: string,
      metadata: Record<string, unknown> | null,
      organizationId = "org_1",
    ) =>
      new VirtualMCPStorage(database.db).create(organizationId, "user_1", {
        title,
        metadata,
        connections: [],
        status: "active",
        pinned: false,
      });
    const slugsInStudio = async () =>
      (
        await sql<{
          slug: string;
        }>`SELECT slug FROM org_sites ORDER BY slug`.execute(database.db)
      ).rows.map((r) => r.slug);

    it("writes nothing unless applied, then reserves every free slug, once", async () => {
      const sites = new OrgSiteStorage(database.db);
      await sites.claimSite({
        slug: "taken",
        organizationId: "org_1",
        by: "user_1",
      });
      const taken = await sites.getBySlug("taken");
      await project("Named", { siteSlug: "named" });
      await project("Old-Title", null);
      const slugs = ["shop", "taken", "named", "old-title", "toys", "Bad"];
      const expected = {
        reserved: ["named", "old-title", "shop", "toys"],
        named: ["named", "old-title"],
      };

      expect(await reserveSlugs(client, slugs, false)).toEqual(expected);
      expect(await slugsInStudio()).toEqual(["taken"]);

      expect(await reserveSlugs(client, slugs, true)).toEqual(expected);
      expect(await slugsInStudio()).toEqual([
        "named",
        "old-title",
        "shop",
        "taken",
        "toys",
      ]);
      expect(await sites.getBySlug("taken")).toEqual(taken);
      expect(await sites.getBySlug("shop")).toMatchObject({
        organizationId: null,
        projectId: null,
        linkedAt: null,
        source: "reserved",
      });

      expect((await reserveSlugs(client, slugs, true)).reserved).toEqual([]);
      const { owners } = await readSlugOwners(client, ["shop", "named"]);
      expect(owners.map((o) => [o.check, o.named_by])).toEqual([
        ["RESERVED", ""],
        ["RESERVED", "org_1"],
      ]);
      expect(owners.some(blocks)).toBe(false);
    });

    it("leaves a slug nobody can claim, in any letter case", async () => {
      await reserveSlugs(client, ["shop"], true);
      const sites = new OrgSiteStorage(database.db);
      for (const slug of ["shop", "Shop", "SHOP", " shop"]) {
        const claim = { slug, organizationId: "org_1", by: "user_1" };
        await expect(sites.claimSite(claim)).rejects.toThrow();
        await expect(sites.reassignSite(claim)).rejects.toThrow();
      }
      // With no deco.cx to ask, the row alone refuses it.
      expect(
        await siteSlugAvailability(
          { orgSites: sites, isDecoSite: async () => false },
          { slug: "shop", organizationId: "org_1" },
        ),
      ).toEqual({ available: false, reason: "reserved" });
      expect(await slugsInStudio()).toEqual(["shop"]);
    });

    it("lists the projects that name a slug with no owner", async () => {
      const byTitle = (await project("Shop", null)).id!;
      const bySlug = (await project("Store", { siteSlug: "shop" }, "org_456"))
        .id!;
      // Its site slug decides, not its title.
      await project("shop", { siteSlug: "other" });
      await project("Taken", null);
      await new OrgSiteStorage(database.db).claimSite({
        slug: "taken",
        organizationId: "org_1",
        by: "user_1",
      });
      const candidates = async () =>
        (await readSlugOwners(client, ["shop", "taken", "free"])).candidates;
      const listed = (reserved: boolean) => [
        {
          slug: "shop",
          reserved,
          id: byTitle,
          title: "Shop",
          organization_id: "org_1",
          organization: "org_1",
        },
        {
          slug: "shop",
          reserved,
          id: bySlug,
          title: "Store",
          organization_id: "org_456",
          organization: "org_456",
        },
      ];
      expect(await candidates()).toEqual(listed(false));
      await reserveSlugs(client, ["shop", "free"], true);
      expect(await candidates()).toEqual(listed(true));
    });

    it("hands a reserved slug to the project that names it, once and for good", async () => {
      const sites = new OrgSiteStorage(database.db);
      const handOver = async (slug: string, projectId: string) =>
        (
          await client.query(
            HAND_OVER_SQL.replace("<slug>", slug).replace(
              "<project>",
              projectId,
            ),
          )
        ).rows;
      const owner = (await project("My store", { siteSlug: " Shop " })).id!;
      const twin = (await project("Shop", null)).id!;
      const byTitle = (await project("Toys", null)).id!;
      await sites.claimSite({
        slug: "taken",
        organizationId: "org_456",
        by: "user_1",
      });
      await reserveSlugs(client, ["shop", "toys", "books"], true);

      // A project that names another slug, or none of them, changes nothing.
      const wrong = [
        ["shop", byTitle],
        ["toys", owner],
        ["shop", (await project("Owner", null)).id!],
        ["shop", (await project("shop", { siteSlug: "other" })).id!],
        ["shop", "no-such-project"],
        ["taken", (await project("Taken", null)).id!],
      ] as const;
      for (const [slug, id] of wrong) {
        expect(await handOver(slug, id)).toEqual([]);
      }
      expect((await sites.getBySlug("shop"))?.organizationId).toBeNull();

      expect(await handOver("shop", owner)).toEqual([
        { slug: "shop", organization_id: "org_1", project_id: owner },
      ]);
      expect(await handOver("toys", byTitle)).toHaveLength(1);
      expect(await sites.getBySlug("shop")).toMatchObject({
        organizationId: "org_1",
        projectId: owner,
        linkedAt: expect.any(String),
        source: "manual",
      });
      const { owners } = await readSlugOwners(client, ["shop"]);
      expect(owners[0]?.check).toBe("confirm");
      const ctx = {
        storage: {
          orgSites: sites,
          virtualMcps: new VirtualMCPStorage(database.db),
        },
      } as unknown as StudioContext;
      expect(await provenAnalyticsSiteId(ctx, "org_1", "shop")).toEqual({
        id: "shop",
      });

      // Not again, even to another project that names it.
      expect(await handOver("shop", twin)).toEqual([]);
      await expect(
        client.query(
          "UPDATE org_sites SET organization_id = 'org_456' WHERE slug = 'shop'",
        ),
      ).rejects.toThrow(/was used by a project/);

      // Nor a second slug to a project that has one.
      const linked = (await project("Books", null)).id!;
      await sites.claimSite({
        slug: "first",
        organizationId: "org_1",
        by: "user_1",
      });
      await sites.link({
        slug: "first",
        organizationId: "org_1",
        projectId: linked,
        by: "user_1",
      });
      expect(await handOver("books", linked)).toEqual([]);
    });

    it("applies only when both flags are given", () => {
      expect(parseArgs(["m.csv"])).toMatchObject({
        reserve: false,
        apply: false,
      });
      expect(parseArgs(["m.csv", "--reserve"]).apply).toBe(false);
      expect(parseArgs(["m.csv", "--reserve", "--apply"]).apply).toBe(true);
      for (const args of [[], ["m.csv", "--apply"], ["m.csv", "--aply"]]) {
        expect(() => parseArgs(args)).toThrow("usage");
      }
    });
  });
});
