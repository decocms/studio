/**
 * A message's channel origin bound to its thread, and the run that follows,
 * against real Postgres: what the org's bot may bind, what anyone else's
 * origin does (nothing), and what a run key minted from the bound thread
 * reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { HTTPException } from "hono/http-exception";
import { sql } from "kysely";
import { checkApiKeyPermission } from "../../../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../../auth/builtin-role-permission";
import { AccessControl } from "../../../core/access-control";
import type {
  BoundAuthClient,
  StudioContext,
} from "../../../core/studio-context";
import type { StudioDatabase } from "../../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../../../database/test-db-pg";
import { resolveRunAccess } from "../../../harnesses/resolve-run-access";
import { runScopeInputOf } from "../../../harnesses/run-access";
import { mcpKeyMetadata } from "../../../mcp-clients/virtual-mcp/mint-endpoint";
import { ChannelsStorage } from "../../../storage/channels";
import { OrganizationSettingsStorage } from "../../../storage/organization-settings";
import { TaskBoardStorage } from "../../../storage/task-board";
import {
  OrgScopedThreadStorage,
  SqlThreadStorage,
} from "../../../storage/threads";
import type { Permission } from "../../../storage/types";
import { CHANNELS_MESSAGE_LIST } from "../../../tools/channels";
import { bindMessageChannelOrigin } from "./channel-origin";

describe("a message's channel origin", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let taskBoard: TaskBoardStorage;
  let threads: OrgScopedThreadStorage;
  let conn: string;
  let otherOrgConn: string;
  const suffix = randomUUID().slice(0, 8);
  const userId = `user_${suffix}`;
  const orgId = `org_${suffix}`;
  const otherOrgId = `org_other_${suffix}`;
  const organization = { id: orgId, slug: `origin-${suffix}`, name: "Origin" };

  /** A member with `role` (the bot is `BOT_MEMBER_ROLE`), as the route has it. */
  const memberCtx = (role: string) => {
    const statementRole = role === BOT_MEMBER_ROLE ? "bot" : role;
    const boundAuth = {
      isApiKeyPrincipal: false,
      hasPermission: async (requested: Permission) =>
        resolveBuiltinRolePermission(
          statementRole,
          requested,
          getCachedBuiltinRoleStatements(),
        ) === "grant",
    } as unknown as BoundAuthClient;
    return {
      auth: { user: { id: userId, role } },
      organization: { ...organization, role },
      access: new AccessControl(
        userId,
        undefined,
        boundAuth,
        role,
        "self",
        undefined,
        orgId,
      ),
      storage: { channels, organizationSettings, taskBoard, threads },
    } as unknown as StudioContext;
  };

  /** A run key's caller: its allowlist and metadata, as `mintMcpEndpoint` stores them. */
  const keyCtx = (metadata: Record<string, unknown>) => {
    const allowlist: Permission = { self: ["CHANNELS_MESSAGE_LIST"] };
    const boundAuth = {
      isApiKeyPrincipal: true,
      hasPermission: async (requested: Permission) =>
        checkApiKeyPermission(allowlist, requested),
    } as unknown as BoundAuthClient;
    return {
      auth: {
        user: { id: userId },
        apiKey: { id: "key_run", name: "run", userId, metadata },
      },
      organization,
      access: new AccessControl(
        userId,
        "CHANNELS_MESSAGE_LIST",
        boundAuth,
        undefined,
        "self",
        undefined,
        orgId,
      ),
      storage: { channels, organizationSettings },
      orgFs: null,
    } as unknown as StudioContext;
  };

  const newThread = async () =>
    (await threads.get(
      (
        await threads.create({
          organization_id: orgId,
          created_by: userId,
          title: "chat",
        })
      ).id,
    ))!;

  const reread = async (id: string) => (await threads.get(id))!;

  const send = async (
    ctx: StudioContext,
    thread: { id: string; metadata?: Record<string, unknown> | null },
    origin: unknown,
  ) =>
    bindMessageChannelOrigin(ctx, {
      organizationId: orgId,
      thread,
      messageMetadata: {
        channel: {
          source: "whatsapp",
          conversation: "group",
          ...(origin === undefined ? {} : { origin }),
        },
      },
    });

  const refused = async (promise: Promise<unknown>, message: RegExp) => {
    const err = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HTTPException);
    expect((err as HTTPException).status).toBe(400);
    expect((err as HTTPException).message).toMatch(message);
  };

  const scopeOf = async (thread: {
    id: string;
    metadata?: Record<string, unknown> | null;
  }) =>
    (
      await resolveRunAccess(memberCtx("user"), {
        organization,
        thread,
        runClass: undefined,
      })
    ).conversations;

  const bot = () => memberCtx(BOT_MEMBER_ROLE);
  const origin1 = () => ({ connection: conn, conversation: "conv_1@g.us" });
  const origin2 = () => ({ connection: conn, conversation: "conv_2@g.us" });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    channels = new ChannelsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    taskBoard = new TaskBoardStorage(database.db);
    threads = new OrgScopedThreadStorage(
      new SqlThreadStorage(database.db),
      orgId,
    );
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@example.test`}, false, 'Origin test', ${now}, ${now})`.execute(
      database.db,
    );
    for (const [id, slug] of [
      [orgId, organization.slug],
      [otherOrgId, `origin-other-${suffix}`],
    ] as const) {
      await database.db
        .insertInto("organization")
        .values({ id, name: slug, slug, createdAt: now })
        .execute();
      await organizationSettings.upsert(id, {
        flags: { channels_enabled: true },
      });
    }
    const connect = async (org: string, externalId: string) => {
      const created = await channels.createConnection({
        organizationId: org,
        source: "whatsapp",
        externalId,
      });
      if (!created) throw new Error("connection not created");
      return created.connection.id;
    };
    conn = await connect(orgId, `+55001${suffix}`);
    otherOrgConn = await connect(otherOrgId, `+55002${suffix}`);
    const message = (conversation: string, id: string) => ({
      type: "message.upsert" as const,
      message: {
        id,
        conversation_id: conversation,
        ts: new Date("2026-01-01T00:00:00Z"),
        text: `in ${conversation}`,
      },
    });
    await channels.ingest(orgId, conn, [
      { type: "conversation.upsert", conversation: { id: "conv_1@g.us" } },
      { type: "conversation.upsert", conversation: { id: "conv_2@g.us" } },
      message("conv_1@g.us", "msg_1"),
      message("conv_2@g.us", "msg_2"),
    ] as Parameters<ChannelsStorage["ingest"]>[2]);
    await channels.ingest(otherOrgId, otherOrgConn, [
      { type: "conversation.upsert", conversation: { id: "conv_x@g.us" } },
    ] as Parameters<ChannelsStorage["ingest"]>[2]);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("from the bot, binds a conversation it reads and scopes the thread's runs", async () => {
    const thread = await newThread();
    expect(await send(bot(), thread, origin1())).toBe(true);
    const stored = await reread(thread.id);
    expect(stored.metadata.channel_origin).toEqual(origin1());
    expect(await scopeOf(stored)).toEqual({
      conversations: [`${conn}:conv_1@g.us`],
      canSend: true,
    });
  });

  it("from the bot, refuses a conversation no connection of the org holds", async () => {
    const thread = await newThread();
    await refused(
      send(bot(), thread, { connection: conn, conversation: "conv_9@g.us" }),
      /can't read/,
    );
    expect((await reread(thread.id)).metadata.channel_origin).toBeUndefined();
  });

  it("from the bot, refuses another org's connection", async () => {
    const thread = await newThread();
    await refused(
      send(bot(), thread, {
        connection: otherOrgConn,
        conversation: "conv_x@g.us",
      }),
      /can't read/,
    );
    expect((await reread(thread.id)).metadata.channel_origin).toBeUndefined();
  });

  it("from the bot, refuses an origin while channels are off", async () => {
    const thread = await newThread();
    await organizationSettings.upsert(orgId, {
      flags: { channels_enabled: false },
    });
    try {
      await refused(send(bot(), thread, origin1()), /can't read/);
    } finally {
      await organizationSettings.upsert(orgId, {
        flags: { channels_enabled: true },
      });
    }
  });

  it.each([
    ["no conversation", { connection: "conn_a" }],
    ["a connection id with ':'", { connection: "conn:a", conversation: "c" }],
    [
      "extra fields",
      { connection: "conn_a", conversation: "c", canSend: true },
    ],
    ["a string", "conn_a:conv_1"],
  ])("from the bot, refuses a malformed origin: %s", async (_case, origin) => {
    await refused(send(bot(), await newThread(), origin), /must be/);
  });

  it("from anyone else, is ignored and the run stays unscoped", async () => {
    for (const role of ["owner", "user"]) {
      const thread = await newThread();
      expect(await send(memberCtx(role), thread, origin1())).toBe(false);
      // Not even checked: one it can't read is ignored the same way.
      expect(
        await send(memberCtx(role), thread, {
          connection: otherOrgConn,
          conversation: "conv_x@g.us",
        }),
      ).toBe(false);
      const stored = await reread(thread.id);
      expect(stored.metadata.channel_origin).toBeUndefined();
      expect(await scopeOf(stored)).toBeUndefined();
    }
  });

  it("from the bot without an origin, the thread stays unscoped", async () => {
    const thread = await newThread();
    expect(await send(bot(), thread, undefined)).toBe(false);
    expect(
      await bindMessageChannelOrigin(bot(), {
        organizationId: orgId,
        thread,
        messageMetadata: undefined,
      }),
    ).toBe(false);
    expect(await scopeOf(await reread(thread.id))).toBeUndefined();
  });

  it("a later message keeps the first origin: another is refused, none keeps it", async () => {
    const thread = await newThread();
    await send(bot(), thread, origin1());
    const bound = await reread(thread.id);
    await refused(
      send(bot(), bound, origin2()),
      /another channel conversation/,
    );
    expect(await send(bot(), bound, origin1())).toBe(false);
    expect(await send(bot(), bound, undefined)).toBe(false);
    // A person's later message can't move or drop it either.
    expect(await send(memberCtx("owner"), bound, origin2())).toBe(false);
    const after = await reread(thread.id);
    expect(after.metadata.channel_origin).toEqual(origin1());
    expect(await scopeOf(after)).toEqual({
      conversations: [`${conn}:conv_1@g.us`],
      canSend: true,
    });
  });

  it("two first messages naming different conversations bind only one", async () => {
    const thread = await newThread();
    const results = await Promise.allSettled([
      send(bot(), thread, origin1()),
      send(bot(), thread, origin2()),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const stored = (await reread(thread.id)).metadata.channel_origin;
    expect([origin1(), origin2()]).toContainEqual(
      stored as ReturnType<typeof origin1>,
    );
  });

  it("a key minted for the scoped run reads its conversation and no other", async () => {
    const thread = await newThread();
    await send(bot(), thread, origin1());
    const access = await resolveRunAccess(memberCtx("user"), {
      organization,
      thread: await reread(thread.id),
      runClass: undefined,
    });
    const key = {
      organization,
      target: "thread" as const,
      threadId: thread.id,
    };
    const read = async (
      metadata: Record<string, unknown>,
      conversation: string,
    ) =>
      (
        await CHANNELS_MESSAGE_LIST.handler(
          CHANNELS_MESSAGE_LIST.inputSchema.parse({
            connection_id: conn,
            conversation_id: conversation,
          }),
          keyCtx(metadata),
        )
      ).messages.map((m) => m.id);

    const scoped = mcpKeyMetadata({
      ...key,
      runScope: runScopeInputOf(access),
    });
    expect(await read(scoped, "conv_1@g.us")).toEqual(["msg_1"]);
    expect(await read(scoped, "conv_2@g.us")).toEqual([]);
    // The same key without the scope reads both, as every run key did.
    const unscoped = mcpKeyMetadata(key);
    expect(await read(unscoped, "conv_2@g.us")).toEqual(["msg_2"]);
  });
});
