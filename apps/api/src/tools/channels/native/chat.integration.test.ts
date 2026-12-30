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
import { getSettings, setGlobalSettings } from "../../../settings";
import { ChannelsStorage } from "../../../storage/channels";
import { CredentialStorage } from "../../../storage/credentials";
import { OAuthPkceStateStorage } from "../../../storage/oauth-pkce-states";
import type { Permission } from "../../../storage/types";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_CONNECTION_CREATE,
  CHANNELS_CONNECTION_DELETE,
  CHANNELS_MESSAGE_LIST,
} from "../index";
import { recentMessages, setChannelFollowUpsRuntime } from "../dbos-follow-ups";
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
  let connectionId: string;
  const settings = getSettings();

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

  const saveBot = (id: string) =>
    credentials.saveAccount(
      { organizationId: ORG_ID, connectionId: id },
      BOT_ID,
      {
        api: { type: "token", secret: "bot-token-example", createdBy: USER_ID },
        webhook: { type: "webhook", secret: SECRET, createdBy: USER_ID },
      },
    );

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

  const listMessages = (ctx = makeCtx("CHANNELS_MESSAGE_LIST")) =>
    CHANNELS_MESSAGE_LIST.handler(
      {
        connection_id: connectionId,
        conversation_id: ROOM,
        limit: 50,
      },
      ctx,
    );

  beforeEach(async () => {
    // The fake deco.chat's host has no address for the refresh to check.
    setGlobalSettings({ ...settings, mcpAllowPrivateUrls: true });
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
    setGlobalSettings(settings);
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

  /**
   * deco.chat with the bot in the room and lines 40 to 42 in it, 41 in a
   * thread; gives the paths it was asked.
   */
  const liveRoom = () => {
    const seen: string[] = [];
    const lines = ["main", "a1b2c3d4", "main"].map((thread, i) => ({
      id: 40 + i,
      thread,
      author: "person@example.com",
      ts: Date.now(),
      text: `line ${40 + i}`,
    }));
    __setDecoChatForTesting({
      origin: DECO_CHAT,
      fetch: async (input, init) => {
        const url = new URL(input);
        seen.push(url.pathname);
        if (url.pathname.endsWith("/bots")) {
          return Response.json({ bots: [{ id: BOT_ID }] });
        }
        if (url.pathname.endsWith("/room")) {
          return Response.json({
            at: Date.now(),
            countsAt: 42,
            epics: [{ id: "a1b2c3d4" }],
            names: { "person@example.com": "Ana" },
            uids: { "person@example.com": "u123" },
          });
        }
        if (url.pathname.endsWith("/messages")) {
          const thread = url.searchParams.get("thread");
          const messages = lines.filter((m) => m.thread === thread);
          return Response.json({ messages, more: false });
        }
        const { id, params } = JSON.parse(String(init?.body));
        const items = lines.filter((m) => params.ids.includes(m.id));
        return Response.json({ jsonrpc: "2.0", id, result: { items } });
      },
    });
    return seen;
  };

  it("lists what it stored without a reader, and reads deco.chat live with one", async () => {
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    expect((await listMessages()).messages.map((m) => m.id)).toEqual(["42"]);

    const seen = liveRoom();
    await withReader();
    const live = await listMessages();
    // The threads' lines come with the main conversation's.
    expect(live.messages.map((m) => [m.id, m.thread_id])).toEqual([
      ["42", null],
      ["41", "thread:a1b2c3d4"],
      ["40", null],
    ]);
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
      `/api/books/${ROOM}/room`,
      "/api/rpc",
      "/api/rpc",
    ]);

    // A room the connection doesn't hold is never read.
    const other = await CHANNELS_MESSAGE_LIST.handler(
      { connection_id: connectionId, conversation_id: "room_other", limit: 50 },
      makeCtx("CHANNELS_MESSAGE_LIST"),
    );
    expect(other.messages).toEqual([]);
    expect(seen).toHaveLength(4);
  });

  it("a share key reads a live room with its threads, when its label is on the room", async () => {
    await channels.ingest(ORG_ID, connectionId, [
      {
        type: "conversation.upsert",
        conversation: {
          id: ROOM,
          visibility: "external",
          labels: [{ key: "account", value: "acme" }],
        },
      },
    ]);
    const [label] = await channels.listLabels(ORG_ID);
    const seen = liveRoom();
    await withReader();
    const listWithKey = async (labelValueIds: string[] = []) => {
      const ctx = makeCtx("CHANNELS_MESSAGE_LIST");
      const channelsScope = { labelValueIds, visibility: "external" };
      ctx.auth.apiKey = {
        id: "key_1",
        name: "share",
        userId: USER_ID,
        metadata: { channelsScope },
      };
      const { messages } = await listMessages(ctx);
      return messages.map((m) => [m.id, m.thread_id]);
    };
    expect(await listWithKey(["chlv_other"])).toEqual([]);
    expect(seen).toEqual([]);
    expect(await listWithKey(label?.values.map((v) => v.id))).toEqual([
      ["42", null],
      ["41", "thread:a1b2c3d4"],
      ["40", null],
    ]);
  });

  it("a follow-up starts from a live room's main conversation, where it goes", async () => {
    await channels.ingest(ORG_ID, connectionId, [
      { type: "conversation.upsert", conversation: { id: ROOM } },
    ]);
    liveRoom();
    await withReader();
    const span = { setStatus() {}, recordException() {}, end() {} };
    setChannelFollowUpsRuntime({
      db: database.db,
      contextFactory: async () =>
        ({
          ...makeCtx("CHANNELS_MESSAGE_LIST"),
          timings: { measure: (_: string, run: () => unknown) => run() },
          tracer: {
            startActiveSpan: (
              _: string,
              _options: unknown,
              run: (s: typeof span) => unknown,
            ) => run(span),
          },
          meter: {
            createHistogram: () => ({ record() {} }),
            createCounter: () => ({ add() {} }),
          },
        }) as unknown as StudioContext,
    });
    const messages = await recentMessages({
      organizationId: ORG_ID,
      createdBy: USER_ID,
      connectionId,
      conversationId: ROOM,
    });
    expect(messages.map((m) => m.id)).toEqual(["40", "42"]);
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
          return Response.json(
            path.endsWith("/room")
              ? { at: 0, countsAt: 0, epics: [] }
              : { jsonrpc: "2.0", id: 1, result: { items: [] } },
          );
        },
      });

    beforeEach(async () => {
      const body = line(42);
      await deliver(body, sign(body, "evt-42"));
      await withReader();
    });

    it("gets a new one, and stays the reader someone connected", async () => {
      const refreshes = onRefresh(renewed);
      roomFor("access-1");
      const before = await action("setup_status");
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

  describe("signing in to put the bot in a room", () => {
    /** The bot deco.chat makes; the other channel's is `BOT_ID`. */
    const NEW_BOT_ID = "fedcba9876543210";
    /** What deco.chat got at its token endpoint. */
    let exchanged: URLSearchParams[];

    beforeEach(async () => {
      // One with no bot yet.
      connectionId = await connect();
      exchanged = [];
      /** Where the new bot was put. */
      const rooms: { room: string; title: string }[] = [];
      __setDecoChatForTesting({
        origin: DECO_CHAT,
        fetch: async (input, init) => {
          const { pathname } = new URL(input);
          if (pathname === "/oauth/register") {
            return Response.json({ client_id: "client-example" });
          }
          if (input === TOKEN_ENDPOINT) {
            const asked = new URLSearchParams(String(init?.body));
            exchanged.push(asked);
            return asked.get("code") === "stale-code"
              ? Response.json({ error: "invalid_grant" }, { status: 400 })
              : Response.json({
                  access_token: "access-1",
                  refresh_token: "refresh-1",
                  expires_in: 3600,
                });
          }
          if (pathname === "/api/me") {
            return Response.json({
              email: "member@example.com",
              books: [{ id: ROOM, title: "Launch room" }],
            });
          }
          if (init?.method === "POST") {
            rooms.push({ room: ROOM, title: "Launch room" });
            return Response.json({
              id: NEW_BOT_ID,
              name: "example-bot",
              token: "bot-token-example",
              signing_secret: SECRET,
            });
          }
          // The bots of the room, and the person's with their rooms.
          return Response.json({
            bots: rooms.length > 0 ? [{ id: NEW_BOT_ID, rooms }] : [],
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

    /** The link of `sign_in`: where it goes and the state it carries. */
    const link = async () => {
      const { authorize_url } = await action("sign_in");
      const url = new URL(String(authorize_url));
      return { url, state: url.searchParams.get("state") ?? "" };
    };
    const callback = (
      state: string,
      user?: string,
      answer: Record<string, string> = { code: "code-example" },
    ) =>
      app.fetch(
        new Request(
          `http://test/api/_channels/native/chat/oauth/callback?${new URLSearchParams({ ...answer, state })}`,
          user ? { headers: { cookie: `session=${user}` } } : undefined,
        ),
      );
    /** Where the callback sends the person: the channel's page in Studio. */
    const landed = async (...args: Parameters<typeof callback>) => {
      const res = await callback(...args);
      expect(res.status).toBe(302);
      const to = new URL(res.headers.get("location") ?? "");
      expect(to.pathname).toEndWith("/library");
      expect(to.searchParams.get("section")).toBe("channels");
      expect(to.searchParams.get("connection")).toBe(connectionId);
      return to.searchParams.get("sign_in");
    };
    const refused = async (state: string, user?: string) => {
      const res = await callback(state, user);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(connectionId);
    };

    it("takes the code of the user who asked, once, and puts the bot in the room they pick", async () => {
      const { url, state } = await link();
      expect(url.origin + url.pathname).toBe(`${DECO_CHAT}/authorize`);
      expect(url.searchParams.get("scope")).toBe("person offline_access");
      expect(url.searchParams.get("redirect_uri")).toBe(
        "https://studio.example.com/api/_channels/native/chat/oauth/callback",
      );

      expect(await landed(state, USER_ID)).toBeNull();
      const [sent] = exchanged;
      expect(sent?.get("grant_type")).toBe("authorization_code");
      expect(sent?.get("client_id")).toBe("client-example");
      expect(
        createHash("sha256")
          .update(sent?.get("code_verifier") ?? "")
          .digest("base64url"),
      ).toBe(url.searchParams.get("code_challenge") ?? "");
      await refused(state, USER_ID);
      expect(exchanged).toHaveLength(1);

      const room = { id: ROOM, title: "Launch room" };
      expect(await action("setup_status")).toMatchObject({ signed_in: true });
      expect(await action("list_rooms")).toEqual({ rooms: [room] });
      await action("add_to_room", { room: ROOM });
      expect(await action("setup_status")).toMatchObject({
        bot_id: NEW_BOT_ID,
        rooms: [room],
        connected_by: USER_ID,
        signed_in: false,
        reader_connected_by: USER_ID,
      });
      expect(await credentials.read(purpose("sign-in"))).toBeNull();
      const reader = await credentials.read(purpose("reader"));
      expect(await credentials.get(reader?.id ?? "")).toMatchObject({
        accessToken: "access-1",
        refreshToken: "refresh-1",
        clientId: "client-example",
        tokenEndpoint: TOKEN_ENDPOINT,
      });
      // Its lines are taken from now on.
      const body = line(42);
      expect((await deliver(body, sign(body, "evt-42"))).status).toBe(200);
      expect(await stored()).toHaveLength(1);

      await action("disconnect_reader", { confirm: true });
      expect(await action("setup_status")).toMatchObject({
        reader_connected: false,
        reader_connected_by: null,
      });

      // A channel that is deleted leaves no login behind in deco.chat.
      expect(await landed((await link()).state, USER_ID)).toBeNull();
      exchanged.length = 0;
      await CHANNELS_CONNECTION_DELETE.handler(
        { id: connectionId },
        makeCtx("CHANNELS_CONNECTION_DELETE"),
      );
      expect(exchanged.map((asked) => asked.get("token"))).toEqual([
        "refresh-1",
      ]);
    });

    it("back with no login, says on the channel's page how it ended", async () => {
      const refusal = { error: "access_denied" };
      expect(await landed((await link()).state, USER_ID, refusal)).toBe(
        "refused",
      );
      const down = { error: "server_error" };
      expect(await landed((await link()).state, USER_ID, down)).toBe("failed");
      const stale = { code: "stale-code" };
      expect(await landed((await link()).state, USER_ID, stale)).toBe("failed");
      expect(await action("setup_status")).toMatchObject({ signed_in: false });
    });

    it("refuses anyone else, and leaves the link to the user who asked", async () => {
      const { state } = await link();
      await refused(state);
      await refused(state, "user_other");
      expect(exchanged).toEqual([]);
      expect(await landed(state, USER_ID)).toBeNull();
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
