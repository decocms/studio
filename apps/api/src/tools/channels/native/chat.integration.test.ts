process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHmac } from "node:crypto";
import { sql } from "kysely";
import { auth } from "../../../auth";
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
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../../database/test-db-pg";
import { CredentialVault } from "../../../encryption/credential-vault";
import { createApp } from "../../../api/app";
import { getSettings } from "../../../settings";
import { ChannelCredentialStorage } from "../../../storage/channel-credentials";
import { ChannelsStorage } from "../../../storage/channels";
import { OrganizationSettingsStorage } from "../../../storage/organization-settings";
import type { Permission } from "../../../storage/types";
import { CHANNELS_CONNECTION_CREATE, CHANNELS_MESSAGE_LIST } from "../index";
import { READER_NOT_IN_ROOM } from "./chat";
import { __setDecoChatForTesting } from "./chat-client";

const ORG_ID = "org_123";
const USER_ID = "user_1";
const SECRET = "example-signing-secret-0123456789abcdefghijk";
const BOT_ID = "0123456789abcdef";
const ROOM = "room_example";

const sign = (body: string, delivery: string, secret = SECRET, skewS = 0) => {
  const timestamp = String(Math.floor(Date.now() / 1000) + skewS);
  return {
    "x-deco-timestamp": timestamp,
    "x-deco-signature": `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:${body}`).digest("hex")}`,
    "x-deco-delivery-id": delivery,
  };
};

const line = (
  id: number,
  from: { kind: string; name: string } = { kind: "person", name: "Ana" },
) =>
  JSON.stringify({
    event_id: `evt-${id}`,
    type: "message",
    room: ROOM,
    thread: "main",
    agent_id: "a_example",
    message: { id, text: `@bot line ${id}`, ts: Date.now(), from },
  });

describe("the deco.chat channel", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let channels: ChannelsStorage;
  let credentials: ChannelCredentialStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let connectionId: string;

  const owner: BoundAuthClient = {
    isApiKeyPrincipal: false,
    hasPermission: async (requested: Permission) =>
      resolveBuiltinRolePermission(
        "owner",
        requested,
        getCachedBuiltinRoleStatements(),
      ) === "grant",
  } as unknown as BoundAuthClient;

  const makeCtx = (toolName: string): StudioContext =>
    ({
      auth: {
        user: { id: USER_ID, email: "member@example.com", role: "owner" },
      },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        USER_ID,
        toolName,
        owner,
        "owner",
        "self",
        undefined,
        ORG_ID,
      ),
      storage: {
        channels,
        organizationSettings,
        channelCredentials: credentials,
      },
      db: database.db,
      orgFs: null,
      baseUrl: "https://studio.example.com",
    }) as unknown as StudioContext;

  const deliver = (body: string, headers: Record<string, string>) =>
    app.fetch(
      new Request(
        `http://test/api/_channels/native/chat/${connectionId}/webhook`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        },
      ),
    );

  const stored = () =>
    database.db
      .selectFrom("channels.messages")
      .select(["external_id", "conversation_id", "addressed", "author_name"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();

  const listMessages = () =>
    CHANNELS_MESSAGE_LIST.handler(
      {
        connection_id: connectionId,
        conversation_id: ROOM,
        limit: 50,
      },
      makeCtx("CHANNELS_MESSAGE_LIST"),
    );

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-chat', ${USER_ID}, ${ORG_ID}, 'owner', ${new Date().toISOString()})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    credentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault(getSettings().encryptionKey),
    );
    organizationSettings = new OrganizationSettingsStorage(database.db);
    await organizationSettings.upsert(ORG_ID, {
      flags: { channels_enabled: true },
    });
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    app = await createApp({ database, disableNats: true });

    const created = await CHANNELS_CONNECTION_CREATE.handler(
      { source: "chat", name: "Example bot" },
      makeCtx("CHANNELS_CONNECTION_CREATE"),
    );
    connectionId = created.connection.id;
    await credentials.set(ORG_ID, connectionId, {
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: SECRET,
    });
  });

  afterEach(async () => {
    __setDecoChatForTesting(null);
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
  });

  it("is created with no credential nor external id, and with no token", async () => {
    const created = await CHANNELS_CONNECTION_CREATE.handler(
      { source: "chat" },
      makeCtx("CHANNELS_CONNECTION_CREATE"),
    );
    expect(created.connection.source).toBe("chat");
    expect(created.token).toBeUndefined();
    await expect(
      CHANNELS_CONNECTION_CREATE.handler(
        { source: "chat", external_id: BOT_ID },
        makeCtx("CHANNELS_CONNECTION_CREATE"),
      ),
    ).rejects.toThrow("takes no `credentials` nor `external_id`");
  });

  it("stores a line sent to the bot once, in the room's row, and nothing for a bot's line", async () => {
    const body = line(42);
    const first = await deliver(body, sign(body, "evt-42"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ accepted: 2 });
    const again = await deliver(body, sign(body, "evt-42"));
    expect(await again.json()).toEqual({ accepted: 0, duplicate: true });
    // The id is the signed body's: a new X-Deco-Delivery-Id is no new delivery.
    const replayed = await deliver(body, sign(body, "evt-replayed"));
    expect(await replayed.json()).toEqual({ accepted: 0, duplicate: true });
    expect(await stored()).toEqual([
      {
        external_id: "42",
        conversation_id: ROOM,
        addressed: true,
        author_name: "Ana",
      },
    ]);
    expect(
      await channels.holdsConversation(
        ORG_ID,
        { connectionId, conversationId: ROOM },
        null,
      ),
    ).toBe(true);

    const fromBot = line(43, { kind: "bot", name: "another bot" });
    const ignored = await deliver(fromBot, sign(fromBot, "evt-43"));
    expect(await ignored.json()).toEqual({ accepted: 0 });
    expect(await stored()).toHaveLength(1);
  });

  it("refuses a delivery signed with another secret", async () => {
    const body = line(44);
    const res = await deliver(body, sign(body, "evt-44", "another-secret"));
    expect(res.status).toBe(401);
    expect(await stored()).toEqual([]);
  });

  it("refuses a delivery signed more than 5 minutes ago", async () => {
    const body = line(45);
    const res = await deliver(body, sign(body, "evt-45", SECRET, -301));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Stale delivery" });
    expect(await stored()).toEqual([]);
  });

  const withReader = () =>
    credentials.set(ORG_ID, connectionId, {
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: SECRET,
      reader_access_token: "access-example",
      reader_expires_at: String(Date.now() + 3_600_000),
    });

  const roomTitle = async () =>
    (
      await database.db
        .selectFrom("channels.conversations")
        .select("title")
        .where("connection_id", "=", connectionId)
        .where("external_id", "=", ROOM)
        .executeTakeFirst()
    )?.title;

  it("an install makes the room a conversation", async () => {
    const body = JSON.stringify({
      event_id: "evt-i",
      type: "installed",
      room: ROOM,
      agent_id: "a_example",
    });
    const res = await deliver(body, sign(body, "evt-i"));
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(
      await channels.holdsConversation(
        ORG_ID,
        { connectionId, conversationId: ROOM },
        null,
      ),
    ).toBe(true);
    // No reader: the room keeps its id only.
    expect(await roomTitle()).toBeNull();
  });

  it("an install with a reader stores the room's title", async () => {
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input) =>
        new URL(input).pathname.endsWith("/bots")
          ? Response.json({ bots: [{ id: BOT_ID }] })
          : Response.json({ kind: "room", room: ROOM, title: "Launch room" }),
    });
    await withReader();
    const body = JSON.stringify({
      event_id: "evt-t",
      type: "installed",
      room: ROOM,
      agent_id: "a_example",
    });
    const res = await deliver(body, sign(body, "evt-t"));
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(await roomTitle()).toBe("Launch room");
  });

  it("lists what it stored without a reader, and reads deco.chat live with one", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    expect((await listMessages()).messages.map((m) => m.id)).toEqual(["42"]);

    const seen: string[] = [];
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input) => {
        const path = new URL(input).pathname;
        seen.push(path);
        if (path.endsWith("/bots")) {
          return Response.json({ bots: [{ id: BOT_ID }] });
        }
        if (path.endsWith("/room")) {
          return Response.json({
            names: { "person@example.com": "Ana" },
            uids: { "person@example.com": "u123" },
          });
        }
        return Response.json({
          thread: "main",
          acks: [],
          more: false,
          messages: [40, 41, 42].map((id) => ({
            id,
            thread: "main",
            author: "person@example.com",
            ts: Date.now(),
            text: `line ${id}`,
          })),
        });
      },
    });
    await withReader();
    const live = await listMessages();
    expect(live.messages.map((m) => m.id)).toEqual(["42", "41", "40"]);
    // A name, never the member's email.
    expect(live.messages.map((m) => m.author_name)).toEqual([
      "Ana",
      "Ana",
      "Ana",
    ]);
    expect(live.messages.map((m) => m.author_id)).toEqual([
      "u123",
      "u123",
      "u123",
    ]);
    expect(live.notice).toBeUndefined();
    expect(seen).toEqual([
      `/api/books/${ROOM}/bots`,
      `/api/books/${ROOM}/messages`,
      `/api/books/${ROOM}/room`,
    ]);

    // A room the connection doesn't hold is never read.
    const other = await CHANNELS_MESSAGE_LIST.handler(
      { connection_id: connectionId, conversation_id: "room_other", limit: 50 },
      makeCtx("CHANNELS_MESSAGE_LIST"),
    );
    expect(other.messages).toEqual([]);
    expect(seen).toHaveLength(3);
  });

  it("a reader who isn't in the room: what it stored, the reason, and the reader kept", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async () => Response.json({ error: "forbidden" }, { status: 403 }),
    });
    await withReader();
    const listed = await listMessages();
    expect(listed.messages.map((m) => [m.id, m.author_name])).toEqual([
      ["42", "Ana"],
    ]);
    expect(listed.notice).toBe(READER_NOT_IN_ROOM);
    expect(await credentials.get(ORG_ID, connectionId)).toMatchObject({
      reader_access_token: "access-example",
    });
  });

  const listPage = (before?: string) =>
    CHANNELS_MESSAGE_LIST.handler(
      { connection_id: connectionId, conversation_id: ROOM, limit: 2, before },
      makeCtx("CHANNELS_MESSAGE_LIST"),
    );

  it("a page after one read from storage continues in storage, never at deco.chat", async () => {
    for (const id of [40, 41, 42]) {
      const body = line(id);
      await deliver(body, sign(body, `evt-${id}`));
    }
    const first = await listPage();
    expect(first.messages.map((m) => m.id)).toEqual(["42", "41"]);
    expect(first.next_before).not.toBeNull();
    const cursor = first.next_before ?? "";
    // No reader.
    const second = await listPage(cursor);
    expect(second.messages.map((m) => m.id)).toEqual(["40"]);
    expect(second.next_before).toBeNull();

    // A reader deco.chat refuses: the first page falls back to storage, and
    // its cursor isn't sent to deco.chat.
    const seen: string[] = [];
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input) => {
        seen.push(new URL(input).pathname);
        return Response.json({ error: "forbidden" }, { status: 403 });
      },
    });
    await withReader();
    expect((await listPage()).notice).toBe(READER_NOT_IN_ROOM);
    const calls = seen.length;
    const again = await listPage(cursor);
    expect(again.messages.map((m) => m.id)).toEqual(["40"]);
    expect(seen).toHaveLength(calls);
  });

  it("a page after one read live is read live", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    const befores: (string | null)[] = [];
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname.endsWith("/bots")) {
          return Response.json({ bots: [{ id: BOT_ID }] });
        }
        if (url.pathname.endsWith("/room")) {
          return Response.json({
            names: { "person@example.com": "Ana" },
            uids: { "person@example.com": "u123" },
          });
        }
        const before = url.searchParams.get("before");
        befores.push(before);
        const ids = before === null ? [41, 42] : [40];
        return Response.json({
          thread: "main",
          acks: [],
          more: before === null,
          messages: ids.map((id) => ({
            id,
            thread: "main",
            author: "person@example.com",
            ts: Date.now(),
            text: `line ${id}`,
          })),
        });
      },
    });
    await withReader();
    const first = await listPage();
    expect(first.messages.map((m) => m.id)).toEqual(["42", "41"]);
    expect(first.next_before).toBe("41");
    const second = await listPage("41");
    expect(second.messages.map((m) => m.id)).toEqual(["40"]);
    expect(second.next_before).toBeNull();
    expect(befores).toEqual([null, "41"]);
  });

  it("refuses a cursor neither deco.chat nor storage wrote", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    await expect(listPage("not-a-cursor")).rejects.toThrow(
      "`before` isn't a cursor of this deco.chat conversation.",
    );
  });

  it("the reader's callback takes only the state its link kept, from the Studio user who asked for it", async () => {
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async () =>
        Response.json({
          access_token: "access-example",
          refresh_token: "refresh-example",
          expires_in: 3600,
        }),
    });
    // A cookie names a Studio session: `session=<user id>`.
    vi.spyOn(auth.api, "getSession").mockImplementation((async ({
      headers,
    }: {
      headers: Headers;
    }) => {
      const id = /^session=(\S+)$/.exec(headers.get("cookie") ?? "")?.[1];
      return id
        ? {
            user: {
              id,
              email: `${id}@example.com`,
              name: id,
              emailVerified: true,
            },
            session: { activeOrganizationId: null, impersonatedBy: null },
          }
        : null;
    }) as never);
    const link = (nonce: string) =>
      credentials.set(ORG_ID, connectionId, {
        bot_id: BOT_ID,
        reader_client_id: "client-example",
        reader_redirect_uri:
          "https://studio.example.com/api/_channels/native/chat/oauth/callback",
        reader_state: nonce,
        reader_state_user: USER_ID,
        reader_verifier: "verifier-example",
        reader_state_expires_at: String(Date.now() + 60_000),
      });
    const callback = (state: string, user?: string) =>
      app.fetch(
        new Request(
          `http://test/api/_channels/native/chat/oauth/callback?code=code-example&state=${encodeURIComponent(state)}`,
          user ? { headers: { cookie: `session=${user}` } } : undefined,
        ),
      );
    const connected = async () =>
      (await credentials.get(ORG_ID, connectionId))?.reader_access_token;

    // No session, or another user's: refused, and the link is used up.
    for (const user of [undefined, "user_other"]) {
      await link("nonce-example");
      const refused = await callback(`${connectionId}.nonce-example`, user);
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain(connectionId);
      expect(
        (await callback(`${connectionId}.nonce-example`, USER_ID)).status,
      ).toBe(400);
      expect(await connected()).toBeUndefined();
    }

    await link("nonce-example");
    expect((await callback(`${connectionId}.forged`, USER_ID)).status).toBe(
      400,
    );
    expect((await callback("chan_missing.nonce-example", USER_ID)).status).toBe(
      400,
    );
    const ok = await callback(`${connectionId}.nonce-example`, USER_ID);
    expect(ok.status).toBe(200);
    expect(await credentials.get(ORG_ID, connectionId)).toMatchObject({
      reader_access_token: "access-example",
      reader_refresh_token: "refresh-example",
    });
    expect(
      (await callback(`${connectionId}.nonce-example`, USER_ID)).status,
    ).toBe(400);
  });
});
