process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash, createHmac } from "node:crypto";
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
import { clearRefreshBackoff } from "../../../oauth/token-refresh";
import { getSettings } from "../../../settings";
import { ChannelsStorage } from "../../../storage/channels";
import { CredentialStorage } from "../../../storage/credentials";
import { OAuthPkceStateStorage } from "../../../storage/oauth-pkce-states";
import { OrganizationSettingsStorage } from "../../../storage/organization-settings";
import type { Permission } from "../../../storage/types";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_CONNECTION_CREATE,
  CHANNELS_MESSAGE_LIST,
} from "../index";
import { READER_NOT_IN_ROOM } from "./chat";
import { __setDecoChatForTesting } from "./chat-client";
import { webhookScope } from "./webhook";

const ORG_ID = "org_123";
const USER_ID = "user_1";
const SECRET = "example-signing-secret-0123456789abcdefghijk";
const BOT_ID = "0123456789abcdef";
const ROOM = "room_example";
const DECO_CHAT = "https://chat.example.com";
const TOKEN_ENDPOINT = `${DECO_CHAT}/oauth/token`;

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
  let credentials: CredentialStorage;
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
        credentials,
        oauthPkceStates: new OAuthPkceStateStorage(database.db),
      },
      db: database.db,
      orgFs: null,
      baseUrl: "https://studio.example.com",
    }) as unknown as StudioContext;

  const action = (
    tool: string,
    args: Record<string, unknown> = {},
    id = connectionId,
  ) =>
    CHANNELS_ACTION_CALL.handler(
      { connection_id: id, tool, arguments: args },
      makeCtx("CHANNELS_ACTION_CALL"),
    ).then((out) => out.result as Record<string, unknown>);

  const saveBot = (id: string, token = "bot-token-example") =>
    action("save_bot", { bot_id: BOT_ID, token, signing_secret: SECRET }, id);

  const connect = async () =>
    (
      await CHANNELS_CONNECTION_CREATE.handler(
        { source: "chat", name: "Example bot" },
        makeCtx("CHANNELS_CONNECTION_CREATE"),
      )
    ).connection.id;

  /** Where a connection's credential for `name` is. */
  const purpose = (name: string, id = connectionId) => ({
    organizationId: ORG_ID,
    connectionId: id,
    purpose: name,
  });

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
    credentials = new CredentialStorage(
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
    clearRefreshBackoff();

    connectionId = await connect();
    await saveBot(connectionId);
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

  it("save_bot makes the bot the connection's account, and rotates its token", async () => {
    await saveBot(connectionId, "new-token");
    expect(await action("setup_status")).toMatchObject({
      bot_saved: true,
      bot_id: BOT_ID,
    });
    expect((await channels.connectionPolicy(connectionId))?.externalId).toBe(
      BOT_ID,
    );
    expect((await credentials.read(purpose("api")))?.secret).toBe("new-token");
    expect((await credentials.read(purpose("webhook")))?.secret).toBe(SECRET);
  });

  it("save_bot refuses a bot that another connection of the organization has", async () => {
    const other = await connect();
    await expect(saveBot(other)).rejects.toThrow(
      `Another channel of this organization is already connected to ${BOT_ID}`,
    );
    expect(await action("setup_status", {}, other)).toMatchObject({
      bot_saved: false,
      bot_id: null,
    });
  });

  it("a delivery's scope reaches only the credentials of its connection", async () => {
    const other = await connect();
    const theirs = await credentials.save(purpose("reader", other), {
      type: "token",
      secret: "theirs",
      createdBy: null,
    });
    const grant = await credentials.get(theirs ?? "");
    if (!grant) throw new Error("credential not saved");
    const scoped = webhookScope(
      { channels, credentials },
      { organizationId: ORG_ID, connectionId },
    ).storage.credentials;

    for (const reach of [
      () => scoped.read(purpose("reader", other)),
      () => scoped.get(grant.connectionId),
      () => scoped.replaceIfUnchanged(grant, { ...grant, expiresAt: null }),
      () => scoped.deleteIfUnchanged(grant),
    ]) {
      await expect(reach()).rejects.toThrow("Outside the delivery's");
    }
    expect((await credentials.read(purpose("reader", other)))?.secret).toBe(
      "theirs",
    );

    const own = await scoped.read(purpose("api"));
    expect((await scoped.get(own?.id ?? ""))?.accessToken).toBe(
      "bot-token-example",
    );
  });

  it("stores a line sent to the bot once, in the room's row, and nothing for a bot's line", async () => {
    const body = line(42);
    const first = await deliver(body, sign(body, "evt-42"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ accepted: 2 });
    // Before DBOS is up a redelivery is handled again; the store is
    // idempotent.
    const again = await deliver(body, sign(body, "evt-42"));
    expect(again.status).toBe(200);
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

  const withReader = (expiresAt = new Date(Date.now() + 3_600_000)) =>
    credentials.save(purpose("reader"), {
      type: "oauth",
      secret: "access-1",
      refreshToken: "refresh-1",
      scope: null,
      expiresAt,
      clientId: "client-example",
      clientSecret: null,
      tokenEndpoint: TOKEN_ENDPOINT,
      createdBy: USER_ID,
    });

  /** deco.chat's answers to the shared refresh; gives the tokens it was sent. */
  const onRefresh = (answer: () => Response) => {
    const sent: (string | null)[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) !== TOKEN_ENDPOINT) return real(input, init);
      sent.push(new URLSearchParams(String(init?.body)).get("refresh_token"));
      return answer();
    }) as typeof fetch);
    return sent;
  };
  const renewed = () =>
    Response.json({
      access_token: "access-2",
      refresh_token: "refresh-2",
      expires_in: 3600,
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

  it("an install with a reader stores the room's title, renewing an expired login", async () => {
    __setDecoChatForTesting({
      origin: DECO_CHAT,
      fetch: async (input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== "Bearer access-2")
          return new Response("", { status: 401 });
        return new URL(input).pathname.endsWith("/bots")
          ? Response.json({ bots: [{ id: BOT_ID }] })
          : Response.json({ kind: "room", room: ROOM, title: "Launch room" });
      },
    });
    await withReader(new Date(0));
    const refreshes = onRefresh(renewed);
    const body = JSON.stringify({
      event_id: "evt-t",
      type: "installed",
      room: ROOM,
      agent_id: "a_example",
    });
    const res = await deliver(body, sign(body, "evt-t"));
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(await roomTitle()).toBe("Launch room");
    expect(refreshes).toEqual(["refresh-1"]);
  });

  it("lists what it stored without a reader, and reads deco.chat live with one", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    expect((await listMessages()).messages.map((m) => m.id)).toEqual(["42"]);

    const seen: string[] = [];
    __setDecoChatForTesting({
      origin: DECO_CHAT,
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
      origin: DECO_CHAT,
      fetch: async () => Response.json({ error: "forbidden" }, { status: 403 }),
    });
    await withReader();
    const listed = await listMessages();
    expect(listed.messages.map((m) => [m.id, m.author_name])).toEqual([
      ["42", "Ana"],
    ]);
    expect(listed.notice).toBe(READER_NOT_IN_ROOM);
    expect((await credentials.read(purpose("reader")))?.secret).toBe(
      "access-1",
    );
  });

  describe("a reader whose token deco.chat refuses", () => {
    /** The room as deco.chat shows it to `access`; 401 to any other token. */
    const roomFor = (access: string | null) =>
      __setDecoChatForTesting({
        origin: DECO_CHAT,
        fetch: async (input, init) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth !== `Bearer ${access}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          const path = new URL(input).pathname;
          if (path.endsWith("/bots")) {
            return Response.json({ bots: [{ id: BOT_ID }] });
          }
          return Response.json({ messages: [], more: false });
        },
      });

    beforeEach(async () => {
      const body = line(42);
      await deliver(body, sign(body, "evt-42"));
      await withReader();
    });

    it("gets a new one, and stays the reader someone connected", async () => {
      const before = await action("setup_status");
      const refreshes = onRefresh(renewed);
      roomFor("access-2");
      // The live room, which has no line.
      expect((await listMessages()).messages).toEqual([]);
      expect(refreshes).toEqual(["refresh-1"]);
      expect((await credentials.read(purpose("reader")))?.secret).toBe(
        "access-2",
      );
      expect(before.reader_connected_by).toBe(USER_ID);
      expect(await action("setup_status")).toEqual(before);
    });

    it("is forgotten when deco.chat no longer takes the login: Studio lists what it stored", async () => {
      const refreshes = onRefresh(() =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      );
      roomFor(null);
      expect((await listMessages()).messages.map((m) => m.id)).toEqual(["42"]);
      expect(refreshes).toEqual(["refresh-1"]);
      expect(await action("setup_status")).toMatchObject({
        bot_saved: true,
        reader_connected: false,
      });
    });

    it("is forgotten when the new token is refused too", async () => {
      onRefresh(renewed);
      roomFor(null);
      expect((await listMessages()).messages.map((m) => m.id)).toEqual(["42"]);
      expect(await credentials.read(purpose("reader"))).toBeNull();
    });

    it("stays when deco.chat can't answer now, and the list says so", async () => {
      onRefresh(() => new Response("down", { status: 503 }));
      roomFor(null);
      await expect(listMessages()).rejects.toThrow("didn't renew the login");
      expect((await credentials.read(purpose("reader")))?.secret).toBe(
        "access-1",
      );
    });
  });

  describe("connecting the reader", () => {
    /** What deco.chat got at its token endpoint. */
    let exchanged: URLSearchParams[];

    beforeEach(() => {
      exchanged = [];
      __setDecoChatForTesting({
        origin: DECO_CHAT,
        fetch: async (input, init) => {
          if (input !== TOKEN_ENDPOINT) {
            return Response.json({ client_id: "client-example" });
          }
          exchanged.push(new URLSearchParams(String(init?.body)));
          return Response.json({
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 3600,
          });
        },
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
    });

    /** The link of `connect_reader`: where it goes and the state it carries. */
    const link = async () => {
      const { authorize_url } = await action("connect_reader");
      const url = new URL(String(authorize_url));
      return { url, state: url.searchParams.get("state") ?? "" };
    };
    const callback = (state: string, user?: string) =>
      app.fetch(
        new Request(
          `http://test/api/_channels/native/chat/oauth/callback?code=code-example&state=${encodeURIComponent(state)}`,
          user ? { headers: { cookie: `session=${user}` } } : undefined,
        ),
      );
    const refused = async (state: string, user?: string) => {
      const res = await callback(state, user);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(connectionId);
    };

    it("takes the code of the user who asked, with the link's PKCE verifier, once", async () => {
      const { url, state } = await link();
      expect(url.origin + url.pathname).toBe(`${DECO_CHAT}/authorize`);
      expect(url.searchParams.get("scope")).toBe("person offline_access");
      expect(url.searchParams.get("redirect_uri")).toBe(
        "https://studio.example.com/api/_channels/native/chat/oauth/callback",
      );

      expect((await callback(state, USER_ID)).status).toBe(200);
      const [sent] = exchanged;
      expect(sent?.get("grant_type")).toBe("authorization_code");
      expect(sent?.get("client_id")).toBe("client-example");
      expect(
        createHash("sha256")
          .update(sent?.get("code_verifier") ?? "")
          .digest("base64url"),
      ).toBe(url.searchParams.get("code_challenge") ?? "");
      const reader = await credentials.read(purpose("reader"));
      expect(await credentials.get(reader?.id ?? "")).toMatchObject({
        accessToken: "access-1",
        refreshToken: "refresh-1",
        clientId: "client-example",
        tokenEndpoint: TOKEN_ENDPOINT,
      });
      expect(await action("setup_status")).toMatchObject({
        reader_connected: true,
        reader_connected_by: USER_ID,
        reader_connected_at: reader?.createdAt.toISOString(),
      });

      await refused(state, USER_ID);
      expect(exchanged).toHaveLength(1);

      await action("disconnect_reader", { confirm: true });
      expect(await action("setup_status")).toMatchObject({
        reader_connected: false,
        reader_connected_by: null,
        reader_connected_at: null,
      });
    });

    it("refuses anyone else, and leaves the link to the user who asked", async () => {
      const { state } = await link();
      await refused(state);
      await refused(state, "user_other");
      expect(exchanged).toEqual([]);
      expect((await callback(state, USER_ID)).status).toBe(200);
    });

    it("refuses an expired link", async () => {
      const { state } = await link();
      await sql`
        UPDATE oauth_pkce_states SET expires_at = now() - interval '1 second'
      `.execute(database.db);
      await refused(state, USER_ID);
      expect(exchanged).toEqual([]);
    });

    it("refuses a state made for another connection, or by another sign-in", async () => {
      const other = await connect();
      const { state } = await link();
      await refused(state.replace(connectionId, other), USER_ID);
      const elsewhere = await new OAuthPkceStateStorage(database.db).create(
        "verifier-example",
        ORG_ID,
        USER_ID,
      );
      await refused(`${connectionId}.${elsewhere}.client-example`, USER_ID);
      await refused(`${connectionId}.forged.client-example`, USER_ID);
      await refused("not a state", USER_ID);
      expect(exchanged).toEqual([]);
    });
  });
});
