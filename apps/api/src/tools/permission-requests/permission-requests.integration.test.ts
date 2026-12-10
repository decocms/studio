import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
import { DownstreamTokenStorage } from "../../storage/downstream-token";
import {
  mergePermissions,
  PermissionRequestStorage,
} from "../../storage/permission-requests";
import type { Permission } from "../../storage/types";
import {
  PERMISSION_REQUEST_CLAIM_KEY,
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
const BOT_ROLE = "bot";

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
              expiresAt: new Date(Date.now() + Number(body.expiresIn) * 1000),
            };
          },
        },
      },
      storage: { permissionRequests },
      db: database.db,
    } as unknown as StudioContext;
  }

  const bot: Caller = {
    userId: BOT,
    role: BOT_ROLE,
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
      .where("role", "=", BOT_ROLE)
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
      [BOT, BOT_ROLE],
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
      VALUES ('role-bot', ${ORG_ID}, ${BOT_ROLE},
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

  it("a role grant adds to the requester's custom role, and only an admin approves it", async () => {
    const { id } = await create({
      kind: "role_grant",
      permissions: {
        self: ["CHANNELS_MESSAGE_SEARCH", "CHANNELS_MESSAGE_LIST"],
      },
      reason: "Asked for this every day",
    });
    expect((await get(id, owner)).request.target_role).toBe(BOT_ROLE);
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
      await sql`UPDATE member SET role = ${BOT_ROLE} WHERE "userId" = ${BOT}`.execute(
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

  describe("connecting a connection a bot created grants it to the bot", () => {
    const SEVEN_DAYS = 7 * 24 * 60 * 60;

    async function connection(
      id: string,
      opts: {
        createdBy?: string;
        type?: "HTTP" | "VIRTUAL";
        status?: "active" | "inactive";
        oauth?: boolean;
      } = {},
    ) {
      const now = new Date().toISOString();
      await database.db
        .insertInto("connections")
        .values({
          id,
          organization_id: ORG_ID,
          created_by: opts.createdBy ?? BOT,
          title: id,
          connection_type: opts.type ?? "HTTP",
          connection_url:
            opts.type === "VIRTUAL" ? "virtual://vmcp_1" : "https://mcp.test",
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
    const requestsFor = async (connectionId: string) =>
      (
        await database.db
          .selectFrom("permission_requests")
          .select(["id", "status", "permissions"])
          .where("requester_user_id", "=", BOT)
          .execute()
      ).filter((r) => connectionId in r.permissions);

    it("approves every tool of it for 7 days, and the bot claims the key", async () => {
      const id = await connection("conn_grant_new");
      const before = minted.length;
      const result = await grant(id);
      expect(result).toMatchObject({
        granted: true,
        grantee: { id: BOT, name: BOT },
      });
      expect(minted.length).toBe(before + 1);
      expect(minted.at(-1)).toMatchObject({
        userId: BOT,
        permissions: { [id]: ["*"] },
        expiresIn: SEVEN_DAYS,
        metadata: { permissionRequestId: result.request_id },
      });
      const { request } = await get(result.request_id ?? "", owner);
      expect(request).toMatchObject({
        status: "approved",
        kind: "temporary_grant",
        permissions: { [id]: ["*"] },
        duration_seconds: SEVEN_DAYS,
        decided_by: { id: OWNER },
      });
      // The bot finds it among its own and claims it.
      const mine = await PERMISSION_REQUEST_LIST.handler(
        { scope: "mine", limit: 50 },
        makeCtx("PERMISSION_REQUEST_LIST", bot),
      );
      expect(mine.requests.map((r) => r.id)).toContain(result.request_id ?? "");
      expect((await claim(result.request_id ?? "")).api_key).toMatch(
        /^sk_secret_/,
      );
    });

    it("connecting again keeps the grant in force instead of stacking another", async () => {
      const id = await connection("conn_grant_twice");
      const first = await grant(id);
      const count = minted.length;
      const second = await grant(id, admin);
      expect(second).toMatchObject({
        granted: true,
        request_id: first.request_id,
      });
      expect(minted.length).toBe(count);
      // Claimed or not, it is the same grant.
      await claim(first.request_id ?? "");
      expect((await grant(id)).request_id).toBe(first.request_id);
      expect(minted.length).toBe(count);
      expect(await requestsFor(id)).toHaveLength(1);
    });

    it("two connects at once mint one key", async () => {
      const id = await connection("conn_grant_race");
      const count = minted.length;
      const [a, b] = await Promise.all([grant(id), grant(id, admin)]);
      expect(a.request_id).toBe(b.request_id);
      expect(minted.length).toBe(count + 1);
    });

    it("grants again once the key expired or was revoked", async () => {
      const id = await connection("conn_grant_renew");
      const first = await grant(id);
      await database.db
        .updateTable("permission_requests")
        .set({ granted_key_expires_at: new Date(Date.now() - 1000) })
        .where("id", "=", first.request_id ?? "")
        .execute();
      const second = await grant(id);
      expect(second.granted).toBe(true);
      expect(second.request_id).not.toBe(first.request_id);

      const { request } = await get(second.request_id ?? "", owner);
      await sql`DELETE FROM apikey WHERE id = ${request.granted_key?.id ?? ""}`.execute(
        database.db,
      );
      const third = await grant(id);
      expect(third.request_id).not.toBe(second.request_id);
    });

    it("approves the bot's pending request for that connection alone", async () => {
      const id = await connection("conn_grant_pending");
      const { id: pendingId } = await create({
        kind: "temporary_grant",
        whole_connections: [id],
        reason: "Publish the site",
        duration_minutes: 7 * 24 * 60,
      });
      // Asks for more than this connection: not what connecting it approves.
      const { id: widerId } = await create({
        kind: "temporary_grant",
        permissions: { self: ["CHANNELS_MESSAGE_SEARCH"] },
        whole_connections: [id],
        reason: "More than the connection",
      });
      const result = await grant(id);
      expect(result.request_id).toBe(pendingId);
      expect((await get(pendingId, owner)).request).toMatchObject({
        status: "approved",
        decided_by: { id: OWNER },
      });
      expect((await get(widerId, owner)).request.status).toBe("pending");
      expect(minted.at(-1)).toMatchObject({
        userId: BOT,
        permissions: { [id]: ["*"] },
        metadata: { permissionRequestId: pendingId },
      });
    });

    it("a failed mint leaves nothing behind, or the pending request as it was asked", async () => {
      const id = await connection("conn_grant_retry");
      failMint = true;
      await expect(grant(id)).rejects.toThrow("mint failed");
      expect(await requestsFor(id)).toHaveLength(0);

      const { id: pendingId } = await create({
        kind: "temporary_grant",
        permissions: { [id]: ["ONE_TOOL"] },
        reason: "One tool",
      });
      await expect(grant(id)).rejects.toThrow("mint failed");
      failMint = false;
      expect((await get(pendingId, owner)).request).toMatchObject({
        status: "pending",
        permissions: { [id]: ["ONE_TOOL"] },
        duration_seconds: 3600,
        decided_by: null,
      });
      expect((await grant(id)).request_id).toBe(pendingId);
      expect(await requestsFor(id)).toHaveLength(1);
    });

    it("a pending request for part of the connection is widened, not stacked on", async () => {
      const id = await connection("conn_grant_narrow");
      const { id: pendingId } = await create({
        kind: "temporary_grant",
        permissions: { [id]: ["ONE_TOOL"] },
        reason: "One tool",
      });
      const count = minted.length;
      expect((await grant(id)).request_id).toBe(pendingId);
      expect((await get(pendingId, owner)).request).toMatchObject({
        status: "approved",
        permissions: { [id]: ["*"] },
        duration_seconds: SEVEN_DAYS,
      });
      expect(minted.at(-1)).toMatchObject({
        permissions: { [id]: ["*"] },
        expiresIn: SEVEN_DAYS,
      });
      expect((await grant(id)).request_id).toBe(pendingId);
      expect(minted.length).toBe(count + 1);
    });

    it("a grant about to end is renewed", async () => {
      const id = await connection("conn_grant_short");
      const first = await grant(id);
      await database.db
        .updateTable("permission_requests")
        .set({ granted_key_expires_at: new Date(Date.now() + 5 * 60_000) })
        .where("id", "=", first.request_id ?? "")
        .execute();
      const second = await grant(id);
      expect(second.granted).toBe(true);
      expect(second.request_id).not.toBe(first.request_id);
    });

    it("never grants a connection holding a token this Studio issued", async () => {
      const id = await connection("conn_to_studio");
      const now = new Date();
      await sql`
        INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "createdAt", "updatedAt")
        VALUES ('app_1', 'client', 'client_1', 'https://studio.example.com/cb', 'public', ${now}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes, "createdAt", "updatedAt")
        VALUES ('oat_1', ${`provider_token_${id}`}, 'refresh_1', ${now}, ${now}, 'client_1', ${OWNER}, 'openid', ${now}, ${now})
      `.execute(database.db);
      const count = minted.length;
      expect(await grant(id)).toEqual({
        granted: false,
        request_id: null,
        grantee: null,
      });
      expect(minted.length).toBe(count);
    });

    it("grants nothing when it isn't the bot's or the caller couldn't approve it", async () => {
      const notGranted = { granted: false, request_id: null, grantee: null };
      const count = minted.length;
      // Created by a person, not a bot.
      expect(
        await grant(await connection("conn_by_member", { createdBy: MEMBER })),
      ).toEqual(notGranted);
      const id = await connection("conn_grant_refused");
      // A member who doesn't hold the connection's tools.
      expect(await grant(id, member)).toEqual(notGranted);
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
      expect(minted.length).toBe(count);
      expect(await requestsFor(id)).toHaveLength(0);
    });

    it("only a connection id is accepted", () => {
      for (const connection_id of ["org_123_self", "*", "conn_"]) {
        expect(
          PERMISSION_REQUEST_GRANT_CONNECTION.inputSchema.safeParse({
            connection_id,
          }).success,
        ).toBe(false);
      }
    });
  });
});
