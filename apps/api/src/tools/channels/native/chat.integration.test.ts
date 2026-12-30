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
import { getSettings } from "../../../settings";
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
import { BOT_NOT_ALLOWED, BOT_NOT_IN_ROOM } from "./chat";
import { __setDecoChatForTesting } from "./chat-client";
import { refuseNetwork } from "./test-helpers";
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

refuseNetwork();

describe("the deco.chat channel", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let channels: ChannelsStorage;
  let credentials: CredentialStorage;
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

  const saveBot = (id: string, bot = BOT_ID) =>
    credentials.saveAccount({ organizationId: ORG_ID, connectionId: id }, bot, {
      api: { type: "token", secret: "bot-token-example", createdBy: USER_ID },
      webhook: { type: "webhook", secret: SECRET, createdBy: USER_ID },
    });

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

  it("a delivery's scope reaches only the credentials of its connection", async () => {
    const other = await connect();
    const scoped = webhookScope(
      { channels, credentials },
      { organizationId: ORG_ID, connectionId },
    ).storage.credentials;
    expect((await scoped.read(purpose("api")))?.secret).toBe(
      "bot-token-example",
    );
    await expect(scoped.read(purpose("api", other))).rejects.toThrow(
      "Outside the delivery's",
    );
  });

  it("stores a line sent to the bot once, in the room's row, and nothing for a bot's line", async () => {
    const seen = liveRoom();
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
    // Only the line that made the room new here asked for its title.
    expect(await roomTitle()).toBe("Launch room");
    expect(seen).toHaveLength(1);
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

  const roomTitle = async () =>
    (
      await database.db
        .selectFrom("channels.conversations")
        .select("title")
        .where("connection_id", "=", connectionId)
        .where("external_id", "=", ROOM)
        .executeTakeFirst()
    )?.title;

  /**
   * deco.chat with lines 40 to 42 in the room, 41 in a thread, as the bot
   * reads them; `status` when it doesn't answer it. Gives what it was asked.
   */
  const liveRoom = (status = 200) => {
    const seen: string[] = [];
    const lines = ["main", "a1b2c3d4", "main"].map((thread, i) => ({
      id: 40 + i,
      thread,
      ts: Date.now(),
      text: `line ${40 + i}`,
      from: { kind: "person", id: "u123", name: "Ana" },
    }));
    __setDecoChatForTesting({
      origin: DECO_CHAT,
      fetch: async (input, init) => {
        const { pathname, searchParams } = new URL(input);
        seen.push(pathname);
        const token = new Headers(init?.headers).get("authorization");
        if (status !== 200 || token !== "Bearer bot-token-example") {
          return Response.json({ error: "no" }, { status });
        }
        const thread = searchParams.get("thread");
        const messages = lines.filter((m) => !thread || m.thread === thread);
        return Response.json({
          room: { id: ROOM, title: "Launch room" },
          messages: messages.reverse(),
          more: false,
        });
      },
    });
    return seen;
  };

  it("an install makes the room a conversation, by its name in deco.chat", async () => {
    liveRoom();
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
    expect(await roomTitle()).toBe("Launch room");
  });

  it("reads the room in deco.chat as its bot", async () => {
    const seen = liveRoom();
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    seen.length = 0;
    const live = await listMessages();
    // The threads' lines come with the main conversation's.
    expect(
      live.messages.map((m) => [m.id, m.thread_id, m.author_name, m.author_id]),
    ).toEqual([
      ["42", null, "Ana", "u123"],
      ["41", "thread:a1b2c3d4", "Ana", "u123"],
      ["40", null, "Ana", "u123"],
    ]);
    expect(live.notice).toBeUndefined();
    expect(seen).toEqual([`/bot/${BOT_ID}/rooms/${ROOM}/messages`]);

    // A room the connection doesn't hold is never read.
    const other = await CHANNELS_MESSAGE_LIST.handler(
      { connection_id: connectionId, conversation_id: "room_other", limit: 50 },
      makeCtx("CHANNELS_MESSAGE_LIST"),
    );
    expect(other.messages).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it("lists what it stored, and why, in a room the bot can't read", async () => {
    liveRoom(403);
    const body = line(42);
    await deliver(body, sign(body, "evt-42"));
    for (const [status, notice] of [
      [403, BOT_NOT_ALLOWED],
      [404, BOT_NOT_IN_ROOM],
    ] as const) {
      liveRoom(status);
      const listed = await listMessages();
      expect(listed.messages.map((m) => m.id)).toEqual(["42"]);
      expect(listed.notice).toBe(notice);
    }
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

  describe("signing in to put the bot in a room", () => {
    /** The bot deco.chat makes; the other channel's is `BOT_ID`. */
    const NEW_BOT_ID = "fedcba9876543210";
    /** What deco.chat got at its token endpoint. */
    let exchanged: URLSearchParams[];
    /** Where the new bot is. */
    let rooms: { room: string; title: string }[];
    /** Whether someone let it read there. */
    let reads: boolean;

    beforeEach(async () => {
      // One with no bot yet.
      connectionId = await connect();
      exchanged = [];
      rooms = [];
      reads = false;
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
          if (pathname === `/bot/${NEW_BOT_ID}/rooms/${ROOM}/messages`) {
            if (!reads) return Response.json({ error: "no" }, { status: 403 });
            const from = { kind: "person", id: "u123", name: "Ana" };
            return Response.json({
              room: { id: ROOM, title: "Launch room" },
              messages: [
                { id: 43, thread: "main", ts: Date.now(), text: "hi", from },
              ],
              more: false,
            });
          }
          if (init?.method === "POST") {
            if (pathname.endsWith("/bots")) {
              reads = JSON.parse(String(init.body)).reads;
              expect(reads).toBe(true);
              rooms.push({ room: ROOM, title: "Launch room" });
            } else if (pathname.endsWith("/reads")) reads = true;
            // An install, a new token or secret, or a test.
            return Response.json({
              id: NEW_BOT_ID,
              name: "example-bot",
              token: "bot-token-example",
              signing_secret: SECRET,
              ok: true,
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
    /** The login that read a channel's rooms before its bot did. */
    const saveOldLogin = () =>
      credentials.save(purpose("reader"), {
        type: "oauth",
        secret: "old-access",
        refreshToken: "old-refresh",
        scope: null,
        expiresAt: null,
        clientId: "old-client",
        clientSecret: null,
        tokenEndpoint: TOKEN_ENDPOINT,
        createdBy: USER_ID,
      });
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
      });
      // The login did its job: it ends in deco.chat and here.
      expect(exchanged[1]?.get("token")).toBe("refresh-1");
      expect(await credentials.read(purpose("sign-in"))).toBeNull();
      // Its lines are taken from now on.
      const body = line(42);
      expect((await deliver(body, sign(body, "evt-42"))).status).toBe(200);
      expect(await stored()).toHaveLength(1);

      // A channel that is deleted leaves no login behind in deco.chat.
      expect(await landed((await link()).state, USER_ID)).toBeNull();
      await saveOldLogin();
      exchanged.length = 0;
      await CHANNELS_CONNECTION_DELETE.handler(
        { id: connectionId },
        makeCtx("CHANNELS_CONNECTION_DELETE"),
      );
      expect(exchanged.map((asked) => asked.get("token")).sort()).toEqual([
        "old-refresh",
        "refresh-1",
      ]);
    });

    it("a channel connected before its bot could read: picking the room again lets it read, and ends the old login", async () => {
      await saveBot(connectionId, NEW_BOT_ID);
      await saveOldLogin();
      rooms.push({ room: ROOM, title: "Launch room" });
      const body = line(42);
      await deliver(body, sign(body, "evt-42"));
      const before = await listMessages();
      expect(before.messages.map((m) => m.id)).toEqual(["42"]);
      expect(before.notice).toBe(BOT_NOT_ALLOWED);

      expect(await landed((await link()).state, USER_ID)).toBeNull();
      exchanged.length = 0;
      await action("add_to_room", { room: ROOM });
      const after = await listMessages();
      expect(after.messages.map((m) => m.id)).toEqual(["43"]);
      expect(after.notice).toBeUndefined();
      expect(exchanged.map((asked) => asked.get("token"))).toEqual([
        "old-refresh",
        "refresh-1",
      ]);
      expect(await credentials.read(purpose("reader"))).toBeNull();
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
