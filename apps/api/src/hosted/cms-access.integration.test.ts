/**
 * `resolveCmsAccess` against real Postgres: the batched membership, site,
 * role and notice reads, and the access control the CMS gates use.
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
import { AccessControl } from "@/core/access-control";
import { createBoundAuthClient } from "@/core/context-factory";
import type { BetterAuthInstance, StudioContext } from "@/core/studio-context";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import type { StudioDatabase } from "../database";
import { OrganizationNoticeStorage } from "../storage/organization-notices";
import { OrgSiteStorage } from "../storage/org-sites";
import { VirtualMCPStorage } from "../storage/virtual";
import { resolveCmsAccess } from "./cms-access";

const USER = "user_1";
const ORG = "org_1";
const NO_PLAN_ORG = "org_123";
const BLOCKED_ORG = "org_456";
const NOT_MEMBER_ORG = "org_test";

describe("resolveCmsAccess", () => {
  let database: StudioDatabase;
  let sites: OrgSiteStorage;
  let projects: VirtualMCPStorage;
  let planReads: string[];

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
    projects = new VirtualMCPStorage(database.db);
    planReads = [];
  });

  async function member(organizationId: string, role: string) {
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES (${`m_${organizationId}`}, ${organizationId}, ${USER}, ${role}, now())
    `.execute(database.db);
  }

  async function customRole(
    organizationId: string,
    role: string,
    permission: Record<string, string[]>,
  ) {
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission)
      VALUES (${`r_${organizationId}_${role}`}, ${organizationId}, ${role}, ${JSON.stringify(permission)})
    `.execute(database.db);
  }

  async function site(
    slug: string,
    organizationId: string,
    metadata: Record<string, unknown> | null,
  ) {
    const project = await projects.create(organizationId, USER, {
      title: `Project ${slug}`,
      metadata,
      connections: [],
      status: "active",
      pinned: false,
    });
    await sites.claimSite({ slug, organizationId, by: USER });
    await sites.link({
      slug,
      organizationId,
      projectId: project.id!,
      by: USER,
    });
    return project.id!;
  }

  function ctx(
    caller: {
      apiKeyPermissions?: Record<string, string[]>;
      oauthToolScopes?: string[];
    } = {},
  ): StudioContext {
    const apiKey = !!caller.apiKeyPermissions;
    return {
      auth: {
        user: { id: USER },
        ...(apiKey
          ? {
              apiKey: { id: "key_1", name: "key", userId: USER },
              permissions: caller.apiKeyPermissions,
              permissionsOrganizationId: ORG,
            }
          : {}),
      },
      db: database.db,
      // The real bound client: the decisions below (basic usage, the admin
      // bypass, an API key's allowlist, tool scopes) never call Better Auth.
      boundAuth: createBoundAuthClient({
        auth: { api: {} } as unknown as BetterAuthInstance,
        headers: new Headers(),
        permissions: caller.apiKeyPermissions,
        apiKeyId: apiKey ? "key_1" : undefined,
        oauthToolScopes: caller.oauthToolScopes
          ? new Set(caller.oauthToolScopes)
          : undefined,
        organizationId: ORG,
      }),
      access: new AccessControl(USER),
      storage: { orgSites: sites },
    } as unknown as StudioContext;
  }

  const plan = {
    cmsPlan: async (_ctx: StudioContext, organizationId: string) => {
      planReads.push(organizationId);
      return organizationId === NO_PLAN_ORG
        ? ("no" as const)
        : ("yes" as const);
    },
  };

  const ALLOWED = {
    allowed: { read: true, write: true, issueSiteToken: true },
    deny: { read: null, write: null, issueSiteToken: null },
  };

  it("gives a member every operation and the site's project", async () => {
    await member(ORG, "user");
    const p1 = await site("acme", ORG, {
      previewServerUrl: "https://preview.acme.example/path?q=1",
      productionUrl: "https://acme.example",
      fastPreviewInPlace: true,
      blocksV8: true,
      assetStorageConfigId: "fs_1",
    });
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found).toEqual({
      role: "user",
      cmsPlan: "yes",
      blocked: false,
      sites: {
        acme: {
          ...ALLOWED,
          project: {
            id: p1,
            title: "Project acme",
            previewOrigin: "https://preview.acme.example",
            previewServerOrigin: "https://preview.acme.example",
            productionOrigin: "https://acme.example",
            blocksV8: true,
            fastPreviewInPlace: true,
            assetStorageConfigId: "fs_1",
          },
        },
      },
    });
  });

  it("leaves out an organization the caller is not a member of", async () => {
    await member(ORG, "user");
    await site("other", NOT_MEMBER_ORG, null);
    const access = await resolveCmsAccess(ctx(), [ORG, NOT_MEMBER_ORG], plan);
    expect([...access.keys()]).toEqual([ORG]);
  });

  it("answers feature_not_in_plan for a plan without the CMS", async () => {
    await member(NO_PLAN_ORG, "admin");
    await site("noplan", NO_PLAN_ORG, null);
    const found = (await resolveCmsAccess(ctx(), [NO_PLAN_ORG], plan)).get(
      NO_PLAN_ORG,
    );
    expect(found?.cmsPlan).toBe("no");
    expect(found?.sites.noplan?.deny).toEqual({
      read: "feature_not_in_plan",
      write: "feature_not_in_plan",
      issueSiteToken: "feature_not_in_plan",
    });
    expect(found?.sites.noplan?.project).toBeNull();
  });

  it("allows an unknown plan, as the gates fail open", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const found = (
      await resolveCmsAccess(ctx(), [ORG], {
        cmsPlan: async () => "unknown",
      })
    ).get(ORG);
    expect(found?.sites.acme?.allowed.write).toBe(true);
  });

  it("refuses a blocked organization's writes and keeps its reads", async () => {
    await member(BLOCKED_ORG, "owner");
    await site("blocked", BLOCKED_ORG, null);
    await new OrganizationNoticeStorage(database.db).setActive({
      organizationId: BLOCKED_ORG,
      notice: { severity: "block", title: "Blocked", message: "Pay" },
      by: USER,
    });
    const found = (await resolveCmsAccess(ctx(), [BLOCKED_ORG], plan)).get(
      BLOCKED_ORG,
    );
    expect(found?.blocked).toBe(true);
    expect(found?.sites.blocked?.deny).toEqual({
      read: null,
      write: "org_blocked",
      issueSiteToken: "org_blocked",
    });
  });

  it("reads no plan for an organization without a site", async () => {
    await member(ORG, "user");
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.cmsPlan).toBe("unknown");
    expect(found?.sites).toEqual({});
    expect(planReads).toEqual([]);
  });

  it("refuses a role scoped to other projects, and hides the project", async () => {
    await member(ORG, "editor");
    await site("acme", ORG, { previewServerUrl: "https://preview.example" });
    await customRole(ORG, "editor", { projects: ["prj_other"] });
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.sites.acme).toEqual({
      allowed: { read: false, write: false, issueSiteToken: false },
      deny: {
        read: "project_not_allowed",
        write: "project_not_allowed",
        issueSiteToken: "project_not_allowed",
      },
      project: null,
    });
  });

  it("keeps a deny entry of one role when another role grants every project", async () => {
    await member(ORG, "editor,viewer");
    const p1 = await site("acme", ORG, null);
    await customRole(ORG, "editor", { projects: ["*", `!${p1}`] });
    await customRole(ORG, "viewer", { projects: ["*", `!${p1}`, "prj_x"] });
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.sites.acme?.deny.read).toBe("project_not_allowed");
  });

  it("admits a role whose scope lists the site's project", async () => {
    await member(ORG, "editor");
    const p1 = await site("acme", ORG, null);
    await customRole(ORG, "editor", { projects: [p1] });
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.sites.acme).toMatchObject(ALLOWED);
  });

  it("leaves an admin unscoped whatever a custom role says", async () => {
    await member(ORG, "admin,editor");
    await site("acme", ORG, null);
    await customRole(ORG, "editor", { projects: [] });
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.sites.acme).toMatchObject(ALLOWED);
  });

  it("bounds an API key by its allowlist, not its owner's role", async () => {
    await member(ORG, "owner");
    await site("acme", ORG, null);
    const found = (
      await resolveCmsAccess(
        ctx({ apiKeyPermissions: { self: ["CMS_READ"] } }),
        [ORG],
        plan,
      )
    ).get(ORG);
    expect(found?.sites.acme?.deny).toEqual({
      read: null,
      write: "forbidden",
      issueSiteToken: "forbidden",
    });
  });

  it("bounds an OAuth token by its tool scopes", async () => {
    await member(ORG, "owner");
    await site("acme", ORG, null);
    const found = (
      await resolveCmsAccess(
        ctx({ oauthToolScopes: ["CMS_READ", "CMS_WRITE"] }),
        [ORG],
        plan,
      )
    ).get(ORG);
    expect(found?.sites.acme?.deny).toEqual({
      read: null,
      write: null,
      issueSiteToken: "forbidden",
    });
  });

  it("answers only the asked site", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    await site("beta", ORG, null);
    const found = (
      await resolveCmsAccess(ctx(), [ORG], { ...plan, site: "beta" })
    ).get(ORG);
    expect(Object.keys(found?.sites ?? {})).toEqual(["beta"]);
  });

  it("does not hand out another organization's project linked by id", async () => {
    await member(ORG, "user");
    const foreign = await projects.create(NOT_MEMBER_ORG, USER, {
      title: "Foreign",
      metadata: { previewServerUrl: "https://foreign.example" },
      connections: [],
      status: "active",
      pinned: false,
    });
    await sites.claimSite({ slug: "acme", organizationId: ORG, by: USER });
    await sql`UPDATE org_sites SET project_id = ${foreign.id!} WHERE slug = 'acme'`.execute(
      database.db,
    );
    const found = (await resolveCmsAccess(ctx(), [ORG], plan)).get(ORG);
    expect(found?.sites.acme?.allowed.read).toBe(true);
    expect(found?.sites.acme?.project).toBeNull();
  });
});
