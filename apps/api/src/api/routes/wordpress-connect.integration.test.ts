import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import { Hono } from "hono";
import { sql } from "kysely";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { getSettings, setGlobalSettings } from "../../settings";
import { ConnectionStorage } from "../../storage/connection";
import { PermissionRequestStorage } from "../../storage/permission-requests";
import { WordpressConnectStateStorage } from "../../storage/wordpress-connect-states";
import type { Env } from "../hono-env";
import { WORDPRESS_SELFHOSTED_MCP_URL } from "../../mcp-clients/outbound/service-tokens";
import {
  createWordpressConnectRoutes,
  wordpressConnectionId,
} from "./wordpress-connect";

const ORG = "org_123";
const USER = "user_1";
const OTHER_USER = "user_123";
const DEX = "user_dex";
// A public IP literal: no DNS lookup, and `force` skips the REST check.
const SITE = "https://93.184.216.34";
const PASSWORD = "abcd efgh ijkl mnop qrst uvwx";

describe("connect-wp routes", () => {
  let database: StudioDatabase;
  let connections: ConnectionStorage;
  let states: WordpressConnectStateStorage;
  let app: Hono<Env>;
  const originalSettings = getSettings();
  /** The caller's role in the org, resolved as Studio resolves built-in roles. */
  let role = "owner";

  function setToken(token: string | undefined) {
    setGlobalSettings({
      ...originalSettings,
      publicUrl: "https://studio.example.com",
      wordpressSelfhostedMcpToken: token,
    });
  }

  function ctxFor(userId: string): StudioContext {
    return {
      db: database.db,
      auth: {
        user: { id: userId, email: `${userId}@test.com` },
        method: "session",
      },
      organization: { id: ORG, slug: ORG, name: ORG, role },
      access: new AccessControl(
        userId,
        undefined,
        {
          isApiKeyPrincipal: false,
          hasPermission: async (
            requested: Parameters<BoundAuthClient["hasPermission"]>[0],
          ) =>
            resolveBuiltinRolePermission(
              role,
              requested,
              getCachedBuiltinRoleStatements(),
            ) === "grant",
        } as unknown as BoundAuthClient,
        role,
        "self",
        undefined,
        ORG,
      ),
      storage: {
        connections,
        permissionRequests: new PermissionRequestStorage(database.db),
      },
    } as unknown as StudioContext;
  }

  function appFor(userId: string) {
    const a = new Hono<Env>();
    a.use("*", async (c, next) => {
      c.set("studioContext", ctxFor(userId));
      await next();
    });
    a.route(`/api/${ORG}`, createWordpressConnectRoutes());
    return a;
  }

  async function start(body: object) {
    return app.request(`/api/${ORG}/wordpress/connect`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify(body),
    });
  }

  /** WordPress's redirect after the person approves (or declines). */
  function callback(stateId: string, extra: Record<string, string>, as = app) {
    const query = new URLSearchParams({ state: stateId, ...extra });
    return as.request(`/api/${ORG}/wordpress/callback?${query}`);
  }

  const approval = (password = PASSWORD) => ({
    site_url: SITE,
    user_login: "editor",
    password,
  });

  function resultOf(res: Response): string | null {
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      `https://studio.example.com/connect-wp/${ORG}`,
    );
    return location.searchParams.get("wp");
  }

  async function dexExtras(): Promise<Record<string, string[]>> {
    const row = await database.db
      .selectFrom("organizationRole")
      .select("permission")
      .where("organizationId", "=", ORG)
      .where("role", "=", "bot-extras")
      .executeTakeFirst();
    return row ? JSON.parse(row.permission) : {};
  }

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    connections = new ConnectionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
    );
    states = new WordpressConnectStateStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, ${DEX_EMAIL}, true, 'Dex', ${now}, ${now})
    `.execute(database.db);
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES ('mem_dex', ${ORG}, ${DEX}, 'bot,bot-extras', ${now})
    `.execute(database.db);
    role = "owner";
    setToken("mcp-token");
    app = appFor(USER);
  });

  afterAll(async () => {
    setGlobalSettings(originalSettings);
    await closeTestPgDatabase(database);
  });

  it("starts at WordPress's authorize screen with a state for the site", async () => {
    const res = await start({ siteUrl: `${SITE}/wp-admin/`, force: true });
    expect(res.status).toBe(200);
    const { authorizeUrl } = (await res.json()) as { authorizeUrl: string };
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      `${SITE}/wp-admin/authorize-application.php`,
    );
    const success = new URL(url.searchParams.get("success_url") ?? "");
    expect(success.href).toStartWith(
      `https://studio.example.com/api/${ORG}/wordpress/callback?state=`,
    );
    const state = await states.consume(success.searchParams.get("state") ?? "");
    expect(state).toMatchObject({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
    });
  });

  it("refuses http and says the flow is off without the MCP token", async () => {
    expect((await start({ siteUrl: "http://93.184.216.34" })).status).toBe(400);
    expect(
      (await (
        await start({ siteUrl: "http://93.184.216.34" })
      ).json()) as object,
    ).toEqual({ error: "not_https" });
    expect(
      (await start({ siteUrl: "https://10.0.0.1", force: true })).status,
    ).toBe(400);

    setToken(undefined);
    expect(
      await (await app.request(`/api/${ORG}/wordpress/connect`)).json(),
    ).toEqual({ available: false });
    const res = await start({ siteUrl: SITE, force: true });
    expect(res.status).toBe(503);
  });

  it("creates the org's connection, gives it to Dex, and spends the state", async () => {
    const stateId = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    const res = await callback(stateId, approval());
    expect(resultOf(res)).toBe("connected");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const id = wordpressConnectionId(ORG, SITE);
    const connection = await connections.findById(id, ORG);
    expect(connection).toMatchObject({
      organization_id: ORG,
      created_by: USER,
      title: "WordPress",
      app_name: "wordpress-selfhosted",
      app_id: "deco/wordpress-selfhosted",
      connection_type: "HTTP",
      connection_url: WORDPRESS_SELFHOSTED_MCP_URL,
      connection_token: null,
      configuration_state: {
        siteUrl: SITE,
        username: "editor",
        applicationPassword: PASSWORD,
      },
      configuration_secret_fields: ["applicationPassword"],
      status: "active",
    });

    // The written row holds the password only encrypted, and no token.
    const raw = await database.db
      .selectFrom("connections")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const bytes = JSON.stringify(raw);
    expect(bytes).not.toContain("abcd efgh");
    expect(bytes).not.toContain("mcp-token");

    expect(await dexExtras()).toMatchObject({ [id]: ["*"] });

    // Replaying WordPress's redirect finds nothing.
    expect(resultOf(await callback(stateId, approval("other pass")))).toBe(
      "expired",
    );
    expect(
      (await connections.findById(id, ORG))?.configuration_state,
    ).toMatchObject({ applicationPassword: PASSWORD });
  });

  it("updates the same connection when the site is approved again", async () => {
    for (const password of [PASSWORD, "new password"]) {
      const stateId = await states.create({
        organizationId: ORG,
        userId: USER,
        siteUrl: SITE,
        homeUrl: SITE,
      });
      expect(resultOf(await callback(stateId, approval(password)))).toBe(
        "connected",
      );
    }
    const { items } = await connections.list(ORG);
    const wordpress = items.filter(
      (c) => c.app_name === "wordpress-selfhosted",
    );
    expect(wordpress).toHaveLength(1);
    expect(wordpress[0]?.configuration_state).toMatchObject({
      applicationPassword: "new password",
    });
  });

  it("refuses an expired state, another user's, another site's or a declined one", async () => {
    const past = new Date(Date.now() - 11 * 60_000);
    const expired = await states.create(
      { organizationId: ORG, userId: USER, siteUrl: SITE, homeUrl: SITE },
      past,
    );
    expect(resultOf(await callback(expired, approval()))).toBe("expired");

    const others = await states.create({
      organizationId: ORG,
      userId: OTHER_USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(resultOf(await callback(others, approval()))).toBe("expired");
    // Spent by that attempt: its owner can't use it either.
    expect(
      resultOf(await callback(others, approval(), appFor(OTHER_USER))),
    ).toBe("expired");

    const mismatch = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(
      resultOf(
        await callback(mismatch, {
          ...approval(),
          site_url: "https://93.184.216.35",
        }),
      ),
    ).toBe("site_mismatch");

    const declined = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(
      resultOf(await callback(declined, { rejected: "1", success: "false" })),
    ).toBe("rejected");
    expect(resultOf(await callback(declined, approval()))).toBe("expired");

    expect(resultOf(await callback("unknown", approval()))).toBe("expired");
    expect(
      await connections.findById(wordpressConnectionId(ORG, SITE), ORG),
    ).toBeNull();
  });

  it("connects for a member who may, but only an owner or admin gives it to Dex", async () => {
    role = "guest";
    const refused = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(resultOf(await callback(refused, approval(), appFor(USER)))).toBe(
      "forbidden",
    );
    expect(
      await connections.findById(wordpressConnectionId(ORG, SITE), ORG),
    ).toBeNull();

    role = "user";
    const allowed = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(resultOf(await callback(allowed, approval(), appFor(USER)))).toBe(
      "connected_no_dex",
    );
    expect(
      await connections.findById(wordpressConnectionId(ORG, SITE), ORG),
    ).not.toBeNull();
    expect(await dexExtras()).toEqual({});
  });

  it("replaces a site's credentials only for a member who may update connections", async () => {
    const first = await states.create({
      organizationId: ORG,
      userId: USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(resultOf(await callback(first, approval()))).toBe("connected");

    // `bot` may create connections but not update them.
    role = "bot";
    const second = await states.create({
      organizationId: ORG,
      userId: OTHER_USER,
      siteUrl: SITE,
      homeUrl: SITE,
    });
    expect(
      resultOf(
        await callback(second, approval("intruder"), appFor(OTHER_USER)),
      ),
    ).toBe("forbidden");
    const connection = await connections.findById(
      wordpressConnectionId(ORG, SITE),
      ORG,
    );
    expect(connection?.configuration_state).toMatchObject({
      applicationPassword: PASSWORD,
    });
    expect(connection?.created_by).toBe(USER);
  });
});
