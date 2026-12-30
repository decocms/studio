/**
 * Migration 333: whoever writes to `org_sites`, a used slug never reaches
 * another org, so one org's visits never reach another through it.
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
import { OrgSiteStorage } from "../src/storage/org-sites";
import { VirtualMCPStorage } from "../src/storage/virtual";

const ORG = "org_1";
const OTHER = "org_456";

describe("migration 333 — a used slug stays with its org", () => {
  let database: StudioDatabase;
  let sites: OrgSiteStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });
  afterAll(async () => {
    await closeTestPgDatabase(database);
  });
  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    sites = new OrgSiteStorage(database.db);
  });

  const run = (text: string) => sql.raw(text).execute(database.db);
  const project = async () =>
    (
      await new VirtualMCPStorage(database.db).create(ORG, "user_1", {
        title: "Shop",
        metadata: null,
        connections: [],
        status: "active",
        pinned: false,
      })
    ).id!;

  /** Every way another org could get the slug, by SQL and by Studio. */
  async function neverMoves() {
    const before = await sites.getBySlug("acme");
    for (const statement of [
      "DELETE FROM org_sites WHERE slug = 'acme'",
      `UPDATE org_sites SET organization_id = '${OTHER}' WHERE slug = 'acme'`,
      "UPDATE org_sites SET linked_at = NULL WHERE slug = 'acme'",
      "UPDATE org_sites SET slug = 'acme-2' WHERE slug = 'acme'",
    ]) {
      await expect(run(statement)).rejects.toThrow(/was used by a project/);
    }
    const claim = { slug: "acme", organizationId: OTHER, by: "user_1" };
    await expect(sites.claimSite(claim)).rejects.toThrow();
    await expect(sites.reassignSite(claim)).rejects.toThrow();
    expect(await sites.getBySlug("acme")).toEqual(before);
  }

  it("while linked, after its project is deleted, and after its org is", async () => {
    const projectId = await project();
    await sites.claimSite({ slug: "acme", organizationId: ORG, by: "user_1" });
    await sites.link({
      slug: "acme",
      organizationId: ORG,
      projectId,
      by: "user_1",
    });
    await neverMoves();

    await run(`DELETE FROM connections WHERE id = '${projectId}'`);
    expect(await sites.getBySlug("acme")).toMatchObject({
      organizationId: ORG,
      projectId: null,
    });
    await neverMoves();
    await expect(sites.releaseSite("acme", ORG)).rejects.toThrow();

    await run(`DELETE FROM organization WHERE id = '${ORG}'`);
    expect((await sites.getBySlug("acme"))?.organizationId).toBeNull();
    await neverMoves();
  });

  it("holds for a slug linked by a write that left linked_at out", async () => {
    const projectId = await project();
    await run(`
      INSERT INTO org_sites
        (slug, organization_id, project_id, source, created_by, updated_by)
      VALUES ('acme', '${ORG}', '${projectId}', 'manual', 'user_1', 'user_1')
    `);
    expect((await sites.getBySlug("acme"))?.linkedAt).not.toBeNull();
    await neverMoves();
  });

  it("lets an operator give a project another slug, keeping the old one", async () => {
    const projectId = await project();
    const link = (slug: string) => `
      INSERT INTO org_sites
        (slug, organization_id, project_id, source, created_by, updated_by)
      VALUES ('${slug}', '${ORG}', '${projectId}', 'manual', 'user_1', 'user_1')
    `;
    await run(link("acme"));
    await run("UPDATE org_sites SET project_id = NULL WHERE slug = 'acme'");
    await run(link("shop"));
    expect((await sites.getByProject(projectId))?.slug).toBe("shop");
    await neverMoves();
  });

  it("leaves a slug no project used free to be moved or released", async () => {
    await sites.claimSite({ slug: "free", organizationId: ORG, by: "user_1" });
    await sites.reassignSite({
      slug: "free",
      organizationId: OTHER,
      by: "user_1",
    });
    expect(await sites.releaseSite("free", OTHER)).toBe(true);
    expect(await sites.getBySlug("free")).toBeNull();
  });

  it("a slug reserved with no org can be claimed by nobody until given to one", async () => {
    await run(`
      INSERT INTO org_sites (slug, organization_id, source, created_by, updated_by)
      VALUES ('old', NULL, 'reserved', 'user_1', 'user_1')
      ON CONFLICT (slug) DO NOTHING
    `);
    const claim = { slug: "old", organizationId: OTHER, by: "user_1" };
    await expect(sites.claimSite(claim)).rejects.toThrow();
    await expect(sites.reassignSite(claim)).rejects.toThrow();
    await run(
      `UPDATE org_sites SET organization_id = '${ORG}', source = 'manual' WHERE slug = 'old'`,
    );
    expect(await sites.isOwnedBy("old", ORG)).toBe(true);
  });
});
