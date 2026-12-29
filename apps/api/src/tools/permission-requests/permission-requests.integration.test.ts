import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { Hono } from "hono";
import { sql } from "kysely";
import { createDownstreamTokenRoutes } from "../../api/routes/downstream-token";
import { hashOAuthToken } from "../../auth/mcp-session";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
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
import { DownstreamTokenStorage } from "../../storage/downstream-token";
import {
  mergePermissions,
  PermissionRequestStorage,
} from "../../storage/permission-requests";
import type { Permission } from "../../storage/types";
import { setDecidedRequestListener } from "./decided";
import {
  PERMISSION_REQUEST_ANNOUNCE_CONNECTION,
  PERMISSION_REQUEST_CLAIM_KEY,
  PERMISSION_REQUEST_CONNECTION_GRANTEE,
  PERMISSION_REQUEST_CREATE,
  PERMISSION_REQUEST_DECIDE,
  PERMISSION_REQUEST_GET,
  PERMISSION_REQUEST_GRANT_CONNECTION,
  PERMISSION_REQUEST_LIST,
} from "./index";

/**
 * Permission requests through the tools, against real Postgres. Better Auth's
 * key minting is the one outside boundary, recorded instead of called.
 */

const ORG_ID = "org_123";
const OWNER = "user_1";
const BOT = "user_bot";
const MEMBER = "user_member";
const ADMIN = "user_admin";

type Caller = {
  userId: string;
  role: string;
  method?: "session" | "apiKey";
  /** For a custom role: what it grants. */
  grants?: Permission;
};

describe("permission requests", () => {
  let database: StudioDatabase;
  let permissionRequests: PermissionRequestStorage;
  const vault = new CredentialVault(Buffer.alloc(32, 7).toString("base64"));
  const minted: Record<string, unknown>[] = [];
  let failMint = false;
  let failEncrypt = false;

  function makeCtx(toolName: string, caller: Caller): StudioContext {
    const boundAuth = {
      isApiKeyPrincipal: caller.method === "apiKey",
      hasPermission: async (requested: Permission) => {
        if (caller.grants) {
          return Object.entries(requested).every(([resource, tools]) =>
            tools.every((tool) => caller.grants?.[resource]?.includes(tool)),
          );
        }
        return (
          resolveBuiltinRolePermission(
            caller.role,
            requested,
            getCachedBuiltinRoleStatements(),
          ) === "grant"
        );
      },
    } as unknown as BoundAuthClient;
    return {
      auth: {
        user: { id: caller.userId, role: caller.role },
        method: caller.method ?? "session",
      },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      baseUrl: "https://studio.example.com/",
      access: new AccessControl(
        caller.userId,
        toolName,
        boundAuth,
        caller.role,
        "self",
        undefined,
        ORG_ID,
      ),
      boundAuth,
      vault: {
        encrypt: async (plain: string) => {
          if (failEncrypt) throw new Error("encrypt failed");
          return vault.encrypt(plain);
        },
        decrypt: (cipher: string) => vault.decrypt(cipher),
      },
      authInstance: {
        api: {
          createApiKey: async ({ body }: { body: Record<string, unknown> }) => {
            if (failMint) throw new Error("mint failed");
            minted.push(body);
            const id = `key_${minted.length}`;
            // A row like Better Auth's, so a revocation can be seen.
            await sql`
              INSERT INTO apikey (id, key, "userId", "createdAt", "updatedAt")
              VALUES (${id}, 'hashed', ${String(body.userId)}, now(), now())
            `.execute(database.db);
            return {
              id,
              key: `sk_secret_${minted.length}`,
              expiresAt: new Date(Date.now() + 3600_000),
            };
          },
        },
      },
      storage: {
        permissionRequests,
        connections: new ConnectionStorage(database.db, vault),
      },
      db: database.db,
    } as unknown as StudioContext;
  }

  const bot: Caller = {
    userId: BOT,
    role: BOT_MEMBER_ROLE,
    method: "apiKey",
    grants: {
      self: [
        "PERMISSION_REQUEST_CREATE",
        "PERMISSION_REQUEST_GET",
        "PERMISSION_REQUEST_LIST",
        "PERMISSION_REQUEST_DECIDE",
        "PERMISSION_REQUEST_CLAIM_KEY",
      ],
    },
  };
  const owner: Caller = { userId: OWNER, role: "owner" };
  const admin: Caller = { userId: ADMIN, role: "admin" };
  const member: Caller = { userId: MEMBER, role: "user" };

  const create = (
    input: Parameters<typeof PERMISSION_REQUEST_CREATE.handler>[0],
    caller = bot,
  ) =>
    PERMISSION_REQUEST_CREATE.handler(
      input,
      makeCtx("PERMISSION_REQUEST_CREATE", caller),
    );
  const decide = (id: string, decision: "approve" | "deny", caller: Caller) =>
    PERMISSION_REQUEST_DECIDE.handler(
      { id, decision },
      makeCtx("PERMISSION_REQUEST_DECIDE", caller),
    );
  const get = (id: string, caller: Caller) =>
    PERMISSION_REQUEST_GET.handler(
      { id },
      makeCtx("PERMISSION_REQUEST_GET", caller),
    );
  const claim = (id: string, caller = bot) =>
    PERMISSION_REQUEST_CLAIM_KEY.handler(
      { id },
      makeCtx("PERMISSION_REQUEST_CLAIM_KEY", caller),
    );

  const rolePermissions = async () => {
    const row = await database.db
      .selectFrom("organizationRole")
      .select("permission")
      .where("organizationId", "=", ORG_ID)
      .where("role", "=", BOT_EXTRAS_ROLE)
      .executeTakeFirstOrThrow();
    return JSON.parse(row.permission) as Permission;
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    permissionRequests = new PermissionRequestStorage(database.db);
    const now = new Date().toISOString();
    for (const [id, role] of [
      [OWNER, "owner"],
      [BOT, BOT_MEMBER_ROLE],
      [MEMBER, "user"],
      [ADMIN, "admin"],
    ] as const) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${id}, ${`${id}@test.com`}, true, ${id}, ${now}, ${now})
        ON CONFLICT (id) DO NOTHING
      `.execute(database.db);
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES (${`mem-${id}`}, ${id}, ${ORG_ID}, ${role}, ${now})
      `.execute(database.db);
    }
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES ('role-bot-extras', ${ORG_ID}, ${BOT_EXTRAS_ROLE},
        ${JSON.stringify({ self: ["CHANNELS_CONVERSATION_LIST"] })}, ${now})
    `.execute(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("creates a request and a link with no secret in it", async () => {
    const created = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
      reason: "Find the invoice thread",
      duration_minutes: 30,
    });
    expect(created.id).toMatch(/^prq_/);
    expect(created.url).toBe(
      `https://studio.example.com/permission-request/${ORG_ID}/${created.id}`,
    );
    const { request } = await get(created.id, owner);
    expect(request).toMatchObject({
      status: "pending",
      kind: "temporary_grant",
      duration_seconds: 1800,
      requester: { id: BOT },
    });
  });

  it("rejects wildcards and denials in what is asked", async () => {
    expect(
      PERMISSION_REQUEST_CREATE.inputSchema.safeParse({
        kind: "temporary_grant",
        permissions: { self: ["*"] },
        reason: "all",
      }).success,
    ).toBe(false);
    expect(
      PERMISSION_REQUEST_CREATE.inputSchema.safeParse({
        kind: "temporary_grant",
        permissions: { "*": ["X"] },
        reason: "all",
      }).success,
    ).toBe(false);
  });

  it("a whole connection is asked for, shown and granted as every tool of it", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["CONNECTION_TOOL_CALL"] },
      whole_connections: ["conn_sales"],
      reason: "Read yesterday's orders",
    });
    expect((await get(id, owner)).request.permissions).toEqual({
      self: ["CONNECTION_TOOL_CALL"],
      conn_sales: ["*"],
    });
    // Holding some tools of the connection is not enough to grant all of them.
    const partial: Caller = {
      ...member,
      grants: {
        self: ["PERMISSION_REQUEST_DECIDE", "CONNECTION_TOOL_CALL"],
        conn_sales: ["LIST_ORDERS"],
      },
    };
    expect((await get(id, partial)).can_decide).toBe(false);
    await expect(decide(id, "approve", partial)).rejects.toThrow(
      "permissions you hold",
    );
    await decide(id, "approve", owner);
    expect(minted.at(-1)).toMatchObject({
      userId: BOT,
      permissions: { self: ["CONNECTION_TOOL_CALL"], conn_sales: ["*"] },
    });
  });

  it("approving a temporary grant mints the requester's key, claimable once", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
      reason: "Search messages",
      duration_minutes: 60,
    });
    const { request } = await decide(id, "approve", owner);
    expect(request.status).toBe("approved");
    expect(request.decided_by?.id).toBe(OWNER);
    expect(minted.at(-1)).toMatchObject({
      userId: BOT,
      permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
      expiresIn: 3600,
      metadata: { permissionRequestId: id },
    });

    // The stored copy is encrypted.
    const stored = await database.db
      .selectFrom("permission_requests")
      .select("granted_key_enc")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(stored.granted_key_enc).not.toContain("sk_secret");

    await expect(claim(id, member)).rejects.toThrow("not found");
    const { api_key } = await claim(id);
    expect(api_key).toMatch(/^sk_secret_/);
    await expect(claim(id)).rejects.toThrow("already claimed");
    expect((await get(id, owner)).request.granted_key?.claimed).toBe(true);
  });

  it("refuses an approver without the permissions, the requester, and an agent", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["ORGANIZATION_SETTINGS_UPDATE"] },
      reason: "Change settings",
    });
    await expect(decide(id, "approve", member)).rejects.toThrow(
      "permissions you hold",
    );
    expect((await get(id, member)).can_decide).toBe(false);
    await expect(
      decide(id, "approve", { ...bot, method: "session" }),
    ).rejects.toThrow("Send this link to someone else");
    await expect(
      decide(id, "approve", { ...owner, method: "apiKey" }),
    ).rejects.toThrow("signed in");
    expect((await get(id, owner)).can_decide).toBe(true);
    expect((await get(id, owner)).request.status).toBe("pending");
  });

  it("the requester approves their own temporary grant only for a key they could create", async () => {
    // An admin's agent asks with the admin's identity; the admin approves it.
    const mine = await create(
      {
        kind: "temporary_grant",
        permissions: { conn_sales: ["VTEX_GET_ORDER"] },
        reason: "My agent reads one order",
      },
      admin,
    );
    expect((await get(mine.id, admin)).can_decide).toBe(true);
    const { request } = await decide(mine.id, "approve", admin);
    expect(request.status).toBe("approved");
    expect(request.decided_by?.id).toBe(ADMIN);
    expect(minted.at(-1)).toMatchObject({
      userId: ADMIN,
      permissions: { conn_sales: ["VTEX_GET_ORDER"] },
    });

    const holds: Caller = {
      ...bot,
      method: "session",
      grants: {
        self: ["PERMISSION_REQUEST_GET", "PERMISSION_REQUEST_DECIDE"],
        conn_sales: ["VTEX_GET_ORDER"],
      },
    };
    const own = await create({
      kind: "temporary_grant",
      permissions: { conn_sales: ["VTEX_GET_ORDER"] },
      reason: "Read one order",
    });
    // Holds the tool but can't create API keys: someone else approves.
    expect((await get(own.id, holds)).can_decide).toBe(false);
    await expect(decide(own.id, "approve", holds)).rejects.toThrow(
      "Send this link to someone else",
    );
    await expect(decide(own.id, "deny", holds)).rejects.toThrow(
      "Send this link to someone else",
    );
    const canMint: Caller = {
      ...holds,
      grants: {
        ...holds.grants,
        self: [...(holds.grants?.self ?? []), "API_KEY_CREATE"],
      },
    };
    expect((await get(own.id, canMint)).can_decide).toBe(true);
    expect((await decide(own.id, "deny", canMint)).request.status).toBe(
      "denied",
    );

    // Never their own role, even holding everything it adds.
    const role = await create({
      kind: "role_grant",
      permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
      reason: "Every day",
    });
    const holdsAll: Caller = {
      ...canMint,
      grants: {
        ...canMint.grants,
        self: [...(canMint.grants?.self ?? []), "CHANNELS_MESSAGE_SEARCH"],
      },
    };
    expect((await get(role.id, holdsAll)).can_decide).toBe(false);
    await expect(decide(role.id, "approve", holdsAll)).rejects.toThrow(
      "Send this link to someone else",
    );
  });

  it("a role grant adds to the bot's bot-extras role, and only an admin approves it", async () => {
    const { id } = await create({
      kind: "role_grant",
      permissions: {
        self: ["CHANNELS_MESSAGE_SEARCH", "CHANNELS_MESSAGE_LIST"],
      },
      reason: "Asked for this every day",
    });
    expect((await get(id, owner)).request.target_role).toBe(BOT_EXTRAS_ROLE);
    // Before/after: an admin sees what the role grants today, others don't.
    expect((await get(id, admin)).target_role_permissions).toEqual({
      self: ["CHANNELS_CONVERSATION_LIST"],
    });
    expect((await get(id, member)).target_role_permissions).toBeNull();
    await expect(
      decide(id, "approve", {
        ...member,
        grants: {
          self: [
            "PERMISSION_REQUEST_DECIDE",
            "CHANNELS_MESSAGE_SEARCH",
            "CHANNELS_MESSAGE_LIST",
          ],
        },
      }),
    ).rejects.toThrow("owner or admin");
    await decide(id, "approve", admin);
    expect(await rolePermissions()).toEqual({
      self: [
        "CHANNELS_CONVERSATION_LIST",
        "CHANNELS_MESSAGE_LIST",
        "CHANNELS_MESSAGE_SEARCH",
      ],
    });
  });

  it("a member with a built-in role can't ask to extend it", async () => {
    await expect(
      create(
        {
          kind: "role_grant",
          permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
          reason: "x",
        },
        member,
      ),
    ).rejects.toThrow("custom role");
  });

  it("a member with two custom roles can't ask to extend either", async () => {
    await expect(
      create(
        {
          kind: "role_grant",
          permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
          reason: "x",
        },
        { ...bot, role: `${BOT_EXTRAS_ROLE},billing-manager` },
      ),
    ).rejects.toThrow(
      "Only a member with exactly one custom role can ask to extend it. Ask for a temporary_grant instead.",
    );
  });

  it("a decided or expired request can't be decided again", async () => {
    const first = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
      reason: "Read one thread",
    });
    await decide(first.id, "deny", owner);
    expect((await get(first.id, owner)).request.status).toBe("denied");
    await expect(decide(first.id, "approve", owner)).rejects.toThrow(
      "already denied",
    );
    await expect(claim(first.id)).rejects.toThrow("denied");

    const late = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
      reason: "Read one thread",
    });
    await database.db
      .updateTable("permission_requests")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where("id", "=", late.id)
      .execute();
    expect((await get(late.id, owner)).request.status).toBe("expired");
    await expect(decide(late.id, "approve", owner)).rejects.toThrow(
      "already expired",
    );
  });

  it("a failed grant leaves the request pending to decide again", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
      reason: "Retry me",
    });
    failMint = true;
    await expect(decide(id, "approve", owner)).rejects.toThrow("mint failed");
    failMint = false;
    expect((await get(id, owner)).request.status).toBe("pending");
    expect((await decide(id, "approve", owner)).request.status).toBe(
      "approved",
    );
  });

  it("tells of a decision once it is applied, which stands if that fails", async () => {
    const told: unknown[] = [];
    let down = false;
    setDecidedRequestListener(async (organizationId, request) => {
      told.push([organizationId, request.id, request.status]);
      if (down) throw new Error("down");
    });
    try {
      const ask = async () =>
        (
          await create({
            kind: "temporary_grant",
            permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
            reason: "Read one thread",
          })
        ).id;
      const [approved, denied] = [await ask(), await ask()];
      failMint = true;
      await expect(decide(approved, "approve", owner)).rejects.toThrow();
      failMint = false;
      expect(told).toEqual([]);

      await decide(approved, "approve", owner);
      await expect(decide(approved, "deny", owner)).rejects.toThrow("already");
      down = true;
      expect((await decide(denied, "deny", owner)).request.status).toBe(
        "denied",
      );
      expect(told).toEqual([
        [ORG_ID, approved, "approved"],
        [ORG_ID, denied, "denied"],
      ]);
    } finally {
      failMint = false;
      setDecidedRequestListener(null);
    }
  });

  it("mergePermissions unions tools per resource", () => {
    expect(
      mergePermissions(
        { self: ["B", "A"], conn_1: ["x"] },
        { self: ["A", "C"], conn_2: ["y"] },
      ),
    ).toEqual({ self: ["A", "B", "C"], conn_1: ["x"], conn_2: ["y"] });
  });

  it("a key minted for a grant that then fails is revoked", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
      reason: "Encrypt fails",
    });
    failEncrypt = true;
    await expect(decide(id, "approve", owner)).rejects.toThrow(
      "encrypt failed",
    );
    failEncrypt = false;
    const lastId = `key_${minted.length}`;
    const left = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM apikey WHERE id = ${lastId}
    `.execute(database.db);
    expect(left.rows[0]?.n).toBe(0);
    expect((await get(id, owner)).request.status).toBe("pending");
  });

  it("a role grant refuses when the requester moved to another role", async () => {
    const { id } = await create({
      kind: "role_grant",
      permissions: { self: ["CHANNELS_LABEL_LIST"] },
      reason: "Labels",
    });
    await sql`UPDATE member SET role = 'user' WHERE "userId" = ${BOT}`.execute(
      database.db,
    );
    try {
      await expect(decide(id, "approve", admin)).rejects.toThrow(
        "no longer has the role",
      );
    } finally {
      await sql`UPDATE member SET role = ${BOT_MEMBER_ROLE} WHERE "userId" = ${BOT}`.execute(
        database.db,
      );
    }
  });

  it("lists my requests, and the pending ones I can decide", async () => {
    const { id } = await create({
      kind: "temporary_grant",
      permissions: { self: ["ORGANIZATION_SETTINGS_UPDATE"] },
      reason: "Listed",
    });
    const list = (scope: "mine" | "to_decide", who: Caller) =>
      PERMISSION_REQUEST_LIST.handler(
        { scope, limit: 50 },
        makeCtx("PERMISSION_REQUEST_LIST", who),
      );
    expect((await list("mine", bot)).requests.map((r) => r.id)).toContain(id);
    expect(
      (await list("to_decide", owner)).requests.map((r) => r.id),
    ).toContain(id);
    // A plain member doesn't hold the permission: not theirs to decide.
    expect(
      (await list("to_decide", member)).requests.map((r) => r.id),
    ).not.toContain(id);
    // The requester never sees their own as one to decide.
    expect(
      (await list("to_decide", { ...bot, method: "session" })).requests.map(
        (r) => r.id,
      ),
    ).not.toContain(id);
  });

  it("a bot whose org has no bot-extras row gets one rather than a refusal", async () => {
    await database.db
      .deleteFrom("organizationRole")
      .where("organizationId", "=", ORG_ID)
      .where("role", "=", BOT_EXTRAS_ROLE)
      .execute();
    const { id } = await create({
      kind: "role_grant",
      permissions: { self: ["CHANNELS_LABEL_LIST"] },
      reason: "Labels",
    });
    expect((await get(id, owner)).request.target_role).toBe(BOT_EXTRAS_ROLE);
    expect(await rolePermissions()).toEqual({});
    await decide(id, "approve", admin);
    expect(await rolePermissions()).toEqual({ self: ["CHANNELS_LABEL_LIST"] });
  });

  describe("connecting a connection a bot created grants it to the bot", () => {
    async function connection(
      id: string,
      opts: {
        createdBy?: string;
        type?: "HTTP" | "VIRTUAL";
        status?: "active" | "inactive";
        oauth?: boolean;
        url?: string;
        connectionToken?: string;
        organizationId?: string;
      } = {},
    ) {
      const now = new Date().toISOString();
      await database.db
        .insertInto("connections")
        .values({
          id,
          organization_id: opts.organizationId ?? ORG_ID,
          created_by: opts.createdBy ?? BOT,
          title: id,
          connection_type: opts.type ?? "HTTP",
          connection_url:
            opts.url ??
            (opts.type === "VIRTUAL" ? "virtual://vmcp_1" : "https://mcp.test"),
          connection_token: opts.connectionToken
            ? await vault.encrypt(opts.connectionToken)
            : null,
          status: opts.status ?? "active",
          pinned: false,
          created_at: now,
          updated_at: now,
        })
        .execute();
      if (opts.oauth ?? true) {
        await new DownstreamTokenStorage(database.db, vault).upsert({
          connectionId: id,
          accessToken: `provider_token_${id}`,
          refreshToken: null,
          scope: null,
          expiresAt: null,
          clientId: null,
          clientSecret: null,
          tokenEndpoint: null,
        });
      }
      return id;
    }

    const grant = (connectionId: string, caller: Caller = owner) =>
      PERMISSION_REQUEST_GRANT_CONNECTION.handler(
        { connection_id: connectionId },
        makeCtx("PERMISSION_REQUEST_GRANT_CONNECTION", caller),
      );
    const notGranted = { granted: false, grantee: null };

    it("adds every tool of it to the bot's bot-extras role, keeping what it had", async () => {
      const before = await rolePermissions();
      const keys = minted.length;
      const id = await connection("conn_grant_new");
      expect(await grant(id)).toEqual({
        granted: true,
        grantee: { id: BOT, name: BOT },
      });
      expect(await rolePermissions()).toEqual(
        mergePermissions(before, { [id]: ["*"] }),
      );
      // No key and no request: the bot's own credential now reaches it.
      expect(minted.length).toBe(keys);
      const requests = await database.db
        .selectFrom("permission_requests")
        .select("permissions")
        .where("requester_user_id", "=", BOT)
        .execute();
      expect(requests.filter((r) => id in r.permissions)).toHaveLength(0);
    });

    it("connecting again, or two connects at once, add it once", async () => {
      const a = await connection("conn_grant_a");
      const b = await connection("conn_grant_b");
      await Promise.all([grant(a), grant(b, admin), grant(a, admin)]);
      await grant(a);
      const role = await rolePermissions();
      expect(role[a]).toEqual(["*"]);
      expect(role[b]).toEqual(["*"]);
    });

    it("makes the org's bot-extras role when it has none", async () => {
      await database.db
        .deleteFrom("organizationRole")
        .where("organizationId", "=", ORG_ID)
        .where("role", "=", BOT_EXTRAS_ROLE)
        .execute();
      const id = await connection("conn_grant_no_role");
      expect((await grant(id)).granted).toBe(true);
      expect(await rolePermissions()).toEqual({ [id]: ["*"] });
    });

    it("never grants a connection holding a token this Studio issued", async () => {
      const id = await connection("conn_to_studio");
      const now = new Date();
      await sql`
        INSERT INTO "oauthClient" (id, "clientId", "redirectUris", "createdAt", "updatedAt")
        VALUES ('app_1', 'client_1', '["https://studio.example.com/cb"]'::jsonb, ${now}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "oauth2AccessToken" (id, token, "clientId", "userId", scopes, "expiresAt", "createdAt")
        VALUES ('oat_1', ${hashOAuthToken(`provider_token_${id}`)}, 'client_1', ${OWNER}, '["openid"]'::jsonb, ${now}, ${now})
      `.execute(database.db);
      expect(await grant(id)).toEqual(notGranted);
      // Nor one whose fallback token is Studio's, or that points at Studio.
      const fallback = await connection("conn_studio_fallback", {
        connectionToken: `provider_token_${id}`,
      });
      expect(await grant(fallback)).toEqual(notGranted);
      const self = await connection("conn_studio_url", {
        url: "https://studio.example.com/mcp/self",
      });
      expect(await grant(self)).toEqual(notGranted);
      const role = await rolePermissions();
      for (const one of [id, fallback, self]) expect(role[one]).toBeUndefined();
    });

    it("grants nothing when it isn't a bot's or the caller isn't an owner or admin", async () => {
      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES ('user_bare_bot', 'user_bare_bot@test.com', true, 'user_bare_bot', ${now}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES ('mem-user_bare_bot', 'user_bare_bot', ${ORG_ID}, 'bot', ${now})
      `.execute(database.db);
      const before = await rolePermissions();
      // Created by a person, not a bot.
      expect(
        await grant(await connection("conn_by_member", { createdBy: MEMBER })),
      ).toEqual(notGranted);
      // A bot without the bot-extras role.
      expect(
        await grant(
          await connection("conn_by_bare_bot", { createdBy: "user_bare_bot" }),
        ),
      ).toEqual(notGranted);
      const id = await connection("conn_grant_refused");
      // A member, even one holding every tool of the connection.
      expect(await grant(id, member)).toEqual(notGranted);
      expect(
        await grant(id, {
          userId: MEMBER,
          role: "editor",
          grants: {
            self: ["PERMISSION_REQUEST_GRANT_CONNECTION"],
            [id]: ["*"],
          },
        }),
      ).toEqual(notGranted);
      // The bot itself, even in a session.
      expect(await grant(id, { ...bot, method: "session" })).toEqual(
        notGranted,
      );
      // An agent or a key, never.
      await expect(grant(id, { ...owner, method: "apiKey" })).rejects.toThrow(
        "signed in",
      );
      // Not connected through OAuth, turned off, or an agent.
      expect(
        await grant(await connection("conn_no_oauth", { oauth: false })),
      ).toEqual(notGranted);
      expect(
        await grant(await connection("conn_off", { status: "inactive" })),
      ).toEqual(notGranted);
      expect(
        await grant(await connection("conn_agent", { type: "VIRTUAL" })),
      ).toEqual(notGranted);
      await expect(grant("conn_missing")).rejects.toThrow("not found");
      // Another org's connection is not found here.
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES ('org_other', 'Other', 'org-other', now())
        ON CONFLICT (id) DO NOTHING
      `.execute(database.db);
      await expect(
        grant(
          await connection("conn_other_org", { organizationId: "org_other" }),
        ),
      ).rejects.toThrow("not found");
      expect(await rolePermissions()).toEqual(before);
    });

    it("only a connection id is accepted", () => {
      for (const connection_id of ["org_123_self", "*", "conn_"]) {
        for (const tool of [
          PERMISSION_REQUEST_GRANT_CONNECTION,
          PERMISSION_REQUEST_CONNECTION_GRANTEE,
          PERMISSION_REQUEST_ANNOUNCE_CONNECTION,
        ]) {
          expect(tool.inputSchema.safeParse({ connection_id }).success).toBe(
            false,
          );
        }
      }
    });

    describe("opened already connected, the bot's channel hears of it again", () => {
      const original = getSettings();
      const notices: unknown[] = [];
      const worker = Bun.serve({
        port: 0,
        fetch: async (req) => {
          if (new URL(req.url).pathname === "/api/studio/connected") {
            notices.push(await req.json());
          }
          return new Response(null, { status: 202 });
        },
      });
      beforeAll(() =>
        setGlobalSettings({
          ...original,
          channelsWorkers: {
            whatsapp: { url: worker.url.origin, token: "wa-token" },
          },
        }),
      );
      afterEach(() => {
        setSystemTime();
        notices.length = 0;
      });
      afterAll(() => {
        setGlobalSettings(original);
        worker.stop(true);
      });

      const announce = (connectionId: string, caller: Caller = owner) =>
        PERMISSION_REQUEST_ANNOUNCE_CONNECTION.handler(
          { connection_id: connectionId },
          makeCtx("PERMISSION_REQUEST_ANNOUNCE_CONNECTION", caller),
        );
      const grantee = async (connectionId: string, caller: Caller = owner) =>
        (
          await PERMISSION_REQUEST_CONNECTION_GRANTEE.handler(
            { connection_id: connectionId },
            makeCtx("PERMISSION_REQUEST_CONNECTION_GRANTEE", caller),
          )
        ).grantee;

      it("tells the worker once per call, and once in a while however often it's asked", async () => {
        const id = await connection("conn_announce");
        const before = await rolePermissions();
        // Asking who would get it tells and grants nothing.
        expect(await grantee(id)).toEqual({ id: BOT, name: BOT });
        expect(notices).toEqual([]);
        expect(await rolePermissions()).toEqual(before);
        const start = Date.now();
        expect(await announce(id)).toEqual({ announced: true });
        expect(notices).toEqual([
          {
            org_id: ORG_ID,
            connection_id: id,
            token_at: expect.any(String),
          },
        ]);
        // A reload, or a second tab: nothing more.
        expect(await announce(id, admin)).toEqual({ announced: false });
        expect(notices).toHaveLength(1);
        setSystemTime(new Date(start + 16_000));
        expect(await announce(id, admin)).toEqual({ announced: true });
        expect(notices).toHaveLength(2);
      });

      it("announces nothing it wouldn't grant, nor a token that no longer works", async () => {
        const id = await connection("conn_announce_refused");
        // A member, or the bot itself.
        for (const who of [member, { ...bot, method: "session" as const }]) {
          expect(await announce(id, who)).toEqual({ announced: false });
          expect(await grantee(id, who)).toBeNull();
        }
        await expect(
          announce(id, { ...owner, method: "apiKey" }),
        ).rejects.toThrow("signed in");
        await expect(
          grantee(id, { ...owner, method: "apiKey" }),
        ).rejects.toThrow("signed in");
        // Not a bot's, no OAuth token, turned off, or an agent.
        for (const other of [
          await connection("conn_announce_member", { createdBy: MEMBER }),
          await connection("conn_announce_no_oauth", { oauth: false }),
          await connection("conn_announce_off", { status: "inactive" }),
          await connection("conn_announce_agent", { type: "VIRTUAL" }),
        ]) {
          expect(await announce(other)).toEqual({ announced: false });
          expect(await grantee(other)).toBeNull();
        }
        // Expired with no way to refresh it.
        const expired = await connection("conn_announce_expired", {
          oauth: false,
        });
        await new DownstreamTokenStorage(database.db, vault).upsert({
          connectionId: expired,
          accessToken: "provider_token_expired",
          refreshToken: null,
          scope: null,
          expiresAt: new Date(Date.now() - 60_000),
          clientId: null,
          clientSecret: null,
          tokenEndpoint: null,
        });
        expect(await announce(expired)).toEqual({ announced: false });
        expect(await grantee(expired)).toBeNull();
        await expect(announce("conn_announce_missing")).rejects.toThrow(
          "not found",
        );
        expect(notices).toEqual([]);
        // None of these took the connection's turn.
        expect(await announce(id)).toEqual({ announced: true });
      });
    });

    describe("saving its token gives it to the bot before the bot hears of it", () => {
      const original = getSettings();
      /** Each notice, and what the role had of the connection by then. */
      const notices: { connection: string; role: string[] | undefined }[] = [];
      const worker = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const { connection_id } = (await req.json()) as {
            connection_id: string;
          };
          notices.push({
            connection: connection_id,
            role: (await rolePermissions())[connection_id],
          });
          return new Response(null, { status: 202 });
        },
      });
      beforeAll(() =>
        setGlobalSettings({
          ...original,
          channelsWorkers: {
            whatsapp: { url: worker.url.origin, token: "wa-token" },
          },
        }),
      );
      afterEach(() => {
        notices.length = 0;
      });
      afterAll(() => {
        setGlobalSettings(original);
        worker.stop(true);
      });

      /** The answer to saving a token, once the worker was told. */
      async function save(
        connectionId: string,
        caller: Caller = owner,
        change: (ctx: StudioContext) => void = () => {},
      ) {
        const told = notices.length;
        const ctx = makeCtx("", caller);
        change(ctx);
        const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
        app.use("*", async (c, next) => {
          c.set("studioContext", ctx);
          await next();
        });
        app.route("/", createDownstreamTokenRoutes());
        const res = await app.request(
          `/connections/${connectionId}/oauth-token`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accessToken: `saved_${connectionId}` }),
          },
        );
        expect(res.status).toBe(200);
        for (let i = 0; i < 250 && notices.length === told; i++) {
          await Bun.sleep(20);
        }
        const token = await new DownstreamTokenStorage(database.db, vault).get(
          connectionId,
        );
        expect(token?.accessToken).toBe(`saved_${connectionId}`);
        return (await res.json()) as {
          success: boolean;
          grant: { granted: boolean; grantee: unknown };
        };
      }
      const removeFromRole = async (connectionId: string) => {
        const { [connectionId]: _, ...rest } = await rolePermissions();
        await database.db
          .updateTable("organizationRole")
          .set({ permission: JSON.stringify(rest) })
          .where("organizationId", "=", ORG_ID)
          .where("role", "=", BOT_EXTRAS_ROLE)
          .execute();
      };

      it("for an owner or admin, and says so", async () => {
        for (const [id, who] of [
          ["conn_save_owner", owner],
          ["conn_save_admin", admin],
        ] as const) {
          await connection(id, { oauth: false });
          const before = await rolePermissions();
          expect(await save(id, who)).toMatchObject({
            success: true,
            grant: { granted: true, grantee: { id: BOT, name: BOT } },
          });
          expect(await rolePermissions()).toEqual(
            mergePermissions(before, { [id]: ["*"] }),
          );
          expect(notices).toEqual([{ connection: id, role: ["*"] }]);
          notices.length = 0;
        }
      });

      it("also when the OAuth proxy stored the token first", async () => {
        const id = await connection("conn_save_proxied");
        expect((await save(id)).grant.granted).toBe(true);
        expect(notices).toEqual([{ connection: id, role: ["*"] }]);
      });

      it("the page's announcement right after it isn't a second one", async () => {
        const id = await connection("conn_save_once", { oauth: false });
        await save(id);
        expect(
          await PERMISSION_REQUEST_ANNOUNCE_CONNECTION.handler(
            { connection_id: id },
            makeCtx("PERMISSION_REQUEST_ANNOUNCE_CONNECTION", owner),
          ),
        ).toEqual({ announced: false });
        expect(notices).toHaveLength(1);
      });

      it("saves and announces, granting nothing, for anyone the tool refuses", async () => {
        const id = await connection("conn_save_refused", { oauth: false });
        const before = await rolePermissions();
        for (const who of [
          member,
          // The bot itself, with its key or in a session.
          bot,
          { ...bot, method: "session" },
          // An owner's key or a token Studio issued isn't the person.
          { ...owner, method: "apiKey" },
        ] satisfies Caller[]) {
          expect((await save(id, who)).grant).toEqual(notGranted);
        }
        for (const method of ["studioJwt", "mcpOAuth"] as const) {
          const saved = await save(id, owner, (ctx) => {
            ctx.auth.method = method;
          });
          expect(saved.grant).toEqual(notGranted);
        }
        expect(notices).toEqual(
          Array(6).fill({ connection: id, role: undefined }),
        );
        // A person's connection, and one to this Studio.
        for (const other of [
          await connection("conn_save_person", {
            createdBy: MEMBER,
            oauth: false,
          }),
          await connection("conn_save_studio", {
            url: "https://studio.example.com/mcp/self",
            oauth: false,
          }),
        ]) {
          expect((await save(other)).grant).toEqual(notGranted);
        }
        expect(await rolePermissions()).toEqual(before);
      });

      it("saves and announces when the grant fails", async () => {
        const id = await connection("conn_save_failed", { oauth: false });
        const saved = await save(id, owner, (ctx) => {
          ctx.storage.permissionRequests = {
            connectionForGrant: async () => {
              throw new Error("database is down");
            },
          } as unknown as PermissionRequestStorage;
        });
        expect(saved).toMatchObject({ success: true, grant: notGranted });
        expect(notices).toEqual([{ connection: id, role: undefined }]);
      });

      it("authorizing again keeps the access, and never gives back what an admin took", async () => {
        const id = await connection("conn_save_again", { oauth: false });
        await database.db
          .updateTable("connections")
          .set({ metadata: JSON.stringify({ kept: true }) })
          .where("id", "=", id)
          .execute();
        await save(id);
        expect((await save(id, admin)).grant.granted).toBe(true);
        const stored = await new ConnectionStorage(database.db, vault).findById(
          id,
          ORG_ID,
        );
        expect(stored?.metadata).toMatchObject({ kept: true });

        await removeFromRole(id);
        // As after a failed refresh, which drops the token.
        await new DownstreamTokenStorage(database.db, vault).delete(id);
        notices.length = 0;
        expect((await save(id)).grant).toEqual(notGranted);
        expect(notices).toEqual([{ connection: id, role: undefined }]);
        // Asked for by hand, it is given.
        expect((await grant(id)).granted).toBe(true);
        expect((await rolePermissions())[id]).toEqual(["*"]);
      });

      it("one approved by request and then removed isn't given back either", async () => {
        const id = await connection("conn_save_approved", { oauth: false });
        const request = await create({
          kind: "role_grant",
          permissions: { [id]: ["LIST_ORDERS"] },
          reason: "Orders",
        });
        await decide(request.id, "approve", owner);
        // Some of its tools is what the admin chose: not widened.
        expect((await save(id)).grant).toEqual(notGranted);
        expect((await rolePermissions())[id]).toEqual(["LIST_ORDERS"]);
        await removeFromRole(id);
        expect((await save(id)).grant).toEqual(notGranted);
        expect((await rolePermissions())[id]).toBeUndefined();
      });
    });
  });
});
