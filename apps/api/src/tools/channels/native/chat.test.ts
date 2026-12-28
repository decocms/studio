import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { StudioContext } from "@/core/studio-context";
import type { NativeCredential } from "@/storage/channel-credentials";
import type { InsertedMessage } from "@/storage/channels";
import { bindAction, inventory } from "../action-binding";
import { ChannelEventsBodySchema } from "../ingest-events";
import {
  type ChannelPolicy,
  emailAtDomains,
  judgeMessage,
  type PolicyVerdict,
} from "../policy";
import type { PolicyContext } from "../provider";
import { ChannelRefusal } from "../refusal";
import {
  authorNameOf,
  BOT_NOT_IN_ROOM,
  chatEvents,
  chatProvider,
  chatSettingsOf,
  connectionOfState,
  finishReaderConnect,
  legacyChatPolicy,
  messageOf,
  READER_NOT_IN_ROOM,
  ROOM_NOT_ALLOWED_NOTICE,
  ROOM_UNCHECKED_NOTICE,
  threadIdOf,
  threadOfId,
  UNNAMED_AUTHOR,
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
/** The Studio user the fake context is signed in as. */
const USER = "user_example";

const signed = (body: string, timestamp: number, secret = SECRET) =>
  new Headers({
    "x-deco-timestamp": String(timestamp),
    "x-deco-signature": `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:${body}`).digest("hex")}`,
    "x-deco-delivery-id": "evt-1",
  });

/**
 * A context with only what the provider reads: the connection's credential,
 * its stored policy, and whether Studio holds a room already.
 */
function fakeContext(
  initial: NativeCredential | null,
  held: string[] = [],
  policy: ChannelPolicy | null = null,
) {
  const store: {
    credential: NativeCredential | null;
    policy: ChannelPolicy | null;
  } = {
    credential: initial,
    policy,
  };
  const ctx = {
    baseUrl: BASE,
    auth: { user: { id: USER } },
    storage: {
      channels: {
        holdsConversation: async (
          _org: string,
          target: { conversationId: string },
        ) => held.includes(target.conversationId),
        connectionPolicy: async () => ({
          organizationId: TARGET.organizationId,
          source: "chat",
          externalId: "bot-example",
          virtual: false,
          policy: store.policy,
        }),
        setConnectionPolicy: async (
          _org: string,
          _conn: string,
          next: ChannelPolicy,
        ) => {
          store.policy = next;
          return true;
        },
      },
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

/**
 * A fake deco.chat room: its bots (this channel's by default), title,
 * members and pages, by path; `override` answers first when it returns.
 */
function fakeRoom(
  opts: {
    bots?: string[];
    title?: string;
    people?: Record<string, unknown>;
    page?: unknown;
    override?: (seen: Seen) => Response | undefined;
  } = {},
) {
  return fakeDecoChat((seen) => {
    const hit = opts.override?.(seen);
    if (hit) return hit;
    const path = new URL(seen.url).pathname;
    if (path.endsWith("/bots")) {
      return Response.json({
        bots: (opts.bots ?? [BOT_ID]).map((id) => ({ id })),
      });
    }
    if (path.endsWith("/link")) {
      return Response.json({ kind: "room", title: opts.title ?? "" });
    }
    if (path.endsWith("/room")) return Response.json(opts.people ?? {});
    return Response.json(opts.page ?? { messages: [], more: false });
  });
}

const pathsOf = (seen: Seen[]) => seen.map((s) => new URL(s.url).pathname);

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
      // A person's agent: the room draws its tile.
      message: { kind: "agent", raw: { thread: "main", from_kind: "agent" } },
    });
    expect(
      (events[1] as { message: Record<string, unknown> }).message.thread_id,
    ).toBeUndefined();
  });

  test("a send time past year 9999 is taken as now, so the batch stays storable", () => {
    const now = new Date("2026-12-02T00:00:00.000Z");
    const events = chatEvents(
      message({ kind: "person", name: "Ana" }, { ts: 253_402_300_800_000 }),
      now,
    );
    expect(events[1]).toMatchObject({ message: { ts: now } });
    expect(
      ChannelEventsBodySchema.safeParse(JSON.parse(JSON.stringify({ events })))
        .success,
    ).toBe(true);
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
      author_id: null,
      author_name: UNNAMED_AUTHOR,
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
    // An id, never the email: the agent's, else the member's public uid.
    const people = {
      names: {},
      handles: {},
      uids: { "person@example.com": "u123" },
    };
    expect(messageOf(TARGET, ROOM, line, people)?.author_id).toBe("u123");
    expect(
      messageOf(TARGET, ROOM, { ...line, agent_id: "a_example" }, people)
        ?.author_id,
    ).toBe("a_example");
    // Who posted it: a person (no kind), a person's agent, or a bot.
    expect(messageOf(TARGET, ROOM, line)?.kind).toBeNull();
    expect(
      messageOf(TARGET, ROOM, { ...line, kind: "agent", agent_kind: "claude" })
        ?.kind,
    ).toBe("agent");
    expect(
      messageOf(TARGET, ROOM, { ...line, kind: "agent", agent_kind: "channel" })
        ?.kind,
    ).toBe("bot");
    expect(
      messageOf(TARGET, ROOM, { ...line, agent_kind: "webhook" })?.kind,
    ).toBe("bot");
  });
});

describe("a line's author", () => {
  const people = {
    names: { "ana@example.com": "Ana", "raw@example.com": "raw@example.com" },
    handles: { "bia@example.com": "@bia", "raw@example.com": "raw" },
    uids: {},
  };
  const by = (author: string, agent_name?: string) =>
    authorNameOf({ author, agent_name }, people);

  test("is a name, else an @handle, else a generic label; never an email", () => {
    expect(by("ana@example.com")).toBe("Ana");
    expect(by("ANA@example.com")).toBe("Ana");
    expect(by("bia@example.com")).toBe("@bia");
    // A name that is an email is no name.
    expect(by("raw@example.com")).toBe("@raw");
    expect(by("gone@example.com")).toBe(UNNAMED_AUTHOR);
    expect(authorNameOf({ author: "ana@example.com" })).toBe(UNNAMED_AUTHOR);
  });

  test("an agent's line keeps the agent's own name", () => {
    expect(by("ana@example.com", "claude-3")).toBe("claude-3");
    expect(by("ana@example.com", "ana@example.com")).toBe("Ana");
  });
});

describe("the room's title", () => {
  let n = 0;
  /** Each test its own room: what deco.chat said about one is kept a while. */
  const nextRoom = () => `room_title_${++n}`;
  const installed = (room: string) => ({
    event_id: "e",
    type: "installed",
    room,
  });
  const reader = () => ({
    bot_id: BOT_ID,
    reader_access_token: "access-1",
    reader_expires_at: String(Date.now() + 60_000),
  });
  const deliver = (
    ctx: StudioContext,
    payload: unknown,
    credential: NativeCredential | null = { bot_id: BOT_ID },
  ) =>
    chatProvider.handleWebhook?.(payload, {
      ctx,
      target: TARGET,
      credential,
    });
  const bare = (room: string) => ({
    type: "conversation.upsert" as const,
    conversation: { id: room, kind: "room" },
  });

  test("an install reads it with the reader's token and stores it on the room's row", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ title: " Launch room " });
    const { ctx } = fakeContext(reader());
    expect(await deliver(ctx, installed(room))).toEqual([
      {
        type: "conversation.upsert",
        conversation: { id: room, kind: "room", title: "Launch room" },
      },
    ]);
    expect(pathsOf(seen).sort()).toEqual([
      `/api/books/${room}/bots`,
      `/api/books/${room}/link`,
    ]);
    expect(seen.every((s) => s.auth === "Bearer access-1")).toBe(true);
  });

  test("a room's first line reads it; a room Studio holds is not read again", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ title: "Launch room" });
    const message = {
      event_id: "e",
      type: "message",
      room,
      thread: "main",
      message: {
        id: 1,
        text: "@bot hi",
        from: { kind: "person", name: "Ana" },
      },
    };
    const first = await deliver(fakeContext(reader()).ctx, message);
    expect(first?.[0]).toMatchObject({
      conversation: { id: room, title: "Launch room" },
    });
    const again = await deliver(fakeContext(reader(), [room]).ctx, message);
    expect(again?.[0]).toMatchObject({ conversation: { id: room } });
    expect(again?.[0]).not.toHaveProperty("conversation.title");
    expect(seen).toHaveLength(2);
  });

  test("no reader, no bot in the room, a reader who isn't in it, or a failure: the id stays and the delivery goes on", async () => {
    let room = nextRoom();
    expect(
      await deliver(fakeContext({ bot_id: BOT_ID }).ctx, installed(room)),
    ).toEqual([bare(room)]);

    room = nextRoom();
    fakeRoom({ title: "Someone else's room", bots: ["fedcba9876543210"] });
    expect(await deliver(fakeContext(reader()).ctx, installed(room))).toEqual([
      bare(room),
    ]);

    room = nextRoom();
    fakeRoom({
      override: ({ url }) =>
        url.endsWith("/link")
          ? Response.json({ kind: "private" })
          : Response.json({ error: "forbidden" }, { status: 403 }),
    });
    const outside = fakeContext(reader());
    expect(await deliver(outside.ctx, installed(room))).toEqual([bare(room)]);
    // Not an auth failure: the reader's tokens stay.
    expect(outside.store.credential?.reader_access_token).toBe("access-1");

    room = nextRoom();
    fakeDecoChat(() => new Response("down", { status: 502 }));
    expect(await deliver(fakeContext(reader()).ctx, installed(room))).toEqual([
      bare(room),
    ]);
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
      "save_settings",
      "send_message",
      "open_thread",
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
      ["save_settings", "channels:manage"],
      ["send_message", "channels:send"],
      ["open_thread", "channels:send"],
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
    expect(
      bindAction(
        "chat",
        "open_thread",
        { conversation_id: ROOM, from_message_id: "7", title: "A task" },
        "bot-x",
      ),
    ).toMatchObject({ conversationId: ROOM, messageId: null });
    expect(() =>
      bindAction(
        "chat",
        "open_thread",
        { conversation_id: ROOM, from_message_id: "7", title: "A task" },
        "bot-x",
        { share: true },
      ),
    ).toThrow("not run 'open_thread'");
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
      reader_connected_by: null,
      reader_connected_at: null,
      // Both reply settings start off.
      welcome_message: null,
      allowed_email_domains: null,
      allowlist_mode: "room",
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

  test("send_message with an image posts it as one line, the text as its caption", async () => {
    const sent: {
      url: string;
      auth: string | null;
      type: string | null;
      form: FormData | null;
    }[] = [];
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        sent.push({
          url: input,
          auth: headers.get("authorization"),
          type: headers.get("content-type"),
          form: init?.body instanceof FormData ? init.body : null,
        });
        return Response.json({
          ok: true,
          id: 44,
          file: { name: "imagem.png", size: 8 },
        });
      },
    });
    const { ctx } = fakeContext({
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
    });
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(
      await call(ctx, "send_message", {
        conversation_id: ROOM,
        text: "antes e depois",
        thread: "thread:a1b2c3d4",
        client_id: "shot-evt-1",
        image: Buffer.from(png).toString("base64"),
        image_type: "image/png",
      }),
    ).toEqual({ ok: true, id: "44" });
    expect(sent).toHaveLength(1);
    const [req] = sent;
    expect(req?.url).toBe(
      `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/image`,
    );
    expect(req?.auth).toBe("Bearer bot-token-example");
    // The form sets its own multipart type: never the JSON one.
    expect(req?.type).toBeNull();
    const file = req?.form?.get("file");
    expect(file).toBeInstanceOf(Blob);
    expect((file as Blob).type).toBe("image/png");
    expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(png);
    expect(JSON.parse(String(req?.form?.get("meta")))).toEqual({
      text: "antes e depois",
      thread: "a1b2c3d4",
      client_id: "shot-evt-1",
    });
  });

  test("send_message needs text or an image, and an image its type", async () => {
    fakeDecoChat(() => Response.json({ ok: true, id: 1 }));
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    await expect(
      call(ctx, "send_message", { conversation_id: ROOM }),
    ).rejects.toThrow();
    await expect(
      call(ctx, "send_message", {
        conversation_id: ROOM,
        image: "iVBORw0KGgo=",
      }),
    ).rejects.toThrow();
  });

  test("a caller names the image by its path, never in base64", () => {
    expect(
      bindAction(
        "chat",
        "send_message",
        { conversation_id: ROOM, image_path: "/app/org/home/qa/shot.png" },
        "bot-x",
      ),
    ).toMatchObject({
      conversationId: ROOM,
      filePath: "/app/org/home/qa/shot.png",
    });
    expect(() =>
      bindAction(
        "chat",
        "send_message",
        {
          conversation_id: ROOM,
          image: "iVBORw0KGgo=",
          image_type: "image/png",
        },
        "bot-x",
      ),
    ).toThrow("in base64");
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

  test("open_thread opens a thread from the bot's line and returns its id", async () => {
    const seen = fakeDecoChat(() =>
      Response.json({ ok: true, thread: "0a1b2c3d", created: true, id: 9 }),
    );
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    expect(
      await call(ctx, "open_thread", {
        conversation_id: ROOM,
        from_message_id: "7",
        title: "  A task  ",
        text: "first line",
        client_id: "task-0001",
      }),
    ).toEqual({ ok: true, thread: "0a1b2c3d", created: true, id: "9" });
    expect(seen[0]).toMatchObject({
      url: `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/thread`,
      method: "POST",
      auth: "Bearer t-example",
      body: JSON.stringify({
        from_message_id: 7,
        title: "A task",
        text: "first line",
        client_id: "task-0001",
      }),
    });
  });

  test("open_thread returns the thread a line already has", async () => {
    fakeDecoChat(() =>
      Response.json({ ok: true, thread: "0a1b2c3d", id: null }),
    );
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    expect(
      await call(ctx, "open_thread", {
        conversation_id: ROOM,
        from_message_id: "7",
        title: "A task",
      }),
    ).toEqual({ ok: true, thread: "0a1b2c3d", created: false });
  });

  test("open_thread refuses bad input and passes on deco.chat's refusal", async () => {
    const seen = fakeDecoChat(() =>
      Response.json(
        { error: "not the bot's line", code: "not_own" },
        { status: 403 },
      ),
    );
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    await expect(
      call(ctx, "open_thread", {
        conversation_id: ROOM,
        from_message_id: "7",
        title: "x".repeat(201),
      }),
    ).rejects.toThrow("title");
    await expect(
      call(ctx, "open_thread", {
        conversation_id: ROOM,
        from_message_id: "7",
        title: "   ",
      }),
    ).rejects.toThrow("title");
    expect(seen).toHaveLength(0);
    const opened = call(ctx, "open_thread", {
      conversation_id: ROOM,
      from_message_id: "7",
      title: "A task",
    });
    await expect(opened).rejects.toBeInstanceOf(ChannelRefusal);
    await expect(opened).rejects.toThrow("HTTP 403: not the bot's line");
  });

  test("open_thread refuses an answer without a thread id", async () => {
    fakeDecoChat(() => Response.json({ ok: true }));
    const { ctx } = fakeContext({ bot_id: BOT_ID, bot_token: "t-example" });
    await expect(
      call(ctx, "open_thread", {
        conversation_id: ROOM,
        from_message_id: "7",
        title: "A task",
      }),
    ).rejects.toThrow("gave no id");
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

    expect(store.credential?.reader_state_user).toBe(USER);

    // Another state, or no code, connects nothing.
    expect(
      await finishReaderConnect(ctx, TARGET, {
        state: `${TARGET.connectionId}.forged`,
        code: "code-1",
        userId: USER,
      }),
    ).toBe(false);
    expect(
      await finishReaderConnect(ctx, TARGET, {
        state,
        code: "code-1",
        userId: USER,
      }),
    ).toBe(true);
    expect(store.credential).toMatchObject({
      bot_id: BOT_ID,
      reader_client_id: "client-example",
      reader_access_token: "access-1",
      reader_refresh_token: "refresh-1",
    });
    expect(store.credential?.reader_state).toBeUndefined();
    // Setup names the Studio user who connected the reader, and when.
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      reader_connected: true,
      reader_connected_by: USER,
      reader_connected_at: expect.any(String),
    });
    // Used once.
    expect(
      await finishReaderConnect(ctx, TARGET, {
        state,
        code: "code-1",
        userId: USER,
      }),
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

    // Disconnecting forgets the reader and who connected it.
    await call(ctx, "disconnect_reader", { confirm: true });
    expect(store.credential?.reader_access_token).toBeUndefined();
    expect(store.credential?.reader_connected_by).toBeUndefined();
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      reader_connected: false,
      reader_connected_by: null,
      reader_connected_at: null,
    });
  });

  test("the link is finished only by the Studio user who asked for it, and used up by anyone else", async () => {
    const seen = fakeDecoChat(({ url }) =>
      url.endsWith("/oauth/register")
        ? Response.json({ client_id: "client-example" })
        : Response.json({ access_token: "access-1", expires_in: 3600 }),
    );
    const { ctx, store } = fakeContext({ bot_id: BOT_ID });
    const stateOf = async () => {
      const linked = (await call(ctx, "connect_reader", {})) as {
        authorize_url: string;
      };
      return new URL(linked.authorize_url).searchParams.get("state") ?? "";
    };

    for (const userId of ["user_other", null]) {
      const state = await stateOf();
      expect(
        await finishReaderConnect(ctx, TARGET, {
          state,
          code: "code-1",
          userId,
        }),
      ).toBe(false);
      // The state is gone: the right user can't reuse that link either.
      expect(store.credential?.reader_state).toBeUndefined();
      expect(
        await finishReaderConnect(ctx, TARGET, {
          state,
          code: "code-1",
          userId: USER,
        }),
      ).toBe(false);
    }
    expect(store.credential?.reader_access_token).toBeUndefined();
    expect(seen.some((s) => s.url.endsWith("/oauth/token"))).toBe(false);

    // No Studio user, no link.
    const anonymous = fakeContext({ bot_id: BOT_ID });
    (anonymous.ctx as unknown as { auth: object }).auth = {};
    await expect(call(anonymous.ctx, "connect_reader", {})).rejects.toThrow(
      "signed-in Studio user",
    );
  });

  let n = 0;
  /** Each test its own room: what deco.chat said about one is kept a while. */
  const nextRoom = () => `room_read_${++n}`;
  const reader = (extra: NativeCredential = {}) => ({
    bot_id: BOT_ID,
    reader_access_token: "access-1",
    reader_expires_at: String(now + 60_000),
    ...extra,
  });
  const read = (
    ctx: StudioContext,
    room: string,
    opts: { limit?: number; before?: string; threadId?: string } = {},
  ) =>
    chatProvider.readMessages?.({
      ctx,
      target: TARGET,
      conversationId: room,
      limit: opts.limit ?? 20,
      ...opts,
    });

  test("reads a page of the room, newest first, with a cursor to older lines", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ page: page([5, 6, 7], true) });
    const { ctx } = fakeContext(reader());
    const got = await read(ctx, room, { limit: 500, before: "8" });
    if (!got || !("messages" in got)) throw new Error("no live page");
    expect(got.messages.map((m) => m.id)).toEqual(["7", "6", "5"]);
    expect(got.nextBefore).toBe("5");
    const messages = seen.find((s) => s.url.includes("/messages"));
    expect(messages?.url).toBe(
      `https://chat.example.com/api/books/${room}/messages?thread=main&limit=100&before=8`,
    );
    expect(messages?.auth).toBe("Bearer access-1");
  });

  test("a thread is read by its id; a cursor that isn't one is refused", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ page: page([1], false) });
    const { ctx } = fakeContext(reader());
    const got = await read(ctx, room, { threadId: "thread:a1b2c3d4" });
    expect(got).toMatchObject({ nextBefore: null });
    const messages = seen.find((s) => s.url.includes("/messages"));
    expect(new URL(messages?.url ?? "").searchParams.get("thread")).toBe(
      "a1b2c3d4",
    );
    await expect(
      read(ctx, room, { before: "eyJ0cyI6IjIwMjYifQ" }),
    ).rejects.toThrow("isn't a cursor");
  });

  test("an expired token is refreshed first", async () => {
    const room = nextRoom();
    const seen = fakeRoom({
      page: page([1], false),
      override: ({ url }) =>
        url.endsWith("/oauth/token")
          ? Response.json({ access_token: "access-2", expires_in: 3600 })
          : undefined,
    });
    const { ctx, store } = fakeContext(
      reader({
        reader_client_id: "client-example",
        reader_refresh_token: "refresh-1",
        reader_expires_at: String(now - 1),
      }),
    );
    await read(ctx, room);
    expect(pathsOf(seen)[0]).toBe("/oauth/token");
    expect(seen.slice(1).every((s) => s.auth === "Bearer access-2")).toBe(true);
    expect(store.credential).toMatchObject({
      reader_access_token: "access-2",
      reader_refresh_token: "refresh-1",
    });
  });

  test("names each author and ids them without their email, reading the members once a while", async () => {
    const room = nextRoom();
    const seen = fakeRoom({
      page: page([1, 2], false),
      people: {
        names: { "person@example.com": "Ana" },
        handles: { "person@example.com": "@ana" },
        uids: { "person@example.com": "u123" },
      },
    });
    const { ctx } = fakeContext(reader());
    const first = await read(ctx, room);
    if (!first || !("messages" in first)) throw new Error("no live page");
    expect(first.messages.map((m) => [m.author_name, m.author_id])).toEqual([
      ["Ana", "u123"],
      ["Ana", "u123"],
    ]);
    await read(ctx, room);
    expect(pathsOf(seen)).toEqual([
      `/api/books/${room}/bots`,
      `/api/books/${room}/messages`,
      `/api/books/${room}/room`,
      `/api/books/${room}/messages`,
    ]);
  });

  test("a room the channel's bot isn't in is not read live, whatever Studio holds", async () => {
    const room = nextRoom();
    const seen = fakeRoom({
      bots: ["fedcba9876543210"],
      page: page([1], false),
    });
    const { ctx } = fakeContext(reader());
    expect(await read(ctx, room)).toEqual({ notice: BOT_NOT_IN_ROOM });
    expect(pathsOf(seen)).toEqual([`/api/books/${room}/bots`]);
    // No bot saved: nothing to check against, so nothing is read.
    const none = fakeContext(reader({ bot_id: "" }));
    expect(await read(none.ctx, nextRoom())).toBeNull();
    expect(seen).toHaveLength(1);
  });

  test("a reader who isn't in the room keeps their tokens, and the list says why", async () => {
    fakeDecoChat(() => Response.json({ error: "forbidden" }, { status: 403 }));
    const credential = reader({
      reader_client_id: "client-example",
      reader_refresh_token: "refresh-1",
    });
    const { ctx, store } = fakeContext(credential);
    expect(await read(ctx, nextRoom())).toEqual({
      notice: READER_NOT_IN_ROOM,
    });
    expect(store.credential).toEqual(credential);
  });

  test("without a reader, or with one deco.chat refuses, Studio reads what it stored", async () => {
    const none = fakeContext({ bot_id: BOT_ID });
    expect(await read(none.ctx, nextRoom())).toBeNull();

    fakeDecoChat(() =>
      Response.json({ error: "invalid_grant" }, { status: 401 }),
    );
    const refused = fakeContext(
      reader({
        reader_client_id: "client-example",
        reader_refresh_token: "refresh-1",
      }),
    );
    expect(await read(refused.ctx, nextRoom())).toBeNull();
    // Its tokens are forgotten; the bot stays.
    expect(refused.store.credential).toEqual({
      bot_id: BOT_ID,
      reader_client_id: "client-example",
    });
  });

  test("a refusal after another request refreshed the tokens keeps the new ones", async () => {
    const { ctx, store } = fakeContext(
      reader({
        reader_client_id: "client-example",
        reader_refresh_token: "refresh-1",
        reader_expires_at: String(now - 1),
      }),
    );
    // The refresh token was already rotated by a concurrent read, which
    // saved its own tokens while this one waited.
    fakeDecoChat(() => {
      store.credential = {
        ...store.credential,
        reader_access_token: "access-concurrent",
        reader_refresh_token: "refresh-concurrent",
      };
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    expect(await read(ctx, nextRoom())).toBeNull();
    expect(store.credential).toMatchObject({
      reader_access_token: "access-concurrent",
      reader_refresh_token: "refresh-concurrent",
    });
  });
});

describe("the reply settings", () => {
  let n = 0;
  /** Each test its own room: whether the bot is in one is kept a while. */
  const nextRoom = () => `room_settings_${++n}`;
  const bot = {
    bot_id: BOT_ID,
    bot_token: "bot-token-example",
    signing_secret: SECRET,
  };
  const reader = {
    reader_access_token: "access-1",
    reader_expires_at: String(Date.now() + 60 * 60_000),
  };
  const lineIn = (room: string, thread = "main") => ({
    event_id: "e",
    type: "message",
    room,
    thread,
    message: { id: 7, text: "@bot hi", from: { kind: "person", name: "Ana" } },
  });
  const deliver = (
    ctx: StudioContext,
    payload: unknown,
    credential: NativeCredential,
  ) =>
    chatProvider.handleWebhook?.(payload, {
      ctx,
      target: TARGET,
      credential,
    });
  /** A line as the store gave it to the policy step. */
  const stored = (room: string, id = 7): InsertedMessage => ({
    connectionId: TARGET.connectionId,
    conversationId: room,
    externalId: String(id),
    ts: new Date(),
    threadId: null,
    authorId: null,
    authorName: "Ana",
    kind: null,
    text: "@bot hi",
    replyTo: null,
    mentions: [],
    addressedConnectionId: TARGET.connectionId,
  });
  /**
   * The policy step on one stored line: the verdict with deco.chat's
   * identity, then the provider's hook (welcome, notice). The policy is the
   * credential's legacy settings unless one is given.
   */
  const judged = async (
    credential: NativeCredential,
    room: string,
    opts: { id?: number; policy?: ChannelPolicy; first?: boolean } = {},
  ): Promise<PolicyVerdict> => {
    const { ctx } = fakeContext(credential, [room]);
    const context: PolicyContext = { ctx, target: TARGET, credential };
    const policy = opts.policy ?? legacyChatPolicy(credential) ?? {};
    const message = stored(room, opts.id);
    const identity = chatProvider.policyIdentity?.(context);
    if (!identity) throw new Error("deco.chat names people");
    const verdict = await judgeMessage(policy, message, identity);
    await chatProvider.policyApplied?.({ ...context, policy }, [
      { message, verdict, first: opts.first ?? false },
    ]);
    return verdict;
  };
  /** A room where the line is `author`'s; posts answer an id. */
  const roomWith = (
    author: string,
    override?: (seen: Seen) => Response | undefined,
  ) =>
    fakeRoom({
      page: {
        messages: [{ id: 7, thread: "main", author, ts: 1, text: "@bot hi" }],
        more: false,
      },
      override: (seen) =>
        override?.(seen) ??
        (seen.url.endsWith("/post")
          ? Response.json({ ok: true, id: 8 })
          : undefined),
    });
  const posts = (seen: Seen[]) => seen.filter((r) => r.url.endsWith("/post"));
  const kinds = (events: unknown) =>
    (events as { type: string }[] | undefined)?.map((e) => e.type);
  let warned: string[] = [];
  let restoreWarn = () => {};
  beforeEach(() => {
    warned = [];
    const spy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warned.push(String(args[0]));
      },
    );
    restoreWarn = () => spy.mockRestore();
  });
  afterEach(() => restoreWarn());
  const logged = () =>
    warned.flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  const lookupFailures = () =>
    logged().filter((l) => l.event === "channels_chat_lookup_failed");

  test("both are off until set: no welcome, and every line is stored without a read", async () => {
    expect(chatSettingsOf(null)).toEqual({
      welcome: null,
      allowedDomains: null,
      allowlistMode: "room",
    });
    expect(legacyChatPolicy(null)).toBeNull();
    expect(legacyChatPolicy(bot)).toBeNull();
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    const room = nextRoom();
    const installed = await deliver(
      fakeContext(bot).ctx,
      { event_id: "e", type: "installed", room },
      bot,
    );
    expect(kinds(installed)).toEqual(["conversation.upsert"]);
    const line = await deliver(fakeContext(bot, [room]).ctx, lineIn(room), bot);
    expect(kinds(line)).toEqual(["conversation.upsert", "message.upsert"]);
    expect(seen).toEqual([]);
  });

  test("a credential's settings from before are read as the connection's policy", () => {
    expect(
      legacyChatPolicy({
        ...bot,
        welcome_message: "Hi, room!",
        allowed_email_domains: "example.com,example.org",
      }),
    ).toEqual({
      allow: { email_domains: ["example.com", "example.org"] },
      welcome_message: "Hi, room!",
    });
    expect(
      legacyChatPolicy({
        ...bot,
        allowed_email_domains: "example.com",
        allowlist_mode: "author",
      }),
    ).toEqual({ allow: { email_domains: ["example.com"], scope: "author" } });
  });

  test("save_settings writes the connection's policy, normalized; null turns one off", async () => {
    const { ctx, store } = fakeContext(bot);
    expect(
      await call(ctx, "save_settings", {
        welcome_message: "  Hi, room!  ",
        allowed_email_domains: ["Example.COM", "@example.org", "example.com"],
      }),
    ).toEqual({
      saved: true,
      welcome_message: "Hi, room!",
      allowed_email_domains: ["example.com", "example.org"],
      // No mode saved: the whole room.
      allowlist_mode: "room",
    });
    expect(store.policy).toEqual({
      allow: { email_domains: ["example.com", "example.org"] },
      welcome_message: "Hi, room!",
    });
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      welcome_message: "Hi, room!",
      allowed_email_domains: ["example.com", "example.org"],
      allowlist_mode: "room",
    });
    expect(
      await call(ctx, "save_settings", { allowlist_mode: "author" }),
    ).toMatchObject({
      allowed_email_domains: ["example.com", "example.org"],
      allowlist_mode: "author",
    });
    expect(store.policy?.allow?.scope).toBe("author");
    await expect(
      call(ctx, "save_settings", { allowlist_mode: "anyone" }),
    ).rejects.toThrow("arguments");
    // Left out keeps it; null turns it off.
    expect(
      await call(ctx, "save_settings", { welcome_message: null }),
    ).toMatchObject({
      welcome_message: null,
      allowed_email_domains: ["example.com", "example.org"],
    });
    expect(store.policy?.welcome_message).toBeUndefined();
    expect(
      await call(ctx, "save_settings", { allowed_email_domains: null }),
    ).toMatchObject({ allowed_email_domains: null, allowlist_mode: "author" });
    await expect(
      call(ctx, "save_settings", { allowed_email_domains: ["not a domain"] }),
    ).rejects.toThrow("Not a domain");
    await expect(
      call(ctx, "save_settings", { allowed_email_domains: [] }),
    ).rejects.toThrow("arguments");
    await expect(
      call(ctx, "save_settings", { welcome_message: "" }),
    ).rejects.toThrow("arguments");
    // The bot's own credential is untouched; the scope stays beside it, for
    // the previous release.
    expect(store.credential).toEqual({ ...bot, allowlist_mode: "author" });
  });

  test("save_settings starts from a credential's settings, and keeps both the policy and them", async () => {
    const { ctx, store } = fakeContext({
      ...bot,
      welcome_message: "Hi, room!",
      allowed_email_domains: "example.com",
      allowlist_mode: "author",
    });
    expect(
      await call(ctx, "save_settings", { welcome_message: "Hello!" }),
    ).toEqual({
      saved: true,
      welcome_message: "Hello!",
      allowed_email_domains: ["example.com"],
      allowlist_mode: "author",
    });
    expect(store.policy).toEqual({
      allow: { email_domains: ["example.com"], scope: "author" },
      welcome_message: "Hello!",
    });
    // The previous release reads these: without them it answers everyone.
    expect(store.credential).toEqual({
      ...bot,
      welcome_message: "Hello!",
      allowed_email_domains: "example.com",
      allowlist_mode: "author",
    });
  });

  test("a policy set on the connection is kept in the credential's settings, as far as they can say it", async () => {
    const { ctx, store } = fakeContext({
      ...bot,
      ...reader,
      welcome_message: "Old line",
      allowlist_mode: "author",
    });
    const policy: ChannelPolicy = {
      allow: {
        email_domains: ["example.com", "example.org"],
        phones: ["15550000001"],
      },
      addressed_only: true,
      block: { emails: ["someone@example.org"] },
    };
    await chatProvider.policySaved?.(ctx, TARGET, policy);
    expect(store.credential).toEqual({
      ...bot,
      ...reader,
      allowed_email_domains: "example.com,example.org",
    });
    expect(legacyChatPolicy(store.credential)).toEqual({
      allow: { email_domains: ["example.com", "example.org"] },
    });
    // Cleared: nothing is left for the previous release either.
    await chatProvider.policySaved?.(ctx, TARGET, {});
    expect(store.credential).toEqual({ ...bot, ...reader });
  });

  test("a policy saved on the connection wins over a credential's settings", async () => {
    const { ctx } = fakeContext({ ...bot, welcome_message: "Old line" }, [], {
      welcome_message: "New line",
    });
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      welcome_message: "New line",
    });
  });

  test("an email is allowed only at a listed domain, exactly", () => {
    const domains = ["example.com"];
    expect(emailAtDomains("Ana@Example.com", domains)).toBe(true);
    expect(emailAtDomains("ana@sub.example.com", domains)).toBe(false);
    expect(emailAtDomains("ana@example.com.evil.test", domains)).toBe(false);
    expect(
      emailAtDomains("bot@example.com.invalid", ["example.com.invalid"]),
    ).toBe(false);
    expect(emailAtDomains("not-an-email", domains)).toBe(false);
  });

  test("the welcome is said once a room gets the bot, or on a room's first answered line", async () => {
    const credential = { ...bot, welcome_message: "Hi, room!" };
    let room = nextRoom();
    let seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    await deliver(
      fakeContext(credential).ctx,
      { event_id: "e", type: "installed", room },
      credential,
    );
    expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
      { text: "Hi, room!", client_id: `welcome-${BOT_ID}-${room}` },
    ]);
    expect(posts(seen)[0]?.auth).toBe("Bearer bot-token-example");

    // A line is stored as it comes; the welcome waits for the policy.
    room = nextRoom();
    seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    const first = await deliver(
      fakeContext(credential).ctx,
      lineIn(room),
      credential,
    );
    expect(kinds(first)).toEqual(["conversation.upsert", "message.upsert"]);
    expect(posts(seen)).toHaveLength(0);
    expect(await judged(credential, room, { first: true })).toBe("allowed");
    expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
      { text: "Hi, room!", client_id: `welcome-${BOT_ID}-${room}` },
    ]);

    // A room the bot heard from before had it.
    seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    await judged(credential, room, { first: false });
    expect(posts(seen)).toHaveLength(0);

    // A failed welcome never fails the step.
    room = nextRoom();
    fakeDecoChat(() => Response.json({ error: "gone" }, { status: 404 }));
    expect(await judged(credential, room, { first: true })).toBe("allowed");
    expect(logged().map((l) => l.event)).toContain(
      "channels_chat_welcome_failed",
    );
  });

  test("author scope takes a line from an allowed author, read with the reader's token", async () => {
    const credential = {
      ...bot,
      ...reader,
      allowed_email_domains: "example.com",
      allowlist_mode: "author",
    };
    const room = nextRoom();
    const seen = roomWith("ana@example.com");
    expect(await judged(credential, room)).toBe("allowed");
    const read = seen.find((r) => r.url.includes("/messages?"));
    expect(read?.auth).toBe("Bearer access-1");
    const query = new URL(read?.url ?? "http://x").searchParams;
    expect(query.get("thread")).toBe("main");
    expect(query.get("before")).toBe("8");
    // The room isn't asked about.
    expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
  });

  test("author scope refuses a line from anyone else, and says nothing to them", async () => {
    const credential = {
      ...bot,
      ...reader,
      allowed_email_domains: "example.com",
      allowlist_mode: "author",
      welcome_message: "Hi, room!",
    };
    const room = nextRoom();
    const seen = roomWith("someone@example.org");
    expect(await judged(credential, room, { first: true })).toBe("not_allowed");
    // No welcome on a line that isn't answered, and no notice.
    expect(posts(seen)).toHaveLength(0);
  });

  test("author scope fails closed: no reader, a reader outside the room, a failure, a line not found", async () => {
    const on = {
      ...bot,
      allowed_email_domains: "example.com",
      allowlist_mode: "author",
    };
    const verdicts: PolicyVerdict[] = [];
    const check = async (credential: NativeCredential) => {
      verdicts.push(await judged(credential, nextRoom()));
    };

    fakeDecoChat(() => Response.json({ ok: true }));
    await check(on);

    roomWith("ana@example.com", (seen) =>
      seen.url.includes("/messages?")
        ? Response.json({ error: "forbidden" }, { status: 403 })
        : undefined,
    );
    await check({ ...on, ...reader });

    roomWith("ana@example.com", (seen) =>
      seen.url.includes("/messages?")
        ? new Response("down", { status: 502 })
        : undefined,
    );
    await check({ ...on, ...reader });

    fakeRoom({ page: { messages: [], more: false } });
    await check({ ...on, ...reader });

    expect(verdicts).toEqual([
      "unchecked",
      "unchecked",
      "unchecked",
      "unchecked",
    ]);
    // Why is logged, never who wrote it.
    expect(lookupFailures()).toEqual(
      ["no_reader", "reader_not_in_room", "error", "not_found"].map(
        (reason) => ({
          event: "channels_chat_lookup_failed",
          connection_id: TARGET.connectionId,
          lookup: "author",
          reason,
        }),
      ),
    );
  });

  test("a blocked author is refused whatever the allowlist, and told nothing", async () => {
    const credential = { ...bot, ...reader };
    const seen = roomWith("someone@example.org");
    expect(
      await judged(credential, nextRoom(), {
        policy: { block: { email_domains: ["example.org"] } },
      }),
    ).toBe("blocked");
    expect(posts(seen)).toHaveLength(0);
  });

  test("with a block list, a line whose author can't be read is refused, and nobody is told", async () => {
    const seen = roomWith("someone@example.org");
    // No reader: nobody can say who wrote it.
    expect(
      await judged(bot, nextRoom(), {
        policy: { block: { email_domains: ["example.net"] } },
      }),
    ).toBe("unknown_author");
    expect(posts(seen)).toHaveLength(0);
  });

  test("a phone allowlist matches nobody in deco.chat", async () => {
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    expect(
      await judged(bot, nextRoom(), {
        policy: { allow: { phones: ["15550000000"] } },
      }),
    ).toBe("not_allowed");
    // Nothing was asked; the room is told why.
    expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
    expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
      ROOM_NOT_ALLOWED_NOTICE,
    );
  });

  describe("room scope", () => {
    const on = { ...bot, allowed_email_domains: "example.com" };
    /**
     * A room where deco.chat's members check answers `members` (a status, or
     * `all_match`), the reader's snapshot lists `emails`, and posts answer an
     * id.
     */
    const roomOf = (
      opts: {
        members?: number | boolean | "hang";
        emails?: unknown[];
        snapshot?: number;
      } = {},
    ) =>
      fakeDecoChat((seen) => {
        const path = new URL(seen.url).pathname;
        if (path.endsWith("/post")) return Response.json({ ok: true, id: 8 });
        if (path.endsWith("/members")) {
          const m = opts.members ?? 404;
          if (m === "hang") return new Promise<Response>(() => {}) as never;
          return typeof m === "boolean"
            ? Response.json({ all_match: m })
            : Response.json({ error: "not found" }, { status: m });
        }
        if (path.endsWith("/room")) {
          return opts.snapshot
            ? Response.json({ error: "no" }, { status: opts.snapshot })
            : Response.json({ members: opts.emails ?? [] });
        }
        return Response.json({ messages: [], more: false });
      });
    const take = (room: string, credential: NativeCredential, id = 7) =>
      judged(credential, room, { id });

    test("is the default: a credential with domains and no mode checks the room", async () => {
      const room = nextRoom();
      const seen = roomOf({ members: true });
      expect(await take(room, on)).toBe("allowed");
      // Asked with the bot's token, never the line read back.
      const asked = seen.find((r) => r.url.includes("/members?"));
      expect(new URL(asked?.url ?? "http://x").pathname).toBe(
        `/bot/${BOT_ID}/rooms/${room}/members`,
      );
      expect(asked?.auth).toBe("Bearer bot-token-example");
      expect(
        new URL(asked?.url ?? "http://x").searchParams.get("domains"),
      ).toBe("example.com");
      expect(seen.some((r) => r.url.includes("/messages?"))).toBe(false);
      expect(posts(seen)).toHaveLength(0);
    });

    test("refuses the line when someone in the room is outside, and says why once", async () => {
      const room = nextRoom();
      const seen = roomOf({ members: false });
      expect(await take(room, { ...on, ...reader })).toBe("not_allowed");
      expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
        {
          text: ROOM_NOT_ALLOWED_NOTICE,
          thread: "main",
          reply_to: 7,
          client_id: expect.stringMatching(/^notice-[0-9a-f]{40}$/),
        },
      ]);
      expect(posts(seen)[0]?.auth).toBe("Bearer bot-token-example");
      // A no from deco.chat isn't asked of the reader.
      expect(pathsOf(seen).some((p) => p.endsWith("/room"))).toBe(false);
    });

    test("without deco.chat's answer, reads the members with the reader's token; bots don't count", async () => {
      let room = nextRoom();
      let seen = roomOf({
        emails: ["Ana@Example.com", `bot-${BOT_ID}@channel.invalid`],
      });
      expect(await take(room, { ...on, ...reader })).toBe("allowed");
      expect(seen.find((r) => r.url.endsWith("/room"))?.auth).toBe(
        "Bearer access-1",
      );

      room = nextRoom();
      seen = roomOf({ emails: ["ana@example.com", "bia@example.org"] });
      expect(await take(room, { ...on, ...reader })).toBe("not_allowed");
      expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
        ROOM_NOT_ALLOWED_NOTICE,
      );

      // A room with no person in it isn't all at the domains.
      room = nextRoom();
      roomOf({ emails: [`bot-${BOT_ID}@channel.invalid`] });
      expect(await take(room, { ...on, ...reader })).toBe("not_allowed");

      // More domains than deco.chat's route takes: the reader is asked alone.
      room = nextRoom();
      seen = roomOf({ members: true, emails: ["ana@example.com"] });
      const many = Array.from({ length: 11 }, (_, i) => `example${i}.com`);
      await take(room, {
        ...on,
        ...reader,
        allowed_email_domains: ["example.com", ...many].join(","),
      });
      expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
      expect(pathsOf(seen).some((p) => p.endsWith("/room"))).toBe(true);
    });

    test("fails closed: no reader, a reader outside the room, an error, a timeout", async () => {
      const verdicts: PolicyVerdict[] = [];
      const check = async (
        credential: NativeCredential,
        opts: Parameters<typeof roomOf>[0],
      ) => {
        const seen = roomOf(opts);
        verdicts.push(await take(nextRoom(), credential));
        expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
          ROOM_UNCHECKED_NOTICE,
        );
      };
      await check(on, { members: 404 });
      await check({ ...on, ...reader }, { members: 429, snapshot: 403 });
      await check({ ...on, ...reader }, { members: 502, snapshot: 502 });
      // A member list with anything but emails in it can't be read.
      await check(
        { ...on, ...reader },
        { emails: ["ana@example.com", { email: "bia@example.org" }] },
      );
      await check({ ...on, ...reader }, { members: "hang" });
      expect(verdicts.every((v) => v === "unchecked")).toBe(true);
      expect(lookupFailures().map((l) => l.reason)).toEqual([
        "no_reader",
        "reader_not_in_room",
        "error",
        "error",
        "timeout",
      ]);
      // Why deco.chat's check didn't answer is logged, never who is in the room.
      expect(
        logged().filter(
          (l) => l.event === "channels_chat_members_check_failed",
        ),
      ).toHaveLength(4);
    });

    test("keeps the room's answer a minute, and says why at most once in it", async () => {
      const room = nextRoom();
      let seen = roomOf({ members: false });
      // Lines that arrive together share one check.
      await Promise.all([take(room, on, 7), take(room, on, 8)]);
      expect(await take(room, on, 9)).toBe("not_allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);
      expect(posts(seen)).toHaveLength(1);

      // Another list of domains is asked again.
      seen = roomOf({ members: true });
      const other = { ...on, allowed_email_domains: "example.org" };
      expect(await take(room, other, 10)).toBe("allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);

      // A yes is kept too.
      seen = roomOf({ members: false });
      expect(await take(room, other, 11)).toBe("allowed");
      expect(seen).toEqual([]);
    });
  });
});
