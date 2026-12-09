process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");
process.env.CHANNELS_SERVICE_TOKEN = "channels-secret";
process.env.CHANNELS_SERVICE_URL = "https://channels.example";

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { sql } from "kysely";
import { BOT_ROLE } from "@decocms/shared/auth/roles";
import { auth } from "../../auth";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { ChannelAccountStorage } from "../../storage/channel-accounts";
import { createApp } from "../app";

const DEX_ID = "user_dex";
const FOUNDER = "user_founder";
const STRANGER = "user_stranger";
const PHONE = "5511999999999";
const ACCOUNT = { channel: "whatsapp", accountId: PHONE };

interface Provisioned {
  user_id: string;
  org_id: string;
  org_slug: string;
}

describe("a connect link for an org Studio provisioned for a channel account", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let accounts: ChannelAccountStorage;
  /** Who the browser session belongs to; requests send a cookie to use it. */
  let signedIn: string | null = null;

  const service = (path: string, body: unknown) =>
    app.fetch(
      new Request(`http://test/api/${path}`, {
        method: "POST",
        headers: {
          authorization: "Bearer channels-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  const provision = async () => {
    const res = await service("internal/channel-accounts/provision", {
      channel: "whatsapp",
      account_id: PHONE,
      account_name: "Ana Souza",
    });
    return (await res.json()) as Provisioned;
  };
  const openClaim = async (
    orgId: string,
    over: Record<string, string> = {},
  ) => {
    const res = await service(`${orgId}/internal/channel-accounts/claims`, {
      channel: "whatsapp",
      account_id: PHONE,
      account_name: "Ana Souza",
      return_url: "https://channels.example/connected",
      ...over,
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  };
  const accept = (claimId: string, org: string, cookie = true) =>
    app.fetch(
      new Request(`http://test/api/_me/channel-claims/${claimId}/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie: "test-session=1" } : {}),
        },
        body: JSON.stringify({ org }),
      }),
    );

  const membersOf = (orgId: string) =>
    database.db
      .selectFrom("member")
      .select(["userId", "role"])
      .where("organizationId", "=", orgId)
      .orderBy("role")
      .orderBy("userId")
      .execute();
  const userExists = async (id: string) => {
    const row = await database.db
      .selectFrom("user")
      .select("id")
      .where("id", "=", id)
      .executeTakeFirst();
    return !!row;
  };
  const unspent = async (orgId: string, claimId: string) =>
    !!(await accounts.getClaim(orgId, claimId));

  /** What a provisional user holds in its org besides Better Auth's seed. */
  async function seedOrgData(p: Provisioned) {
    const now = new Date().toISOString();
    // A foreign key to the user that cascades on delete.
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_takeover_example",
        organization_id: p.org_id,
        created_by: p.user_id,
        title: "Example",
        connection_type: "HTTP",
        connection_url: "https://example.com/mcp",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
    // An author column with no foreign key.
    await sql`
      INSERT INTO ai_provider_keys (id, organization_id, provider_id, label, encrypted_api_key, created_by)
      VALUES ('aik_takeover_example', ${p.org_id}, 'deco', 'Example', 'x', ${p.user_id})
    `.execute(database.db);
  }

  const insertUser = (id: string, email: string) =>
    sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${id}, ${email}, true, ${id}, ${new Date().toISOString()}, ${new Date().toISOString()})
    `.execute(database.db);

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    accounts = new ChannelAccountStorage(database.db);
    signedIn = null;
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    const session = async ({ headers }: { headers: Headers }) => {
      if (!signedIn || !headers.get("cookie")) return null;
      const user = await database.db
        .selectFrom("user")
        .select(["id", "email", "name", "emailVerified"])
        .where("id", "=", signedIn)
        .executeTakeFirstOrThrow();
      return {
        user: { ...user, emailVerified: !!user.emailVerified },
        session: { activeOrganizationId: null },
      };
    };
    vi.spyOn(auth.api, "getSession").mockImplementation(session as never);
    await insertUser(DEX_ID, "dex@deco.bot");
    await insertUser(FOUNDER, "founder@example.com");
    await insertUser(STRANGER, "stranger@example.com");
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES ('org_example', 'Example', 'org_example', ${new Date().toISOString()})
    `.execute(database.db);
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
  });

  it("makes the person who opens it the owner and removes the provisional user", async () => {
    const p = await provision();
    await seedOrgData(p);
    const connectionsBefore = await database.db
      .selectFrom("connections")
      .select("id")
      .where("organization_id", "=", p.org_id)
      .orderBy("id")
      .execute();
    const { rows: keysBefore } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id} ORDER BY id
    `.execute(database.db);

    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const res = await accept(claimId, p.org_slug);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organization: { id: p.org_id, slug: p.org_slug },
    });

    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    expect(await userExists(p.user_id)).toBe(false);
    expect(await accounts.get(ACCOUNT)).toMatchObject({
      userId: FOUNDER,
      organizationId: p.org_id,
    });

    // What the org had is still there, now the founder's.
    const connectionsAfter = await database.db
      .selectFrom("connections")
      .select(["id", "created_by"])
      .where("organization_id", "=", p.org_id)
      .orderBy("id")
      .execute();
    expect(connectionsAfter.map((c) => c.id)).toEqual(
      connectionsBefore.map((c) => c.id),
    );
    expect(connectionsAfter.map((c) => c.id)).toContain(
      "conn_takeover_example",
    );
    expect(connectionsAfter.every((c) => c.created_by === FOUNDER)).toBe(true);
    const key = await database.db
      .selectFrom("ai_provider_keys")
      .select("created_by")
      .where("id", "=", "aik_takeover_example")
      .executeTakeFirstOrThrow();
    expect(key.created_by).toBe(FOUNDER);
    // The self connection's API key keeps working, as the founder.
    const { rows: keysAfter } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${FOUNDER} ORDER BY id
    `.execute(database.db);
    expect(keysAfter).toEqual(keysBefore);
  });

  it("can't be spent twice, and a later link no longer hands the org over", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    expect((await accept(claimId, p.org_slug)).status).toBe(200);
    expect((await accept(claimId, p.org_slug)).status).toBe(409);

    // The account is the founder's now: someone else's fresh link is refused.
    const next = await openClaim(p.org_id);
    signedIn = STRANGER;
    expect((await accept(next, p.org_slug)).status).toBe(403);
    expect(await unspent(p.org_id, next)).toBe(true);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
  });

  it("only enters the org the claim was opened in", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    // Another org in the URL: the claim isn't found there.
    expect((await accept(claimId, "org_example")).status).toBe(409);
    expect(await unspent(p.org_id, claimId)).toBe(true);

    // A claim opened in another org doesn't reach the provisioned one.
    const elsewhere = await openClaim("org_example");
    expect((await accept(elsewhere, "org_example")).status).toBe(403);
    expect(await unspent("org_example", elsewhere)).toBe(true);
    expect(await membersOf("org_example")).toEqual([]);
    expect(await userExists(p.user_id)).toBe(true);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: p.user_id });
  });

  it("leaves an account mapped to a real person, and their org, alone", async () => {
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: PHONE,
        user_id: STRANGER,
        organization_id: "org_example",
      })
      .execute();
    const claimId = await openClaim("org_example");
    signedIn = FOUNDER;
    expect((await accept(claimId, "org_example")).status).toBe(403);
    expect(await unspent("org_example", claimId)).toBe(true);
    expect(await membersOf("org_example")).toEqual([]);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: STRANGER });
  });

  it("refuses a link bound to another email, and a request with no session", async () => {
    const p = await provision();
    const bound = await openClaim(p.org_id, {
      account_email: "someone@example.com",
    });
    signedIn = FOUNDER;
    expect((await accept(bound, p.org_slug)).status).toBe(403);
    expect((await accept(bound, p.org_slug, false)).status).toBe(401);
    expect(await unspent(p.org_id, bound)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
  });

  it("promotes a member who spends the claim the usual way", async () => {
    const p = await provision();
    await database.db
      .insertInto("member")
      .values({
        id: "mem_takeover_founder",
        userId: FOUNDER,
        organizationId: p.org_id,
        role: "user",
        createdAt: new Date().toISOString(),
      })
      .execute();
    const claimId = await openClaim(p.org_id);

    const connected = await accounts.connect(p.org_id, claimId, FOUNDER);
    expect(connected?.tookOver).toBe(true);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    expect(await userExists(p.user_id)).toBe(false);
  });
});
