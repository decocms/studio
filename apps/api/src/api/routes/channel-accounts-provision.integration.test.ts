process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");
process.env.CHANNELS_SERVICE_TOKEN = "channels-secret";
process.env.CHANNELS_SERVICE_URL = "https://channels.example";

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { auth, authOrganizationApi } from "../../auth";
import { createBoundAuthClient } from "../../core/context-factory";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { OrgFs } from "../../file-storage/org-fs";
import { DevObjectStorage } from "../../object-storage/dev-object-storage";
import { getSettings, setGlobalSettings } from "../../settings";
import { ChannelsStorage } from "../../storage/channels";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import { UserStorage } from "../../storage/user";
import { BOT_ROLE_TOOLS } from "@decocms/shared/tools/registry-metadata";
import {
  DM_CUTOVER_PENDING,
  DM_SOURCE_CONNECTION_ENV,
  dmInstructions,
  dmThreadId,
  setDmCutoverForTest,
  triggerStartsAt,
} from "../../tools/channel-accounts/dm-channel";
import {
  dmFoundersOf,
  provisionDmFounders,
} from "../../tools/channel-accounts/dm-provision";
import {
  DexUserMissingError,
  type ProvisionChannelAccountInput,
  provisionChannelAccount,
} from "../../tools/channel-accounts/provision";
import {
  CHANNELS_ACTION_SEND,
  CHANNELS_CONVERSATION_LIST,
} from "../../tools/channels";
import {
  eventReadSource,
  forgetOpenedShareKeys,
} from "../../tools/channels/virtual";
import { ensureBotExtrasRole, FOUNDER_DEX_TOOLS } from "../../auth/bot-role";
import { selfToolGrantsFor } from "../../harnesses/org-mcp-grants";
import { dispatcherAuthority } from "../../harnesses/sandbox-dispatch-client";
import {
  resolveRunScopedToolNames,
  resolveThreadToolNames,
} from "../../tools/task-board/task-run-context";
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
    setDmCutoverForTest(null);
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
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: body.user_id, role: "owner" },
    ]);
    const botRole = await database.db
      .selectFrom("organizationRole")
      .select(["role", "permission"])
      .where("organizationId", "=", body.org_id)
      .execute();
    expect(botRole).toEqual([
      {
        role: BOT_EXTRAS_ROLE,
        permission: JSON.stringify({ self: [...FOUNDER_DEX_TOOLS].sort() }),
      },
    ]);
    const alerts = await database.db
      .selectFrom("automations")
      .select("active")
      .where("organization_id", "=", body.org_id)
      .where("system_key", "=", "dex_alerts")
      .execute();
    expect(alerts).toEqual([{ active: true }]);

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
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: first.user_id, role: "owner" },
    ]);
    expect(await count("organization")).toBe(1);
    expect(await count("user")).toBe(2);
  });

  describe("Dex's bot-extras tools", () => {
    const extras = (orgId: string) =>
      database.db
        .selectFrom("organizationRole")
        .select("permission")
        .where("organizationId", "=", orgId)
        .where("role", "=", BOT_EXTRAS_ROLE)
        .execute();
    const granted = [
      { permission: JSON.stringify({ self: [...FOUNDER_DEX_TOOLS] }) },
    ];

    it("stay removed on later calls, with the org's other grants kept", async () => {
      const first = (await (await provision()).json()) as Provisioned;
      expect(await extras(first.org_id)).toEqual(granted);

      for (const edited of [
        {
          conn_granted: ["*"],
          self: ["CHANGE_REQUEST_OPEN", "MONITORING_STATS"],
        },
        { conn_granted: ["*"] },
        {},
      ]) {
        const permission = JSON.stringify(edited);
        await database.db
          .updateTable("organizationRole")
          .set({ permission })
          .where("organizationId", "=", first.org_id)
          .where("role", "=", BOT_EXTRAS_ROLE)
          .execute();
        await provision();
        expect(await extras(first.org_id)).toEqual([{ permission }]);

        // Nor when the account was disconnected and is mapped again.
        await database.db.deleteFrom("channel_accounts").execute();
        const again = (await (await provision()).json()) as Provisioned;
        expect(again).toEqual({ ...first, created: true });
        expect(await extras(first.org_id)).toEqual([{ permission }]);
      }
    });

    it("come with the role when an interrupted call left the org without it", async () => {
      const first = (await (await provision()).json()) as Provisioned;
      // As if the call died before Dex joined the org it had just made.
      await database.db.deleteFrom("channel_accounts").execute();
      await database.db
        .deleteFrom("member")
        .where("organizationId", "=", first.org_id)
        .where("userId", "=", DEX_ID)
        .execute();
      await database.db
        .deleteFrom("organizationRole")
        .where("organizationId", "=", first.org_id)
        .execute();

      await provision();
      expect(await extras(first.org_id)).toEqual(granted);
      expect(await membersOf(first.org_id)).toContainEqual({
        userId: DEX_ID,
        role: BOT_MEMBER_ROLE,
      });
    });
  });

  it("gives a run Dex dispatches in the founder's org the tools to open a pull request, not to merge it", async () => {
    const { org_id } = (await (await provision()).json()) as Provisioned;
    const runKeyTools = async (organizationId: string) =>
      selfToolGrantsFor({
        ...(await dispatcherAuthority(database.db, organizationId, DEX_ID)),
        toolNames: resolveThreadToolNames(null),
        runScoped: resolveRunScopedToolNames(null),
      });
    const founders = await runKeyTools(org_id);
    expect(founders).toEqual(expect.arrayContaining([...FOUNDER_DEX_TOOLS]));
    // Nothing checks that the founder approved a merge, so Dex can't make one.
    expect(founders).not.toContain("CHANGE_REQUEST_MERGE");

    // Any other org Dex joins as `bot,bot-extras` gets none of them.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES ('org_other', 'Other', 'org_other', ${now})
    `.execute(database.db);
    await ensureBotExtrasRole(database.db, "org_other");
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES ('mem_other', 'org_other', ${DEX_ID}, ${BOT_MEMBER_ROLE}, ${now})
    `.execute(database.db);
    const other = await runKeyTools("org_other");
    expect(other).toContain("MONITORING_STATS");
    for (const tool of FOUNDER_DEX_TOOLS) expect(other).not.toContain(tool);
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

  describe("the org's plan", () => {
    const original = getSettings();
    /** The plan the fake gateway holds per org; absent reads as `free`. */
    let plans: Map<string, string>;
    let placed: { orgId: string; planId: string }[];

    beforeEach(() => {
      setGlobalSettings({
        ...original,
        plansEnabled: true,
        aiGatewayEnabled: true,
        aiGatewayUrl: "https://gateway.test",
        aiGatewayAdminToken: "admin-token",
        studioJwtSecret: "jwt-secret",
        studioProvisionSecretKey: "provision-key",
      });
      plans = new Map();
      placed = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        const path = new URL(String(url)).pathname;
        const read = path.match(/^\/api\/teams\/([^/]+)\/entitlements$/);
        if (read?.[1]) {
          const id = plans.get(read[1]) ?? "free";
          return Response.json({
            plan: { id, name: id },
            features: {},
            usage: null,
          });
        }
        if (path === "/api/admin/plans") {
          const body = JSON.parse(String(init?.body));
          placed.push({ orgId: body.orgId, planId: body.planId });
          plans.set(body.orgId, body.planId);
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch);
    });

    afterEach(() => setGlobalSettings(original));

    it("puts a new org on Channel, once", async () => {
      const first = (await (await provision()).json()) as Provisioned;
      expect(placed).toEqual([{ orgId: first.org_id, planId: "channel" }]);

      await provision();
      expect(placed).toHaveLength(1);
    });

    it("places it on a later call when the first one couldn't", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      setGlobalSettings({ ...getSettings(), aiGatewayAdminToken: undefined });
      const res = await provision();
      expect(res.status).toBe(200);
      const first = (await res.json()) as Provisioned;
      expect(placed).toEqual([]);

      setGlobalSettings({
        ...getSettings(),
        aiGatewayAdminToken: "admin-token",
      });
      await provision();
      expect(placed).toEqual([{ orgId: first.org_id, planId: "channel" }]);
    });

    it("doesn't touch the plan of an org mapped to a real person", async () => {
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

      expect((await provision()).status).toBe(200);
      expect(placed).toEqual([]);
    });
  });
});

describe("provisioning gives the account's org its direct chat as a channel", () => {
  const SOURCE_ORG = "org_example_source";
  const NUMBER = "cloud-number-1";
  const DM = `${PHONE}@s.whatsapp.net`;
  const PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
  ]);
  const originalSettings = getSettings();

  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let channels: ChannelsStorage;
  let source: string;
  let worker: ReturnType<typeof Bun.serve>;
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const founderOrgs: string[] = [];

  const provision = async () => {
    const res = await app.fetch(
      new Request("http://test/api/internal/channel-accounts/provision", {
        method: "POST",
        headers: {
          authorization: "Bearer channels-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          channel: "whatsapp",
          account_id: PHONE,
          account_name: "Ana Souza",
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Provisioned;
    founderOrgs.push(body.org_id);
    return body;
  };
  const virtualConnections = (orgId: string) =>
    database.db
      .selectFrom("channels.connections")
      .select(["id", "virtual_origin_id"])
      .where("organization_id", "=", orgId)
      .execute();
  /** Keys Dex issued (an org's default connections get keys of their own). */
  const dexKeys = async () =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM apikey WHERE "userId" = ${DEX_ID}
      `.execute(database.db)
    ).rows[0]?.n;
  /** The org's automations on a channel's messages, with their triggers:
   *  not the one Dex's built-in has on every connection. */
  const automations = (orgId: string) =>
    database.db
      .selectFrom("automations as a")
      .innerJoin("automation_triggers as t", "t.automation_id", "a.id")
      .select([
        "a.active",
        "a.created_by",
        "a.virtual_mcp_id",
        "a.system_key",
        "t.type",
        "t.connection_id",
        "t.event_type",
        "t.params",
        "t.created_at",
      ])
      .where("a.organization_id", "=", orgId)
      .where("t.type", "=", "channel_trigger")
      .where("t.connection_id", "is not", null)
      .execute();
  const labelValues = async () =>
    Number(
      (
        await database.db
          .selectFrom("channels.label_values")
          .select((eb) => eb.fn.countAll().as("n"))
          .executeTakeFirstOrThrow()
      ).n,
    );

  /** A request of Dex's in the account's org. */
  const asDex = async (orgId: string): Promise<StudioContext> => {
    const org = await database.db
      .selectFrom("organization")
      .select(["id", "slug", "name"])
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    return {
      auth: { user: { id: DEX_ID, email: "dex@deco.bot" } },
      organization: org,
      // Dex's bot role holds channels:read and channels:send; the role is
      // not what this checks.
      access: { check: async () => {}, can: async () => true },
      boundAuth: createBoundAuthClient({
        auth,
        headers: new Headers(),
        role: BOT_MEMBER_ROLE,
        userId: DEX_ID,
        db: database.db,
      }),
      vault: new CredentialVault(getSettings().encryptionKey),
      db: database.db,
      storage: {
        channels,
        users: new UserStorage(database.db),
      },
      orgFs: new OrgFs(
        new DevObjectStorage(orgId, "http://test"),
        new OrgFsEntryStorage(database.db),
        orgId,
      ),
    } as unknown as StudioContext;
  };

  beforeEach(async () => {
    calls.length = 0;
    worker = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          id: number;
          params: { name?: string; arguments?: Record<string, unknown> };
        };
        calls.push({
          name: body.params.name ?? "",
          arguments: body.params.arguments ?? {},
        });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { id: 7, status: "sent" } },
        });
      },
    });
    setGlobalSettings({
      ...originalSettings,
      channelsWorkers: {
        whatsapp: { url: `http://127.0.0.1:${worker.port}`, token: "worker" },
      },
    });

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
    // The organization that holds the number's connection, with Dex in it.
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${SOURCE_ORG}, 'Source', ${SOURCE_ORG}, ${now})
    `.execute(database.db);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-dex-source', ${DEX_ID}, ${SOURCE_ORG}, ${BOT_MEMBER_ROLE}, ${now})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: NUMBER,
      name: "Number",
    });
    if (!created) throw new Error("connection not created");
    source = created.connection.id;
    expect(await channels.setSourceLink(SOURCE_ORG, source, "admin")).toBe(
      "done",
    );
    await channels.recordSourceAccount(source, {
      kind: "cloud",
      ownerEmail: null,
    });
    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    vi.restoreAllMocks();
    setGlobalSettings(originalSettings);
    worker.stop(true);
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
    for (const org of founderOrgs.splice(0)) {
      await rm(`./data/assets/${org}`, { recursive: true, force: true });
    }
  });

  it("adds nothing when no source connection is configured", async () => {
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    const founder = await provision();
    expect(await virtualConnections(founder.org_id)).toEqual([]);
    expect(await automations(founder.org_id)).toEqual([]);
    expect(await dexKeys()).toBe(0);
    expect(
      await database.db
        .selectFrom("channels.conversations")
        .select("external_id")
        .execute(),
    ).toEqual([]);
  });

  it("adds one channel that lists the chat and sends an image there by path", async () => {
    const founder = await provision();
    const [channel, ...others] = await virtualConnections(founder.org_id);
    expect(others).toEqual([]);
    expect(channel?.virtual_origin_id).toBe(source);

    // The chat is stored, shared, and labeled for this account alone, before
    // the source has sent it.
    const chat = await database.db
      .selectFrom("channels.conversations")
      .select(["external_id", "kind", "visibility"])
      .where("connection_id", "=", source)
      .executeTakeFirstOrThrow();
    expect(chat).toEqual({
      external_id: DM,
      kind: "direct",
      visibility: "external",
    });

    // From here on, keys are opened for real.
    vi.restoreAllMocks();
    forgetOpenedShareKeys();
    const ctx = await asDex(founder.org_id);
    const listed = await CHANNELS_CONVERSATION_LIST.handler({ limit: 50 }, ctx);
    expect(listed.conversations.map((c) => [c.connection_id, c.id])).toEqual([
      [channel?.id ?? "", DM],
    ]);
    // Its key starts the org's channel_message automations on the chat.
    forgetOpenedShareKeys();
    expect(
      await eventReadSource(ctx, founder.org_id, {
        connectionId: channel?.id ?? "",
        conversationId: DM,
      }),
    ).toEqual({ organizationId: SOURCE_ORG, connectionId: source });

    await ctx.orgFs?.write("home", "shots/plan.png", PNG, {
      actor: "system:test",
    });
    forgetOpenedShareKeys();
    const sent = await CHANNELS_ACTION_SEND.handler(
      {
        tool: "send_message",
        arguments: {
          group_jid: DM,
          image_path: "/app/org/home/shots/plan.png",
          text: "the plan",
        },
      },
      ctx,
    );
    expect(sent).toEqual({ result: { id: 7, status: "sent" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      name: "send_message",
      arguments: {
        group_jid: DM,
        text: "the plan",
        image: Buffer.from(PNG).toString("base64"),
        mimetype: "image/png",
        bot: NUMBER,
        _viewer: "dex@deco.bot",
      },
    });
  });

  it("adds no second key or channel on a repeat call", async () => {
    const first = await provision();
    const again = await provision();
    expect(again.org_id).toBe(first.org_id);
    expect(await virtualConnections(first.org_id)).toHaveLength(1);
    expect(await dexKeys()).toBe(1);
    expect(await labelValues()).toBe(1);
  });

  it("adds Dex's automation, on from the cutover, that answers the chat in the worker's thread", async () => {
    setDmCutoverForTest(Date.now() + 60_000);
    const founder = await provision();
    await provision();
    const [channel] = await virtualConnections(founder.org_id);
    const [automation, ...others] = await automations(founder.org_id);
    expect(others).toEqual([]);
    // A trigger of the org's Dex built-in.
    expect(automation).toMatchObject({
      active: true,
      created_by: DEX_ID,
      virtual_mcp_id: `decopilot_${founder.org_id}`,
      system_key: "dex",
      type: "channel_trigger",
      connection_id: channel?.id,
      event_type: "message",
      created_at: DM_CUTOVER_PENDING,
    });
    expect(JSON.parse(automation?.params ?? "null")).toEqual({
      conversation: true,
      conversation_ids: [DM],
      thread_id: dmThreadId({
        bot: NUMBER,
        phone: PHONE,
        chat: DM,
        organizationId: founder.org_id,
      }),
      segmentation: { idle_gap_s: null },
      per_conversation_per_minute: 30,
    });
    // Sent with every turn: how the channel shows an answer, and where it goes.
    const [system, ...rest] = JSON.parse(dmInstructions(channel!.id, DM));
    expect(rest).toEqual([]);
    expect(system).toMatchObject({ role: "system" });
    expect(system.parts[0].text).toContain(
      `CHANNELS_ACTION_SEND {"connection_id": "${channel?.id}", "tool": "send_message", "arguments": {"group_jid": "${DM}"`,
    );
    expect(system.parts[0].text).toContain("[opção]");
    // The pump reads the chat as Dex: its role holds the read.
    expect(BOT_ROLE_TOOLS.has("CHANNELS_MESSAGE_LIST")).toBe(true);

    // Removed, it stays removed.
    await database.db
      .deleteFrom("automations")
      .where("organization_id", "=", founder.org_id)
      .execute();
    await provision();
    expect(await automations(founder.org_id)).toEqual([]);
  });

  it("one added after the cutover has started already, stamped as those before it", async () => {
    setDmCutoverForTest(Date.now() - 60_000);
    const founder = await provision();
    const [automation] = await automations(founder.org_id);
    expect(automation).toMatchObject({ created_at: DM_CUTOVER_PENDING });
    expect(triggerStartsAt(DM_CUTOVER_PENDING)).toBeLessThan(Date.now());
  });

  it("adds the founder's 9:00 morning as Dex's recurring follow-up, once, and a paused one stays paused", async () => {
    const founder = await provision();
    await provision();
    const [channel] = await virtualConnections(founder.org_id);
    const morning = () =>
      database.db
        .selectFrom("channel_follow_ups as f")
        .innerJoin("automations as a", "a.id", "f.automation_id")
        .select([
          "f.automation_id",
          "f.connection_id",
          "f.conversation_id",
          "f.cron",
          "f.fire_at",
          "f.fired_at",
          "a.active",
          "a.created_by",
          "a.virtual_mcp_id",
          "a.messages",
        ])
        .where("f.organization_id", "=", founder.org_id)
        .execute();
    const [row, ...others] = await morning();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      connection_id: channel?.id,
      conversation_id: DM,
      cron: "0 12 * * *",
      fired_at: null,
      active: true,
      created_by: DEX_ID,
      virtual_mcp_id: `decopilot_${founder.org_id}`,
    });
    const at = new Date(row!.fire_at);
    expect(at.getUTCHours()).toBe(12);
    expect(at.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    // The chat's own instructions, then the morning's: sent with daily_ready.
    const [system, instruction] = JSON.parse(row!.messages as never);
    expect(system.parts[0].text).toContain(`"connection_id": "${channel?.id}"`);
    expect(instruction.parts[0].text).toContain("[daily] Prepare a melhoria");
    expect(instruction.parts[0].text).toContain(`daily_ready (chat ${DM})`);
    // The founder asked to stop: paused, it isn't made again.
    await database.db
      .updateTable("automations")
      .set({ active: false })
      .where("id", "=", row!.automation_id)
      .execute();
    await provision();
    expect(await morning()).toMatchObject([{ active: false }]);
  });

  it("makes Dex's, on its next call, the automation an earlier release left on the channel", async () => {
    const founder = await provision();
    const [channel] = await virtualConnections(founder.org_id);
    // As a pod of the release before Dex's made it: an automation of its
    // own, the account's user's, off, no messages, holding the chat's
    // trigger with no rate of its own.
    const earlier = "auto_earlier_dm";
    await sql`
      INSERT INTO automations (id, organization_id, name, active, created_by,
        messages, models, virtual_mcp_id, created_at, updated_at)
      VALUES (${earlier}, ${founder.org_id}, 'Dex on WhatsApp', false,
        ${founder.user_id}, '[]', '{"tier":"smart"}',
        ${`decopilot_${founder.org_id}`}, now(), now())
    `.execute(database.db);
    await sql`
      UPDATE automation_triggers
      SET automation_id = ${earlier},
        params = (params::jsonb - 'per_conversation_per_minute')::text
      WHERE connection_id = ${channel!.id}
    `.execute(database.db);
    // Changed since in any way (an edit stamps `updated_at`): it stands.
    await sql`
      UPDATE automations SET updated_at = now() + interval '1 second'
      WHERE id = ${earlier}
    `.execute(database.db);
    await provision();
    expect(await automations(founder.org_id)).toMatchObject([
      { active: false, created_by: founder.user_id },
    ]);
    await sql`
      UPDATE automations SET updated_at = created_at WHERE id = ${earlier}
    `.execute(database.db);
    await provision();
    const [automation, ...others] = await automations(founder.org_id);
    expect(others).toEqual([]);
    expect(automation).toMatchObject({
      active: true,
      created_by: DEX_ID,
      connection_id: channel?.id,
    });
  });

  it("a founder's first DM to the number provisions them as the number knows them, once, answered from that DM on", async () => {
    const sent = new Date(Date.now() - 30_000);
    const stored = await channels.ingest(SOURCE_ORG, source, [
      {
        type: "person.upsert",
        person: { id: "person-ana", name: "Ana Souza" },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-1",
          conversation_id: DM,
          author_id: "person-ana",
          ts: sent,
          text: "oi",
          addressed: true,
        },
      },
    ]);
    const founders = dmFoundersOf("whatsapp", stored.inserted, Date.now());
    let provisions = 0;
    // As `channelEvent`'s runtime wires it (app.ts).
    const deps = {
      db: database.db,
      provision: (input: ProvisionChannelAccountInput) => {
        provisions++;
        return provisionChannelAccount(
          {
            db: database.db,
            authApi: authOrganizationApi,
            dm: {
              vault: new CredentialVault(getSettings().encryptionKey),
              issuer: {
                createApiKey: (body) => auth.api.createApiKey(body),
              },
            },
          },
          input,
        );
      },
    };
    await provisionDmFounders(deps, founders);
    const account = await database.db
      .selectFrom("channel_accounts")
      .select(["account_id", "account_name", "organization_id"])
      .executeTakeFirstOrThrow();
    founderOrgs.push(account.organization_id);
    expect(account).toMatchObject({
      account_id: PHONE,
      account_name: "Ana Souza",
    });
    // The org has the chat and Dex's automation that answers it.
    const [channel] = await virtualConnections(account.organization_id);
    expect(channel?.virtual_origin_id).toBe(source);
    const dm = (await automations(account.organization_id)).filter(
      (a) => a.connection_id === channel?.id,
    );
    expect(dm.length).toBeGreaterThan(0);
    // Its trigger takes the DM that made the org.
    for (const trigger of dm) {
      expect(triggerStartsAt(String(trigger.created_at))).toBeLessThanOrEqual(
        sent.getTime(),
      );
    }

    // Mapped now: nothing more is provisioned.
    await provisionDmFounders(deps, founders);
    expect(provisions).toBe(1);
  });

  /** The founders of one DM each, sent now. */
  const writing = async (...phones: string[]) => {
    const { inserted } = await channels.ingest(
      SOURCE_ORG,
      source,
      phones.map((phone) => ({
        type: "message.upsert" as const,
        message: {
          id: `m-${phone}`,
          conversation_id: `${phone}@s.whatsapp.net`,
          ts: new Date(),
          text: "oi",
          addressed: true,
        },
      })),
    );
    return dmFoundersOf("whatsapp", inserted, Date.now());
  };

  it("a founder's org is given what answers them there, on a later message, when it is missing", async () => {
    const founders = await writing(PHONE);
    let keys = false;
    let provisions = 0;
    const deps = {
      db: database.db,
      provision: (input: ProvisionChannelAccountInput) => {
        provisions++;
        return provisionChannelAccount(
          {
            db: database.db,
            authApi: authOrganizationApi,
            dm: {
              vault: new CredentialVault(getSettings().encryptionKey),
              issuer: {
                createApiKey: (body) =>
                  keys
                    ? auth.api.createApiKey(body)
                    : Promise.reject(new Error("no keys now")),
              },
            },
          },
          input,
        );
      },
    };
    await expect(provisionDmFounders(deps, founders)).rejects.toThrow(
      "was not shared",
    );
    const { organization_id: org } = await database.db
      .selectFrom("channel_accounts")
      .select("organization_id")
      .executeTakeFirstOrThrow();
    founderOrgs.push(org);
    expect(await virtualConnections(org)).toEqual([]);

    // The channel is stored with all that answers it, or not at all.
    keys = true;
    await sql`ALTER TABLE channel_follow_ups RENAME TO away`.execute(
      database.db,
    );
    try {
      await expect(provisionDmFounders(deps, founders)).rejects.toThrow(
        "was not shared",
      );
    } finally {
      await sql`ALTER TABLE away RENAME TO channel_follow_ups`.execute(
        database.db,
      );
    }
    expect(await virtualConnections(org)).toEqual([]);
    expect(await dexKeys()).toBe(0);

    await provisionDmFounders(deps, founders);
    const [channel, ...others] = await virtualConnections(org);
    expect(others).toEqual([]);
    expect(channel?.virtual_origin_id).toBe(source);
    expect(
      (await automations(org)).filter((a) => a.connection_id === channel?.id),
    ).toHaveLength(1);

    // Nothing is missing.
    await provisionDmFounders(deps, founders);
    expect(provisions).toBe(3);

    // Dex taken out of the org.
    const dex = () =>
      database.db
        .selectFrom("member")
        .select("role")
        .where("organizationId", "=", org)
        .where("userId", "=", DEX_ID)
        .execute();
    const roles = await dex();
    await sql`
      DELETE FROM member WHERE "organizationId" = ${org} AND "userId" = ${DEX_ID}
    `.execute(database.db);
    await provisionDmFounders(deps, founders);
    expect(await dex()).toEqual(roles);
    expect(provisions).toBe(4);

    // A person signed in and took the chat out: theirs to decide.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
      SELECT 'acc_ana', user_id, 'google', user_id, ${now}, ${now} FROM channel_accounts
    `.execute(database.db);
    await database.db
      .deleteFrom("channels.connections")
      .where("organization_id", "=", org)
      .execute();
    await provisionDmFounders(deps, founders);
    expect(provisions).toBe(4);
  });

  it("a founder's org with no plan is put on Channel on a later message", async () => {
    const founder = await provision();
    const placed = Promise.withResolvers<{ orgId: string; planId: string }>();
    setGlobalSettings({
      ...getSettings(),
      plansEnabled: true,
      aiGatewayEnabled: true,
      aiGatewayUrl: "https://gateway.test",
      aiGatewayAdminToken: "admin-token",
      studioJwtSecret: "jwt-secret",
      studioProvisionSecretKey: "provision-key",
    });
    vi.spyOn(globalThis, "fetch").mockImplementation((async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (new URL(String(url)).pathname === "/api/admin/plans") {
        placed.resolve(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      const plan = { id: "free", name: "free" };
      return Response.json({ plan, features: {}, usage: null });
    }) as unknown as typeof fetch);
    await provisionDmFounders(
      {
        db: database.db,
        provision: () => Promise.reject(new Error("nothing else is missing")),
      },
      await writing(PHONE),
    );
    expect(await placed.promise).toMatchObject({
      orgId: founder.org_id,
      planId: "channel",
    });
  });

  it("a founder who can't be provisioned doesn't stop the others", async () => {
    const [none, later, fine] = [PHONE, "5511999999998", "5511999999997"];
    const asked: string[] = [];
    await expect(
      provisionDmFounders(
        {
          db: database.db,
          provision: async ({ accountId }) => {
            asked.push(accountId);
            if (accountId === none) throw new DexUserMissingError();
            if (accountId === later) throw new Error("connection reset");
            return {
              userId: "user_ana",
              organizationId: "org_ana",
              organizationSlug: "ana",
              created: false,
              chatFailed: false,
            };
          },
        },
        await writing(none, later, fine),
      ),
      // What another try may get past, so there is one.
    ).rejects.toThrow("connection reset");
    expect(asked.toSorted()).toEqual([none, later, fine].toSorted());
  });

  it("gives an org provisioned before it was configured the channel on its next call", async () => {
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    const first = await provision();
    expect(await virtualConnections(first.org_id)).toEqual([]);

    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    const again = await provision();
    expect(again).toEqual({ ...first, created: false });
    const [channel] = await virtualConnections(first.org_id);
    expect(channel?.virtual_origin_id).toBe(source);
    expect(await automations(first.org_id)).toHaveLength(1);
  });

  it("still provisions when the configured connection can't be shared", async () => {
    process.env[DM_SOURCE_CONNECTION_ENV] = "chan_missing";
    const missing = await provision();
    expect(missing.created).toBe(true);
    expect(await virtualConnections(missing.org_id)).toEqual([]);

    await channels.setSourceLink(SOURCE_ORG, source, null);
    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    await provision();
    expect(await virtualConnections(missing.org_id)).toEqual([]);
    expect(await dexKeys()).toBe(0);
  });
});
