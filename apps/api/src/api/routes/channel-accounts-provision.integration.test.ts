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
import { createApp } from "../app";

const DEX_ID = "user_dex";
const PHONE = "5511999999999";
const EMAIL = `whatsapp.${PHONE}@channels.deco.bot`;

interface Provisioned {
  user_id: string;
  org_id: string;
  org_slug: string;
  created: boolean;
}

describe("provisioning a channel account with no Studio user", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;

  const call = (path: string, body: unknown, init: { bearer?: string } = {}) =>
    app.fetch(
      new Request(`http://test/api/${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${init.bearer ?? "channels-secret"}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  const founder = {
    channel: "whatsapp",
    account_id: PHONE,
    account_name: "Ana Souza",
  };
  const provision = (body: unknown = founder, init?: { bearer?: string }) =>
    call("internal/channel-accounts/provision", body, init);

  const membersOf = (orgId: string) =>
    database.db
      .selectFrom("member")
      .select(["userId", "role"])
      .where("organizationId", "=", orgId)
      .orderBy("role")
      .execute();
  const orgsOf = (userId: string) =>
    database.db
      .selectFrom("member")
      .select("organizationId")
      .where("userId", "=", userId)
      .execute();
  const count = async (table: "user" | "organization" | "channel_accounts") =>
    Number(
      (
        await database.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll().as("n"))
          .executeTakeFirstOrThrow()
      ).n,
    );

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX_ID}, 'dex@deco.bot', true, 'Dex', ${now}, ${now})
    `.execute(database.db);
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
  });

  it("answers nobody without the service's own secret", async () => {
    for (const bearer of ["other-secret", ""]) {
      expect((await provision(founder, { bearer })).status).toBe(401);
    }
    expect(await count("organization")).toBe(0);
  });

  // The schema's cases are in channel-accounts-service.test.ts.
  it("refuses a body the schema rejects, creating nothing", async () => {
    for (const body of [{}, { ...founder, account_id: "T1:U1" }]) {
      expect((await provision(body)).status).toBe(400);
    }
    expect(await count("user")).toBe(1);
  });

  it("makes a provisional owner, one org with Dex as bot, and the mapping", async () => {
    const res = await provision();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Provisioned;
    expect(body.created).toBe(true);
    expect(body.org_slug).toMatch(/^ana-[a-z]+(-[a-z0-9]{4})?$/);

    const user = await database.db
      .selectFrom("user")
      .select(["email", "name"])
      .where("id", "=", body.user_id)
      .executeTakeFirstOrThrow();
    expect(user).toEqual({ email: EMAIL, name: "Ana Souza" });

    // Only the founder's org: no personal org for the provisional user.
    expect(await orgsOf(body.user_id)).toEqual([
      { organizationId: body.org_id },
    ]);
    expect(await membersOf(body.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_ROLE },
      { userId: body.user_id, role: "owner" },
    ]);
    const botRole = await database.db
      .selectFrom("organizationRole")
      .select("role")
      .where("organizationId", "=", body.org_id)
      .execute();
    expect(botRole).toEqual([{ role: BOT_ROLE }]);

    const row = await database.db
      .selectFrom("channel_accounts")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      channel: "whatsapp",
      account_id: PHONE,
      account_name: "Ana Souza",
      user_id: body.user_id,
      organization_id: body.org_id,
    });

    // The existing token route serves the account in its new org.
    const token = await call(`${body.org_id}/internal/channel-accounts/token`, {
      channel: "whatsapp",
      account_id: PHONE,
    });
    expect(token.status).toBe(200);
  });

  it("returns the same mapping again, and puts Dex back if it was removed", async () => {
    const first = (await (await provision()).json()) as Provisioned;
    await database.db
      .deleteFrom("member")
      .where("organizationId", "=", first.org_id)
      .where("userId", "=", DEX_ID)
      .execute();

    const res = await provision({ ...founder, account_name: "Someone else" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...first, created: false });
    expect(await membersOf(first.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_ROLE },
      { userId: first.user_id, role: "owner" },
    ]);
    expect(await count("organization")).toBe(1);
    expect(await count("user")).toBe(2);
  });

  it("makes one org when two calls for the same account race", async () => {
    const results = (await Promise.all(
      [provision(), provision()].map(async (r) => (await r).json()),
    )) as Provisioned[];
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(results[0]?.org_id).toBe(results[1]?.org_id as string);
    expect(await count("organization")).toBe(1);
    expect(await count("channel_accounts")).toBe(1);
  });

  it("finishes what an interrupted call left instead of making another org", async () => {
    const first = (await (await provision()).json()) as Provisioned;
    // As if the call died after the org, before the mapping.
    await database.db.deleteFrom("channel_accounts").execute();

    const again = (await (await provision()).json()) as Provisioned;
    expect(again).toEqual({ ...first, created: true });
    expect(await count("organization")).toBe(1);
  });

  it("leaves an account mapped to a real person as it is", async () => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_real', 'person@example.com', true, 'Person', ${now}, ${now})
    `.execute(database.db);
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES ('org_example', 'Example', 'org_example', ${now})
    `.execute(database.db);
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: PHONE,
        user_id: "user_real",
        organization_id: "org_example",
      })
      .execute();

    const res = await provision();
    expect(await res.json()).toEqual({
      user_id: "user_real",
      org_id: "org_example",
      org_slug: "org_example",
      created: false,
    });
    expect(await membersOf("org_example")).toEqual([]);
  });

  it("creates nothing when this deployment has no verified Dex", async () => {
    await database.db
      .updateTable("user")
      .set({ emailVerified: sql`false` as never })
      .where("id", "=", DEX_ID)
      .execute();
    const res = await provision();
    expect(res.status).toBe(503);
    expect(await count("user")).toBe(1);
    expect(await count("organization")).toBe(0);
  });

  it("won't hand the org to someone who registered the provisional address", async () => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_squatter', ${EMAIL}, false, 'Squatter', ${now}, ${now})
    `.execute(database.db);
    await sql`
      INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
      VALUES ('acc_squatter', 'user_squatter', 'credential', 'user_squatter', 'x', ${now}, ${now})
    `.execute(database.db);

    const res = await provision();
    expect(res.status).toBe(409);
    expect(await count("organization")).toBe(0);
    expect(await count("channel_accounts")).toBe(0);
  });
});
