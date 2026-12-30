/**
 * `issueAppToken` against real Postgres: the editor's permissions per site
 * from the CMS gates and the credential's own grants, and the token's claims
 * and signature as the editor checks them.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { sql } from "kysely";
import { createLocalJWKSet, jwtVerify } from "jose";
import { ANALYTICS_APP, EDITOR_APP } from "@decocms/shared/app-catalog";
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
import { KyselyKVStorage } from "../storage/kv";
import { OrgSiteStorage } from "../storage/org-sites";
import { VirtualMCPStorage } from "../storage/virtual";
import { getSettings, setGlobalSettings } from "@/settings";
import { issueAppToken } from "./app-token";
import type { AppSigner } from "./app-token-key";

const USER = "user_1";
const ORG = "org_1";
const NO_PLAN_ORG = "org_123";
const BLOCKED_ORG = "org_456";
const NOT_MEMBER_ORG = "org_test";
const BASE = "https://studio.example";

const ALL = [
  "editor:site.read",
  "editor:draft.write",
  "editor:site.publish",
  "editor:release.rollback",
  "editor:settings.write",
];

/** What every member holds (basic usage): read and drafts. */
const MEMBER = ["editor:site.read", "editor:draft.write"];

const pair = generateKeyPairSync("ed25519");
const KID = "kid_1";
/** Stands in for Better Auth's jwt plugin key (app-token-key.test.ts covers the real one). */
const signer: AppSigner = async () => ({
  kid: KID,
  privateKey: pair.privateKey as unknown as CryptoKey,
});
const publicJwk = {
  ...pair.publicKey.export({ format: "jwk" }),
  kid: KID,
  alg: "EdDSA",
};

describe("issueAppToken", () => {
  let database: StudioDatabase;
  let sites: OrgSiteStorage;
  let projects: VirtualMCPStorage;
  let ssoEnforced: Set<string>;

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
    ssoEnforced = new Set();
  });

  async function orgSlug(id: string) {
    const row = await database.db
      .selectFrom("organization")
      .select("slug")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return row.slug;
  }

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
      method?: "mcpOAuth" | "apiKey" | "session" | "studioJwt";
      apiKeyPermissions?: Record<string, string[]>;
      apiKeyOrg?: string;
      oauthToolScopes?: string[];
      expiresAt?: Date;
      oauthClientId?: string;
      boundThreadId?: string;
    } = {},
  ): StudioContext {
    const apiKey = !!caller.apiKeyPermissions;
    return {
      baseUrl: `${BASE}/`,
      auth: {
        user: { id: USER },
        method: caller.method ?? (apiKey ? "apiKey" : "mcpOAuth"),
        ...(caller.expiresAt ? { credentialExpiresAt: caller.expiresAt } : {}),
        ...(caller.oauthClientId
          ? { oauthClientId: caller.oauthClientId }
          : {}),
        ...(caller.boundThreadId
          ? { boundThreadId: caller.boundThreadId }
          : {}),
        ...(apiKey
          ? {
              apiKey: { id: "key_1", name: "key", userId: USER },
              permissions: caller.apiKeyPermissions,
              permissionsOrganizationId: caller.apiKeyOrg ?? ORG,
              tokenOrganizationId: caller.apiKeyOrg ?? ORG,
            }
          : {}),
      },
      db: database.db,
      boundAuth: createBoundAuthClient({
        auth: { api: {} } as unknown as BetterAuthInstance,
        headers: new Headers(),
        permissions: caller.apiKeyPermissions,
        apiKeyId: apiKey ? "key_1" : undefined,
        oauthToolScopes: caller.oauthToolScopes
          ? new Set(caller.oauthToolScopes)
          : undefined,
        organizationId: ORG,
        // Custom roles' statements are read from the database, as for a session.
        db: database.db,
      }),
      access: new AccessControl(USER),
      storage: {
        orgSites: sites,
        virtualMcps: projects,
        kv: new KyselyKVStorage(database.db),
        orgSsoConfig: {
          getByOrgId: async (id: string) =>
            ssoEnforced.has(id) ? { enforced: true } : null,
        },
        orgSsoSessions: { isValid: async () => false },
      },
    } as unknown as StudioContext;
  }

  const cmsPlan = async (_ctx: StudioContext, organizationId: string) =>
    organizationId === NO_PLAN_ORG ? ("no" as const) : ("yes" as const);

  async function issue(
    c: StudioContext,
    org: string,
    extra: {
      site?: string;
      allowSession?: boolean;
      now?: number;
      truncate?: boolean;
      settings?: "always" | "single-site";
      issuer?: string | null;
    } = {},
  ) {
    return issueAppToken(c, EDITOR_APP, {
      org: await orgSlug(org),
      signer,
      cmsPlan,
      ...extra,
    });
  }

  it("gives a member read and draft permissions, signed for deco:editor", async () => {
    await member(ORG, "user");
    const p1 = await site("acme", ORG, {
      previewServerUrl: "https://user:pw@preview.acme.example/p?q=1",
      productionUrl: "https://acme.example/x",
      fastPreviewInPlace: true,
    });
    const result = await issue(ctx(), ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    const key = { kid: KID, publicJwk };
    const { payload, protectedHeader } = await jwtVerify(
      result.token,
      createLocalJWKSet({ keys: [key.publicJwk] }),
      {
        issuer: BASE,
        audience: "deco:editor",
        typ: "at+jwt",
        algorithms: ["EdDSA"],
      },
    );
    expect(protectedHeader.kid).toBe(key.kid);
    expect(payload.sub).toBe(USER);
    expect(payload.org).toEqual({ id: ORG, slug: await orgSlug(ORG) });
    expect(payload.cred).toBe("mcpOAuth");
    expect(payload.sites).toEqual({
      acme: {
        projectId: p1,
        perms: MEMBER,
        settings: {
          previewServerUrl: "https://preview.acme.example",
          productionUrl: "https://acme.example",
          fastPreviewInPlace: true,
        },
      },
    });
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(typeof payload.jti).toBe("string");
  });

  it("gives owners and admins every permission (publish, rollback, settings)", async () => {
    for (const role of ["owner", "admin"]) {
      await resetTestPgDatabase(database);
      await seedCommonTestPgFixtures(database);
      await member(ORG, role);
      await site("acme", ORG, null);
      const result = await issue(ctx(), ORG);
      if (!("token" in result)) throw new Error(JSON.stringify(result));
      expect(result.claims.sites.acme?.perms).toEqual(ALL);
    }
  });

  it("gives a custom role what it lists beyond basic usage (publish), and no more", async () => {
    await member(ORG, "publisher");
    await customRole(ORG, "publisher", {
      self: ["CMS_READ", "CMS_WRITE", "editor:site.publish"],
    });
    await site("acme", ORG, null);
    const result = await issue(ctx(), ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites.acme?.perms).toEqual([
      ...MEMBER,
      "editor:site.publish",
    ]);
  });

  it("gives an agent-run API key exactly its allowlist (no clamp; Gimenes, 2026-12-05)", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(
      ctx({
        apiKeyPermissions: { self: ["CMS_READ", "CMS_WRITE", ...ALL] },
        boundThreadId: "thread_1",
      }),
      ORG,
    );
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites.acme?.perms).toEqual(ALL);
  });

  it("names the OAuth client (azp, client_id) of an MCP OAuth token", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(ctx({ oauthClientId: "client_cli" }), ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims).toMatchObject({
      azp: "client_cli",
      client_id: "client_cli",
    });
    const key = await issue(
      ctx({ apiKeyPermissions: { self: ["CMS_READ", ...ALL] } }),
      ORG,
    );
    if (!("token" in key)) throw new Error(JSON.stringify(key));
    expect(key.claims.azp).toBeUndefined();
  });

  it("takes iss from the configured public URL, never the request, and issues nothing without one", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(ctx(), ORG, {
      issuer: "https://studio.decocms.com",
    });
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.iss).toBe("https://studio.decocms.com");
    expect(await issue(ctx(), ORG, { issuer: null })).toMatchObject({
      status: 503,
      code: "app_tokens_unconfigured",
    });
  });

  it("the proxy's tokens carry settings only when they name one site", async () => {
    await member(ORG, "user");
    await site("acme", ORG, {
      previewServerUrl: "https://preview.acme.example",
    });
    const one = await issue(ctx(), ORG, { settings: "single-site" });
    if (!("token" in one)) throw new Error(JSON.stringify(one));
    expect(one.claims.sites.acme?.settings?.previewServerUrl).toBe(
      "https://preview.acme.example",
    );
    await site("beta", ORG, {
      previewServerUrl: "https://preview.beta.example",
    });
    const two = await issue(ctx(), ORG, { settings: "single-site" });
    if (!("token" in two)) throw new Error(JSON.stringify(two));
    expect(two.claims.sites.acme?.settings).toBeUndefined();
    expect(two.claims.sites.beta?.settings).toBeUndefined();
  });

  it("over 100 sites: 422 too_many_sites, or with truncate the first 100 and sitesTruncated", async () => {
    await member(ORG, "user");
    await customRole(ORG, "user", { self: [] });
    for (let i = 0; i < 101; i++) {
      const slug = `s${String(i).padStart(3, "0")}`;
      await sites.claimSite({ slug, organizationId: ORG, by: USER });
    }
    expect(await issue(ctx(), ORG)).toMatchObject({
      status: 422,
      code: "too_many_sites",
    });
    const cut = await issue(ctx(), ORG, { truncate: true });
    if (!("token" in cut)) throw new Error(JSON.stringify(cut));
    expect(Object.keys(cut.claims.sites)).toHaveLength(100);
    expect(cut.claims.sitesTruncated).toBe(true);
    // One site is always answerable.
    const single = await issue(ctx(), ORG, { site: "s100" });
    expect("token" in single && Object.keys(single.claims.sites)).toEqual([
      "s100",
    ]);
  });

  it("never outlives the credential", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const now = Date.parse("2030-01-01T00:00:00Z");
    const result = await issue(
      ctx({ expiresAt: new Date(now + 60_000) }),
      ORG,
      { now },
    );
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.exp).toBe(now / 1000 + 60);
    const expired = await issue(ctx({ expiresAt: new Date(now) }), ORG, {
      now,
    });
    expect(expired).toMatchObject({ status: 401 });
  });

  it("leaves out a site outside the role's project scope (deny entries too)", async () => {
    await member(ORG, "scoped");
    const p1 = await site("acme", ORG, null);
    await site("beta", ORG, null);
    await customRole(ORG, "scoped", {
      self: [],
      projects: ["*", `!${p1}`],
    });
    const result = await issue(ctx(), ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(Object.keys(result.claims.sites)).toEqual(["beta"]);
  });

  it("gives an API key only what its allowlist lists", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(
      ctx({
        apiKeyPermissions: {
          self: [
            "CMS_READ",
            "CMS_WRITE",
            "editor:site.read",
            "editor:draft.write",
          ],
        },
      }),
      ORG,
    );
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.cred).toBe("apiKey");
    expect(result.claims.sites.acme?.perms).toEqual([
      "editor:site.read",
      "editor:draft.write",
    ]);
  });

  it("gives an API key nothing without the CMS gate's own key", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(ctx({ apiKeyPermissions: { self: ALL } }), ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites).toEqual({});
  });

  it("refuses an API key bound to another organization", async () => {
    await member(ORG, "user");
    await member(BLOCKED_ORG, "user");
    await site("blocked", BLOCKED_ORG, null);
    const result = await issue(
      ctx({ apiKeyPermissions: { self: ["CMS_READ"] }, apiKeyOrg: ORG }),
      BLOCKED_ORG,
    );
    expect(result).toMatchObject({ status: 404, code: "org_not_found" });
  });

  it("follows an OAuth token's tool scopes", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    const result = await issue(
      ctx({ oauthToolScopes: ["CMS_READ", "editor:site.read"] }),
      ORG,
    );
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites.acme?.perms).toEqual(["editor:site.read"]);
  });

  it("keeps only reads in a blocked organization", async () => {
    await member(BLOCKED_ORG, "admin");
    await site("blocked", BLOCKED_ORG, null);
    await new OrganizationNoticeStorage(database.db).setActive({
      organizationId: BLOCKED_ORG,
      notice: { severity: "block", title: "Blocked", message: "Pay" },
      by: USER,
    });
    const result = await issue(ctx(), BLOCKED_ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites.blocked?.perms).toEqual(["editor:site.read"]);
  });

  it("names no site when the plan has no CMS", async () => {
    await member(NO_PLAN_ORG, "admin");
    await site("noplan", NO_PLAN_ORG, null);
    const result = await issue(ctx(), NO_PLAN_ORG);
    if (!("token" in result)) throw new Error(JSON.stringify(result));
    expect(result.claims.sites).toEqual({});
  });

  it("answers 404 for an organization the caller is not a member of", async () => {
    await site("other", NOT_MEMBER_ORG, null);
    expect(await issue(ctx(), NOT_MEMBER_ORG)).toMatchObject({ status: 404 });
  });

  it("answers 404 for an organization whose SSO the caller has not done", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    ssoEnforced.add(ORG);
    expect(await issue(ctx(), ORG)).toMatchObject({ status: 404 });
  });

  it("names only the asked site, and 404 for a site it cannot read", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    await site("beta", ORG, null);
    const one = await issue(ctx(), ORG, { site: "beta" });
    if (!("token" in one)) throw new Error(JSON.stringify(one));
    expect(Object.keys(one.claims.sites)).toEqual(["beta"]);
    expect(await issue(ctx(), ORG, { site: "nope" })).toMatchObject({
      status: 404,
      code: "site_not_found",
    });
    expect(await issue(ctx(), ORG, { site: "ACME" })).toMatchObject({
      status: 404,
    });
  });

  it("refuses a Studio JWT and, off the proxy, a session", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    expect(await issue(ctx({ method: "studioJwt" }), ORG)).toMatchObject({
      status: 403,
    });
    expect(await issue(ctx({ method: "session" }), ORG)).toMatchObject({
      status: 403,
    });
    const proxied = await issue(ctx({ method: "session" }), ORG, {
      allowSession: true,
    });
    expect("token" in proxied && proxied.claims.cred).toBe("session");
  });

  it("answers 503 when Better Auth's key cannot be read", async () => {
    await member(ORG, "user");
    await site("acme", ORG, null);
    for (const broken of [
      async () => null,
      async () => Promise.reject(new Error("decrypt failed")),
    ]) {
      const result = await issueAppToken(ctx(), EDITOR_APP, {
        org: await orgSlug(ORG),
        signer: broken,
        cmsPlan,
      });
      expect(result).toMatchObject({ status: 503 });
    }
  });

  describe("the analytics app", () => {
    const original = getSettings();
    const enable = (analyticsKeyPairsEnabled: boolean) =>
      setGlobalSettings({ ...original, analyticsKeyPairsEnabled });
    beforeEach(() => enable(true));
    afterEach(() => setGlobalSettings(original));

    const issueAnalytics = async (role: string, siteSlug?: string) => {
      await member(ORG, role);
      return issueAppToken(ctx(), ANALYTICS_APP, {
        org: await orgSlug(ORG),
        site: siteSlug,
        signer,
        cmsPlan,
      });
    };
    const registered = {
      decoAnalytics: { id: "d-acme-1a2b3c4d", key: "dq_x" },
    };

    it("gives a member read and an owner write, with the site's analytics id", async () => {
      const projectId = await site("acme", ORG, registered);
      for (const [role, perms] of [
        ["user", ["analytics:settings.read"]],
        ["owner", ["analytics:settings.read", "analytics:settings.write"]],
      ] as const) {
        await sql`DELETE FROM member`.execute(database.db);
        const result = await issueAnalytics(role, "acme");
        if (!("token" in result)) throw new Error(JSON.stringify(result));
        expect(result.claims).toMatchObject({
          aud: "deco:analytics",
          sub: USER,
        });
        expect(result.claims.exp - result.claims.iat).toBe(300);
        expect(result.claims.sites).toEqual({
          acme: {
            projectId,
            perms: [...perms],
            analyticsSiteId: "acme",
          },
        });
      }
    });

    it("issues none while the switch is off, and the editor's token still works", async () => {
      enable(false);
      await site("acme", ORG, null);
      expect(await issueAnalytics("owner", "acme")).toEqual({
        status: 503,
        error: expect.any(String),
        code: "key_pairs_disabled",
      });
      await sql`DELETE FROM member`.execute(database.db);
      expect(await issueAnalytics("owner", "other")).toMatchObject({
        code: "site_not_found",
      });
      const editor = await issueAppToken(ctx(), EDITOR_APP, {
        org: await orgSlug(ORG),
        site: "acme",
        signer,
        cmsPlan,
      });
      expect(editor).toHaveProperty("token");
    });

    it("keeps the id of a site registered by its domain while the switch is off", async () => {
      enable(false);
      await site("acme", ORG, registered);
      const off = await issueAnalytics("owner", "acme");
      if (!("token" in off)) throw new Error(JSON.stringify(off));
      expect(off.claims.sites.acme?.analyticsSiteId).toBe("d-acme-1a2b3c4d");

      // Not an id ANALYTICS_INSTALL writes.
      await sql`DELETE FROM member`.execute(database.db);
      await site("shop", ORG, { decoAnalytics: { id: "s7", key: "dq_x" } });
      expect(await issueAnalytics("owner", "shop")).toMatchObject({
        status: 503,
        code: "key_pairs_disabled",
      });
    });

    it("refuses without a site, and when the id isn't proven", async () => {
      await site("s7", ORG, null);
      expect(await issueAnalytics("owner")).toMatchObject({
        status: 422,
        code: "site_required",
      });
      await sql`DELETE FROM member`.execute(database.db);
      expect(await issueAnalytics("owner", "s7")).toMatchObject({
        status: 409,
        code: "analytics_site_unproven",
      });
    });
  });
});
