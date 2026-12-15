import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { StudioContext } from "@/core/studio-context";
import type { NativeCredential } from "@/storage/channel-credentials";
import { bindAction, inventory } from "../action-binding";
import { ChannelRefusal } from "../refusal";
import {
  chatEvents,
  chatProvider,
  connectionOfState,
  finishReaderConnect,
  messageOf,
  threadIdOf,
  threadOfId,
  webhookUrl,
} from "./chat";
import {
  __setDecoChatForTesting,
  decoSignedAt,
  signedEventId,
} from "./chat-client";

const SECRET = "example-signing-secret-0123456789abcdefghijk";
const BOT_ID = "0123456789abcdef";
const ROOM = "room_example";
const TARGET = { organizationId: "org_example", connectionId: "chan_example" };
const BASE = "https://studio.example.com";

const signed = (body: string, timestamp: number, secret = SECRET) =>
  new Headers({
    "x-deco-timestamp": String(timestamp),
    "x-deco-signature": `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:${body}`).digest("hex")}`,
    "x-deco-delivery-id": "evt-1",
  });

/** A context with only what the provider reads: the connection's credential. */
function fakeContext(initial: NativeCredential | null) {
  const store: { credential: NativeCredential | null } = {
    credential: initial,
  };
  const ctx = {
    baseUrl: BASE,
    storage: {
      channelCredentials: {
        get: async () => store.credential,
        set: async (_org: string, _conn: string, next: NativeCredential) => {
          store.credential = next;
          return true;
        },
        delete: async () => {
          const had = store.credential !== null;
          store.credential = null;
          return had;
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, store };
}

interface Seen {
  url: string;
  method: string;
  auth: string | null;
  body: string;
}

/** A fake deco.chat: answers each request with `answer`, recording it. */
function fakeDecoChat(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  __setDecoChatForTesting({
    origin: "https://chat.example.com",
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      const request: Seen = {
        url: input,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : "",
      };
      seen.push(request);
      return answer(request);
    },
  });
  return seen;
}

const call = (
  ctx: StudioContext,
  tool: string,
  args: Record<string, unknown>,
) =>
  chatProvider.callTool({
    ctx,
    target: TARGET,
    tool,
    args,
    actor: { viewer: "member@example.com" },
    signal: new AbortController().signal,
  });

afterEach(() => __setDecoChatForTesting(null));

describe("deco.chat's signature", () => {
  const body = JSON.stringify({ event_id: "evt-1", type: "test", room: ROOM });
  const now = 1_800_000_000;

  test("takes an event signed with the bot's secret and gives when it was signed", () => {
    expect(decoSignedAt(SECRET, signed(body, now), body)).toEqual(
      new Date(now * 1000),
    );
    // How old it may be is the route's check, not this one.
    expect(decoSignedAt(SECRET, signed(body, now - 3600), body)).toEqual(
      new Date((now - 3600) * 1000),
    );
  });

  test("refuses another body, another secret, a bad timestamp, a bare signature", () => {
    expect(decoSignedAt(SECRET, signed(body, now), `${body} `)).toBeNull();
    expect(decoSignedAt(SECRET, signed(body, now, "other"), body)).toBeNull();
    const noTime = signed(body, now);
    noTime.set("x-deco-timestamp", "soon");
    expect(decoSignedAt(SECRET, noTime, body)).toBeNull();
    const bare = signed(body, now);
    bare.set("x-deco-signature", (bare.get("x-deco-signature") ?? "").slice(3));
    expect(decoSignedAt(SECRET, bare, body)).toBeNull();
    expect(decoSignedAt("", signed(body, now, ""), body)).toBeNull();
  });

  test("the event id comes from the signed body, never the header", () => {
    expect(signedEventId(body)).toBe("evt-1");
    expect(signedEventId(JSON.stringify({ type: "test" }))).toBeNull();
    expect(signedEventId(JSON.stringify({ event_id: 7 }))).toBeNull();
    expect(signedEventId("not json")).toBeNull();
  });

  test("the provider checks it against the connection's signing secret and names the delivery", async () => {
    const at = Math.floor(Date.now() / 1000);
    const headers = signed(body, at);
    // A replay that changes the unsigned header keeps the signed id.
    headers.set("x-deco-delivery-id", "evt-replayed");
    const delivery = { rawBody: body, headers };
    expect(
      await chatProvider.verifyWebhook?.(delivery, { signing_secret: SECRET }),
    ).toEqual({
      ok: true,
      deliveryId: "evt-1",
      timestamp: new Date(at * 1000),
    });
    expect(await chatProvider.verifyWebhook?.(delivery, null)).toEqual({
      ok: false,
    });
    expect(
      await chatProvider.verifyWebhook?.(delivery, { bot_token: "t" }),
    ).toEqual({ ok: false });
  });
});

describe("what a delivery stores", () => {
  const message = (from: { kind: string; name?: string }, extra = {}) => ({
    event_id: "evt-1",
    type: "message",
    room: ROOM,
    thread: "a1b2c3d4",
    agent_id: "a_example",
    message: {
      id: 42,
      text: "@bot what changed?",
      ts: Date.parse("2026-12-01T10:00:00.000Z"),
      reply_to: 40,
      from,
      ...extra,
    },
  });

  test("a line to the bot: the room's row and the line, addressed, in its thread", () => {
    expect(chatEvents(message({ kind: "person", name: "Ana" }))).toEqual([
      {
        type: "conversation.upsert",
        conversation: {
          id: ROOM,
          kind: "room",
          last_message_at: new Date("2026-12-01T10:00:00.000Z"),
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "42",
          conversation_id: ROOM,
          author_name: "Ana",
          ts: new Date("2026-12-01T10:00:00.000Z"),
          text: "@bot what changed?",
          reply_to: "40",
          thread_id: "thread:a1b2c3d4",
          addressed: true,
          raw: { thread: "a1b2c3d4", from_kind: "person" },
        },
      },
    ]);
  });

  test("a line of the main conversation has no thread", () => {
    const events = chatEvents({
      ...message({ kind: "agent", name: "someone's claude" }),
      thread: "main",
    });
    expect(events[1]).toMatchObject({
      type: "message.upsert",
      message: { raw: { thread: "main", from_kind: "agent" } },
    });
    expect(
      (events[1] as { message: Record<string, unknown> }).message.thread_id,
    ).toBeUndefined();
  });

  test("a bot's line, an empty one, a test and anything unknown store nothing", () => {
    expect(chatEvents(message({ kind: "bot", name: "other bot" }))).toEqual([]);
    expect(chatEvents(message({ kind: "person" }, { text: "  " }))).toEqual([]);
    expect(chatEvents({ type: "test", room: ROOM })).toEqual([]);
    expect(chatEvents({ type: "message", room: "../x", message: {} })).toEqual(
      [],
    );
    expect(chatEvents("not an object")).toEqual([]);
  });

  test("an install stores the room's row, so it is a conversation before anyone writes", () => {
    expect(
      chatEvents({ event_id: "e", type: "installed", room: ROOM }),
    ).toEqual([
      { type: "conversation.upsert", conversation: { id: ROOM, kind: "room" } },
    ]);
  });
});

describe("threads", () => {
  test("main has no thread id; another thread is `thread:<id>`, and back", () => {
    expect(threadIdOf("main")).toBeNull();
    expect(threadIdOf(null)).toBeNull();
    expect(threadIdOf("a1b2c3d4")).toBe("thread:a1b2c3d4");
    expect(threadOfId(undefined)).toBe("main");
    expect(threadOfId("thread:a1b2c3d4")).toBe("a1b2c3d4");
    expect(threadOfId("42")).toBeNull();
    expect(threadOfId("thread:../x")).toBeNull();
  });
});

describe("a line read live", () => {
  test("keeps the room's lines and leaves out one meant for one person", () => {
    const line = {
      id: 7,
      thread: "a1b2c3d4",
      author: "person@example.com",
      ts: Date.parse("2026-12-01T10:00:00.000Z"),
      text: "hello",
      reply_to: 5,
      files: [{ id: "f", name: "a.png", type: "image/png", size: 3 }],
    };
    expect(messageOf(TARGET, ROOM, line)).toMatchObject({
      connection_id: TARGET.connectionId,
      conversation_id: ROOM,
      id: "7",
      author_id: "person@example.com",
      ts: "2026-12-01T10:00:00.000Z",
      text: "hello",
      reply_to: "5",
      thread_id: "thread:a1b2c3d4",
      attachments: [{ name: "a.png", type: "image/png", size: 3 }],
      deleted_at: null,
    });
    expect(
      messageOf(TARGET, ROOM, { ...line, for_who: "person@example.com" }),
    ).toBeNull();
    expect(
      messageOf(TARGET, ROOM, { ...line, deleted: line.ts + 1 }),
    ).toMatchObject({ text: null, attachments: null });
  });
});

describe("the chat provider", () => {
  test("lists its setup and send actions, each one inventoried with no account", async () => {
    const tools = (await chatProvider.listTools()).map((t) => t.name);
    expect(tools).toEqual([
      "setup_status",
      "save_bot",
      "connect_reader",
      "disconnect_reader",
      "send_message",
      "ack",
    ]);
    expect(
      inventory()
        .filter(({ source }) => source === "chat")
        .map(({ tool, decision }) => [
          tool,
          typeof decision === "object" ? decision.scope : decision,
        ]),
    ).toEqual([
      ["setup_status", "channels:manage"],
      ["save_bot", "channels:manage"],
      ["connect_reader", "channels:manage"],
      ["disconnect_reader", "channels:manage"],
      ["send_message", "channels:send"],
      ["ack", "channels:send"],
    ]);
  });

  test("binds the room, and a share key sends only text into it", () => {
    expect(
      bindAction(
        "chat",
        "send_message",
        { conversation_id: ROOM, text: "hi", thread: "main" },
        "bot-x",
      ),
    ).toMatchObject({ conversationId: ROOM, messageId: null });
    expect(() =>
      bindAction(
        "chat",
        "send_message",
        { conversation_id: "a room/with slash", text: "hi" },
        "bot-x",
      ),
    ).toThrow("doesn't reach");
    expect(() =>
      bindAction(
        "chat",
        "send_message",
        { conversation_id: ROOM, text: "hi", client_id: "abcdefgh" },
        "bot-x",
        { share: true },
      ),
    ).toThrow("can't set 'client_id'");
    // The ack names a line Studio stored: the one sent to the bot.
    expect(
      bindAction(
        "chat",
        "ack",
        { conversation_id: ROOM, message_id: "42", status: "doing" },
        "bot-x",
      ),
    ).toMatchObject({ conversationId: ROOM, messageId: "42" });
    expect(() =>
      bindAction(
        "chat",
        "ack",
        { conversation_id: ROOM, message_id: "42", status: "done" },
        "bot-x",
        { share: true },
      ),
    ).toThrow();
  });

  test("setup: the webhook URL, then the bot saved", async () => {
    const { ctx, store } = fakeContext(null);
    expect(await call(ctx, "setup_status", {})).toEqual({
      webhook_url: `${BASE}/api/_channels/native/chat/${TARGET.connectionId}/webhook`,
      bot_saved: false,
      bot_id: null,
      reader_connected: false,
    });
    await expect(
      call(ctx, "send_message", { conversation_id: ROOM, text: "hi" }),
    ).rejects.toThrow("no bot yet");
    expect(
      await call(ctx, "save_bot", {
        bot_id: BOT_ID,
        token: "bot-token-example",
        signing_secret: SECRET,
      }),
    ).toEqual({
      saved: true,
      webhook_url: webhookUrl(BASE, TARGET.connectionId),
    });
    expect(store.credential).toEqual({
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: SECRET,
    });
    await expect(
      call(ctx, "save_bot", {
        bot_id: "not-a-bot",
        token: "x",
        signing_secret: "y",
      }),
    ).rejects.toThrow("arguments");
    // Shorter than deco.chat's secrets (43 characters) and the 32 minimum.
    await expect(
      call(ctx, "save_bot", {
        bot_id: BOT_ID,
        token: "bot-token-example",
        signing_secret: "x".repeat(31),
      }),
    ).rejects.toThrow("arguments");
  });

  test("send_message posts as the bot, in the thread, answering the line", async () => {
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 43 }));
    const { ctx } = fakeContext({
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: SECRET,
    });
    expect(
      await call(ctx, "send_message", {
        conversation_id: ROOM,
        text: "on it",
        thread: "thread:a1b2c3d4",
        reply_to: "42",
        client_id: "reply-evt-1",
      }),
    ).toEqual({ ok: true, id: "43" });
    expect(seen).toEqual([
      {
        url: `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/post`,
        method: "POST",
        auth: "Bearer bot-token-example",
        body: JSON.stringify({
          text: "on it",
          thread: "a1b2c3d4",
          reply_to: 42,
          client_id: "reply-evt-1",
        }),
      },
    ]);
  });

  test("deco.chat's refusal is the channel's, without the text", async () => {
    fakeDecoChat(() =>
      Response.json(
        { error: "rate limited" },
        { status: 429, headers: { "retry-after": "60" } },
      ),
    );
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    const sent = call(ctx, "send_message", {
      conversation_id: ROOM,
      text: "secret plans",
    });
    await expect(sent).rejects.toBeInstanceOf(ChannelRefusal);
    await expect(sent).rejects.toThrow("HTTP 429: rate limited");
  });

  test("ack marks the line", async () => {
    const seen = fakeDecoChat(() => Response.json({ ok: true }));
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    expect(
      await call(ctx, "ack", {
        conversation_id: ROOM,
        message_id: "42",
        status: "doing",
      }),
    ).toEqual({ ok: true, status: "doing" });
    expect(seen[0]).toMatchObject({
      url: `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/ack`,
      body: JSON.stringify({ message_id: 42, status: "doing" }),
    });
  });
});

describe("the reader", () => {
  let now: number;
  beforeEach(() => {
    now = Date.now();
  });

  const page = (ids: number[], more: boolean) => ({
    thread: "main",
    acks: [],
    more,
    messages: ids.map((id) => ({
      id,
      thread: "main",
      author: "person@example.com",
      ts: Date.parse("2026-12-01T10:00:00.000Z") + id,
      text: `line ${id}`,
    })),
  });

  test("connect_reader registers Studio once and keeps a state; the callback takes the code once", async () => {
    const seen = fakeDecoChat(({ url }) =>
      url.endsWith("/oauth/register")
        ? Response.json({ client_id: "client-example" })
        : Response.json({
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 3600,
          }),
    );
    const { ctx, store } = fakeContext({ bot_id: BOT_ID });
    const linked = (await call(ctx, "connect_reader", {})) as {
      authorize_url: string;
    };
    const url = new URL(linked.authorize_url);
    expect(url.origin + url.pathname).toBe(
      "https://chat.example.com/authorize",
    );
    expect(url.searchParams.get("scope")).toBe("person offline_access");
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${BASE}/api/_channels/native/chat/oauth/callback`,
    );
    const state = url.searchParams.get("state") ?? "";
    expect(connectionOfState(state)).toBe(TARGET.connectionId);

    // Another state, or no code, connects nothing.
    expect(
      await finishReaderConnect(ctx, TARGET, {
        state: `${TARGET.connectionId}.forged`,
        code: "code-1",
      }),
    ).toBe(false);
    expect(
      await finishReaderConnect(ctx, TARGET, { state, code: "code-1" }),
    ).toBe(true);
    expect(store.credential).toMatchObject({
      bot_id: BOT_ID,
      reader_client_id: "client-example",
      reader_access_token: "access-1",
      reader_refresh_token: "refresh-1",
    });
    expect(store.credential?.reader_state).toBeUndefined();
    // Used once.
    expect(
      await finishReaderConnect(ctx, TARGET, { state, code: "code-1" }),
    ).toBe(false);
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual([
      "/oauth/register",
      "/oauth/token",
    ]);
    expect(seen[1]?.body).toContain("grant_type=authorization_code");

    // A second link reuses the registered client.
    await call(ctx, "connect_reader", {});
    expect(seen.filter((s) => s.url.endsWith("/oauth/register"))).toHaveLength(
      1,
    );
  });

  test("reads a page of the room, newest first, with a cursor to older lines", async () => {
    const seen = fakeDecoChat(() => Response.json(page([5, 6, 7], true)));
    const { ctx } = fakeContext({
      reader_access_token: "access-1",
      reader_expires_at: String(now + 60_000),
    });
    const read = await chatProvider.readMessages?.({
      ctx,
      target: TARGET,
      conversationId: ROOM,
      limit: 500,
      before: "8",
    });
    expect(read?.messages.map((m) => m.id)).toEqual(["7", "6", "5"]);
    expect(read?.nextBefore).toBe("5");
    expect(seen[0]?.url).toBe(
      `https://chat.example.com/api/books/${ROOM}/messages?thread=main&limit=100&before=8`,
    );
    expect(seen[0]?.auth).toBe("Bearer access-1");
  });

  test("a thread is read by its id; a cursor that isn't one is refused", async () => {
    const seen = fakeDecoChat(() => Response.json(page([1], false)));
    const { ctx } = fakeContext({
      reader_access_token: "access-1",
      reader_expires_at: String(now + 60_000),
    });
    const read = await chatProvider.readMessages?.({
      ctx,
      target: TARGET,
      conversationId: ROOM,
      limit: 20,
      threadId: "thread:a1b2c3d4",
    });
    expect(read?.nextBefore).toBeNull();
    expect(new URL(seen[0]?.url ?? "").searchParams.get("thread")).toBe(
      "a1b2c3d4",
    );
    await expect(
      chatProvider.readMessages?.({
        ctx,
        target: TARGET,
        conversationId: ROOM,
        limit: 20,
        before: "eyJ0cyI6IjIwMjYifQ",
      }),
    ).rejects.toThrow("isn't a cursor");
  });

  test("an expired token is refreshed first", async () => {
    const seen = fakeDecoChat(({ url }) =>
      url.endsWith("/oauth/token")
        ? Response.json({ access_token: "access-2", expires_in: 3600 })
        : Response.json(page([1], false)),
    );
    const { ctx, store } = fakeContext({
      reader_client_id: "client-example",
      reader_access_token: "access-1",
      reader_refresh_token: "refresh-1",
      reader_expires_at: String(now - 1),
    });
    await chatProvider.readMessages?.({
      ctx,
      target: TARGET,
      conversationId: ROOM,
      limit: 20,
    });
    expect(seen.map((s) => s.auth)).toEqual([null, "Bearer access-2"]);
    expect(store.credential).toMatchObject({
      reader_access_token: "access-2",
      reader_refresh_token: "refresh-1",
    });
  });

  test("without a reader, or with one deco.chat refuses, Studio reads what it stored", async () => {
    const none = fakeContext({ bot_id: BOT_ID });
    expect(
      await chatProvider.readMessages?.({
        ctx: none.ctx,
        target: TARGET,
        conversationId: ROOM,
        limit: 20,
      }),
    ).toBeNull();

    fakeDecoChat(() =>
      Response.json({ error: "invalid_grant" }, { status: 401 }),
    );
    const refused = fakeContext({
      bot_id: BOT_ID,
      reader_client_id: "client-example",
      reader_access_token: "access-1",
      reader_refresh_token: "refresh-1",
      reader_expires_at: String(now + 60_000),
    });
    expect(
      await chatProvider.readMessages?.({
        ctx: refused.ctx,
        target: TARGET,
        conversationId: ROOM,
        limit: 20,
      }),
    ).toBeNull();
    // Its tokens are forgotten; the bot stays.
    expect(refused.store.credential).toEqual({
      bot_id: BOT_ID,
      reader_client_id: "client-example",
    });
  });
});
