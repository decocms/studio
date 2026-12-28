/**
 * `GET /api/_me/organizations` for a user whose membership is larger than one
 * adapter page, through the real app, auth and Postgres.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { sql } from "kysely";
import { auth } from "../../auth";
import { issueStudioToken } from "../../auth/jwt";
import { ORG_CONNECTION_KEY_PURPOSE } from "../../auth/org-held-keys";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import type { StudioDatabase } from "../../database";
import { getSettings, setGlobalSettings } from "../../settings";
import { createApp } from "../app";

const USER = "user_many_orgs";
/** More than the adapter's default page of 500. */
const MEMBERSHIPS = 600;
/** Joined last, so it sits past the first 500 rows in any order. */
const LATE_ORG = "org_joined_last";
const ARCHIVED_ORG = "org_archived";
const NOT_MEMBER_ORG = "org_not_member";

interface Body {
  organizations: Array<{
    id: string;
    slug: string;
    name: string;
    logo: string | null;
  }>;
}

describe("GET /api/_me/organizations with a large membership", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);

    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${USER}, ${USER + "@test.com"}, false, 'Many Orgs', ${now}, ${now})
    `.execute(database.db);

    const ids = Array.from(
      { length: MEMBERSHIPS },
      (_, i) => `org_${String(i).padStart(4, "0")}`,
    );
    const orgs = [...ids, ARCHIVED_ORG, LATE_ORG].map((id) => ({
      id,
      name: `Name ${id}`,
      slug: `slug-${id}`,
      metadata: id === ARCHIVED_ORG ? JSON.stringify({ archived: true }) : null,
      createdAt: now,
    }));
    await database.db
      .insertInto("organization")
      .values([
        ...orgs,
        {
          id: NOT_MEMBER_ORG,
          name: "Not a member",
          slug: "not-member",
          metadata: null,
          createdAt: now,
        },
      ])
      .execute();
    await database.db
      .insertInto("member")
      .values(
        orgs.map((org, i) => ({
          id: `mem_${String(i).padStart(4, "0")}`,
          userId: USER,
          organizationId: org.id,
          role: "member",
          createdAt: now,
        })),
      )
      .execute();
    // Someone else's membership in the org the user is not in.
    await database.db
      .insertInto("member")
      .values({
        id: "mem_other",
        userId: "user_1",
        organizationId: NOT_MEMBER_ORG,
        role: "member",
        createdAt: now,
      })
      .execute();

    app = await createApp({ database, disableNats: true });
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
  });

  const orgBoundToken = (organizationId: string) =>
    issueStudioToken({
      sub: USER,
      metadata: {
        studioUrl: "http://test",
        connectionId: "conn_test",
        organizationId,
      },
      permissions: {},
    });

  const orgBoundApiKey = async (
    organizationId: string,
    metadata: Record<string, unknown> = {},
  ) =>
    (
      await auth.api.createApiKey({
        body: {
          userId: USER,
          name: `bound to ${organizationId}`,
          metadata: { ...metadata, organization: { id: organizationId } },
        },
      })
    ).key;

  const list = async (token: string) => {
    const res = await app.fetch(
      new Request("http://test/api/_me/organizations", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as Body).organizations;
  };

  const status = async (token: string) =>
    (
      await app.fetch(
        new Request("http://test/api/_me/organizations", {
          headers: { Authorization: `Bearer ${token}` },
        }),
      )
    ).status;

  it("returns the bound organization even when it is past the first 500 memberships", async () => {
    expect(await list(await orgBoundToken(LATE_ORG))).toEqual([
      {
        id: LATE_ORG,
        slug: `slug-${LATE_ORG}`,
        name: `Name ${LATE_ORG}`,
        logo: null,
      },
    ]);
  });

  it("returns nothing for a token bound to an organization the user is not in", async () => {
    expect(await list(await orgBoundToken(NOT_MEMBER_ORG))).toEqual([]);
  });

  // An API key's list comes from Better Auth's own `listOrganizations`, still
  // one page, so only the direct lookup finds an org past it.
  it("returns the bound organization for an org-bound API key past the first 500 memberships", async () => {
    expect(
      (await list(await orgBoundApiKey(LATE_ORG))).map((org) => org.id),
    ).toEqual([LATE_ORG]);
  });

  it("refuses an API key bound to an archived organization", async () => {
    expect(await status(await orgBoundApiKey(ARCHIVED_ORG))).toBe(401);
  });

  it("refuses an API key while its owner is out of the organization", async () => {
    const key = await orgBoundApiKey(LATE_ORG);
    const membership = await database.db
      .deleteFrom("member")
      .where("userId", "=", USER)
      .where("organizationId", "=", LATE_ORG)
      .returningAll()
      .executeTakeFirstOrThrow();
    expect(await status(key)).toBe(401);
    // The key of the organization's own connection stays, whoever made it.
    expect(
      await status(
        await orgBoundApiKey(LATE_ORG, { purpose: ORG_CONNECTION_KEY_PURPOSE }),
      ),
    ).toBe(200);

    await database.db
      .insertInto("member")
      .values({
        ...membership,
        createdAt: new Date(membership.createdAt).toISOString(),
      })
      .execute();
    expect(await status(key)).toBe(200);
  });

  it("takes the API key of an admin org's member in an organization they aren't in", async () => {
    const key = await orgBoundApiKey(NOT_MEMBER_ORG);
    expect(await status(key)).toBe(401);
    const settings = getSettings();
    setGlobalSettings({ ...settings, taskBoardAdminOrgIds: [LATE_ORG] });
    try {
      expect(await status(key)).toBe(200);
    } finally {
      setGlobalSettings(settings);
    }
  });

  it("lists every active membership for an unbound sessionless token", async () => {
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue({
      userId: USER,
      scopes: "openid",
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
    } as never);

    const ids = (await list("oauth_access_token")).map((org) => org.id);
    expect(ids).toHaveLength(MEMBERSHIPS + 1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(LATE_ORG);
    expect(ids).toContain("org_0000");
    expect(ids).not.toContain(ARCHIVED_ORG);
    expect(ids).not.toContain(NOT_MEMBER_ORG);
  });
});
