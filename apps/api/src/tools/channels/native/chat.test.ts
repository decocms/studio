import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelEvent, InsertedMessage } from "@/storage/channels";
import { isGrantExpired } from "@/storage/credentials";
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
  BOT_NOT_ALLOWED,
  BOT_NOT_IN_ROOM,
  chatEvents,
  chatProvider,
  chatSettingsOf,
  ROOM_NOT_ALLOWED_NOTICE,
  ROOM_UNCHECKED_NOTICE,
  threadIdOf,
  threadOfId,
} from "./chat";
import {
  __setDecoChatForTesting,
  decoSignedAt,
  signedEventId,
} from "./chat-client";
import { refuseNetwork } from "./test-helpers";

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
 * A context with only what the provider uses: the connection's bot, the
 * caller's sign-in, its policy, and the rooms Studio holds, by title.
 */
function fakeContext(
  opts: {
    bot?: boolean;
    signedIn?: boolean;
    name?: string;
    policy?: ChannelPolicy;
    held?: string[];
  } = {},
) {
  const { bot = true, signedIn = false, held = [] } = opts;
  const store = {
    policy: opts.policy ?? null,
    externalId: bot ? BOT_ID : "bot-example",
    rooms: new Map<string, string | null>(held.map((id) => [id, null])),
    /** The credentials by purpose, which here is their id too. */
    secrets: new Map<string, string>([
      ...(bot ? [["api", "bot-token-example"] as const] : []),
      ...(signedIn ? [["sign-in", "access-1"] as const] : []),
    ]),
    signedInBy: USER,
    signInEnds: new Date(Date.now() + 3_600_000),
  };
  const ctx = {
    baseUrl: BASE,
    auth: { user: { id: USER } },
    storage: {
      channels: {
        holdsConversation: async (
          _org: string,
          target: { conversationId: string },
        ) => store.rooms.has(target.conversationId),
        listConversations: async () => ({
          conversations: [...store.rooms].map(([id, title]) => ({ id, title })),
        }),
        ingest: async (_org: string, _conn: string, events: ChannelEvent[]) => {
          for (const e of events) {
            if (e.type !== "conversation.upsert") continue;
            store.rooms.set(e.conversation.id, e.conversation.title ?? null);
          }
        },
        getConnection: async () => ({
          connection: { name: opts.name ?? "Example bot" },
        }),
        connectionPolicy: async () => ({
          organizationId: TARGET.organizationId,
          source: "chat",
          externalId: store.externalId,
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
      credentials: {
        isExpired: isGrantExpired,
        read: async ({ purpose }: { purpose: string }) => {
          const secret = store.secrets.get(purpose);
          const createdBy = purpose === "sign-in" ? store.signedInBy : USER;
          return secret ? { id: purpose, secret, createdBy } : null;
        },
        get: async (id: string) => {
          const accessToken = store.secrets.get(id);
          return accessToken
            ? {
                connectionId: id,
                accessToken,
                refreshToken: `refresh-of-${accessToken}`,
                expiresAt: id === "sign-in" ? store.signInEnds : null,
                clientId: "client-example",
              }
            : null;
        },
        save: async (
          { purpose }: { purpose: string },
          { secret }: { secret: string },
        ) => {
          store.secrets.set(purpose, secret);
          return purpose;
        },
        saveAccount: async (
          _target: unknown,
          externalId: string,
          credentials: Record<string, { secret: string }>,
        ) => {
          store.externalId = externalId;
          for (const [purpose, { secret }] of Object.entries(credentials)) {
            store.secrets.set(purpose, secret);
          }
          return true;
        },
        remove: async ({ purpose }: { purpose: string }) =>
          store.secrets.delete(purpose),
        deleteIfUnchanged: async (read: {
          connectionId: string;
          accessToken: string;
        }) =>
          store.secrets.get(read.connectionId) === read.accessToken &&
          store.secrets.delete(read.connectionId),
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
 * A fake deco.chat room as its bot reads it: the title and a page of lines,
 * newest first; `status` refuses the read.
 */
function fakeRoom(
  opts: {
    title?: string;
    lines?: Record<string, unknown>[];
    more?: boolean;
    status?: number;
  } = {},
) {
  const { title = "", lines = [], more = false, status = 200 } = opts;
  return fakeDecoChat(() =>
    status === 200
      ? Response.json({ room: { id: ROOM, title }, messages: lines, more })
      : Response.json({ error: "no" }, { status }),
  );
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

refuseNetwork();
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
    expect(await chatProvider.verifyWebhook?.(delivery, SECRET)).toEqual({
      ok: true,
      deliveryId: "evt-1",
      timestamp: new Date(at * 1000),
    });
    expect(await chatProvider.verifyWebhook?.(delivery, null)).toEqual({
      ok: false,
    });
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

describe("the room's title", () => {
  const installed = { event_id: "e", type: "installed", room: ROOM };
  const deliver = (ctx: StudioContext, payload: unknown) =>
    chatProvider.handleWebhook?.(payload, { ctx, target: TARGET });

  test("an install reads it as the bot and stores it on the room's row", async () => {
    const seen = fakeRoom({ title: " Launch room " });
    expect(await deliver(fakeContext().ctx, installed)).toEqual([
      {
        type: "conversation.upsert",
        conversation: { id: ROOM, kind: "room", title: "Launch room" },
      },
    ]);
    expect(seen).toMatchObject([
      {
        url: `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/messages?limit=1`,
        auth: "Bearer bot-token-example",
      },
    ]);
  });

  test("a room's first line reads it; a room Studio holds is not read again", async () => {
    const seen = fakeRoom({ title: "Launch room" });
    const message = {
      event_id: "e",
      type: "message",
      room: ROOM,
      thread: "main",
      message: {
        id: 1,
        text: "@bot hi",
        from: { kind: "person", name: "Ana" },
      },
    };
    const first = await deliver(fakeContext().ctx, message);
    expect(first?.[0]).toMatchObject({
      conversation: { id: ROOM, title: "Launch room" },
    });
    const again = await deliver(fakeContext({ held: [ROOM] }).ctx, message);
    expect(again?.[0]).toMatchObject({ conversation: { id: ROOM } });
    expect(again?.[0]).not.toHaveProperty("conversation.title");
    expect(seen).toHaveLength(1);
  });

  test("a bot that may not read the room, or a failure: the id stays and the delivery goes on", async () => {
    const bare: ChannelEvent[] = [
      { type: "conversation.upsert", conversation: { id: ROOM, kind: "room" } },
    ];
    for (const status of [403, 404, 502]) {
      const seen = fakeRoom({ status });
      expect(await deliver(fakeContext().ctx, installed)).toEqual(bare);
      expect(seen).toHaveLength(1);
    }
    const seen = fakeRoom();
    const none = fakeContext({ bot: false });
    expect(await deliver(none.ctx, installed)).toEqual(bare);
    expect(seen).toHaveLength(0);
  });
});

describe("the chat provider", () => {
  test("lists its setup and send actions, each one inventoried with no account", async () => {
    const tools = (await chatProvider.listTools()).map((t) => t.name);
    expect(tools).toEqual([
      "setup_status",
      "sign_in",
      "list_rooms",
      "add_to_room",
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
      ["sign_in", "channels:manage"],
      ["list_rooms", "channels:manage"],
      ["add_to_room", "channels:manage"],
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

  test("before the bot is in a room, setup says so and nothing is sent", async () => {
    const { ctx } = fakeContext({ bot: false });
    expect(await call(ctx, "setup_status", {})).toEqual({
      bot_saved: false,
      bot_id: null,
      rooms: [],
      connected_by: null,
      signed_in: false,
      // Both reply settings start off.
      welcome_message: null,
      allowed_email_domains: null,
      allowlist_mode: "room",
    });
    await expect(
      call(ctx, "send_message", { conversation_id: ROOM, text: "hi" }),
    ).rejects.toThrow("no bot yet");
  });

  test("send_message posts as the bot, in the thread, answering the line", async () => {
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 43 }));
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
      auth: "Bearer bot-token-example",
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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
    const { ctx } = fakeContext();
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

describe("putting the bot in a room", () => {
  const WEBHOOK = `${BASE}/api/_channels/native/chat/${TARGET.connectionId}/webhook`;

  /** The person's email in deco.chat. */
  const EMAIL = "member@example.com";

  /**
   * A fake deco.chat with the person's rooms, by title, and their bots, which
   * read only the rooms where they were let. The first `taken` names asked
   * for are someone else's.
   */
  function fakeRooms(
    books: Record<string, unknown>[],
    { taken = 0 }: { taken?: number } = {},
  ) {
    interface FakeBot {
      id: string;
      url: string;
      token: string;
      created_by: string;
      rooms: Set<string>;
      /** Of them, the ones it may read. */
      reads: Set<string>;
      /** Its events failed too many times in a row; `down`: they still do. */
      status?: "active" | "paused" | "down";
    }
    const bots: FakeBot[] = [];
    let made = 0;
    let names = 0;
    const no = (status: number, error: string) =>
      Response.json({ error }, { status });
    const seen = fakeDecoChat(({ url, method, auth, body }) => {
      const path = new URL(url).pathname;
      if (path === "/oauth/token") return Response.json({});
      const [, botId, seat = "", act] =
        /^\/bot\/(\w+)\/rooms\/([\w-]+)\/(\w+)$/.exec(path) ?? [];
      if (act) {
        const bot = bots.find(
          (b) =>
            b.id === botId && auth === `Bearer ${b.token}` && b.rooms.has(seat),
        );
        if (!bot) return no(404, "bot not found");
        if (act !== "messages") return Response.json({ ok: true, id: 1 });
        const { title } = books.find((r) => r.id === seat) ?? {};
        return bot.reads.has(seat)
          ? Response.json({
              room: { id: seat, title },
              messages: [],
              more: false,
            })
          : no(403, "no one let this bot read the room");
      }
      if (!["Bearer access-1", "Bearer access-2"].includes(auth ?? "")) {
        return no(401, "unauthenticated");
      }
      if (path === "/api/me") return Response.json({ email: EMAIL, books });
      if (path === "/api/me/bots") {
        return Response.json({
          bots: bots.map((b) => ({
            id: b.id,
            rooms: books
              .filter((r) => b.rooms.has(String(r.id)))
              .map((r) => ({ room: r.id, title: r.title, status: "active" })),
          })),
        });
      }
      const [, room = "", id, what] =
        /^\/api\/books\/([^/]+)\/bots(?:\/(\w+)\/([\w-]+))?$/.exec(path) ?? [];
      if (!books.some((r) => r.id === room)) return no(403, "forbidden");
      const here = bots.filter((b) => b.rooms.has(room));
      if (method === "GET") {
        return Response.json({
          bots: here.map(({ id, url, created_by }) => ({
            id,
            url,
            created_by,
          })),
        });
      }
      if (what) {
        const bot = here.find((b) => b.id === id);
        if (!bot) return no(404, "bot not found");
        if (what === "test") {
          const ok = bot.status !== "down";
          if (ok) bot.status = "active";
          return Response.json({ ok });
        }
        if (what === "reads") bot.reads.add(room);
        if (what === "rotate-token") bot.token = `token-${++made}`;
        return Response.json({
          id,
          name: "example-bot",
          ...(what === "rotate-token" ? { token: bot.token } : {}),
          ...(what === "rotate-secret" ? { signing_secret: "new-secret" } : {}),
        });
      }
      const asked = JSON.parse(body);
      if (asked.bot_id) {
        const bot = bots.find(
          (b) => b.id === asked.bot_id && b.token === asked.token,
        );
        if (!bot) return no(404, "bot not found");
        bot.rooms.add(room);
        if (asked.reads) bot.reads.add(room);
        return Response.json({ id: bot.id, name: "example-bot" });
      }
      const handle = asked.name.toLowerCase().replaceAll(" ", "-");
      if (++names <= taken) {
        return Response.json(
          { error: "handle_taken", taken_by: "bot", handle },
          { status: 409 },
        );
      }
      const bot = {
        id: String(++made).padStart(16, "0"),
        url: asked.url,
        token: `token-${made}`,
        created_by: EMAIL,
        rooms: new Set([room]),
        reads: new Set(asked.reads ? [room] : []),
      };
      bots.push(bot);
      return Response.json({
        id: bot.id,
        name: handle,
        token: bot.token,
        signing_secret: "secret-example",
      });
    });
    return { seen, bots };
  }
  const ROOMS = [
    { id: "room-a", title: "First room" },
    { id: "room-b", title: "Second room" },
  ];
  /** What was asked of deco.chat, but for the reads. */
  const changes = (seen: Seen[]) =>
    seen
      .filter((s) => s.method !== "GET")
      .map((s) => new URL(s.url).pathname)
      .filter((path) => !path.startsWith("/bot/"));

  test("lists the rooms that can have a bot, for the person who signed in only", async () => {
    fakeRooms([
      ...ROOMS,
      { id: "dm-1", title: "Someone", dm: { with: "someone" } },
      { id: "room-p", title: "Sensitive", private: 1 },
      { id: `si${"0".repeat(20)}`, title: "Inbox" },
    ]);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    expect(await call(ctx, "list_rooms", {})).toEqual({ rooms: ROOMS });
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      signed_in: true,
    });

    // Another person of the organization doesn't act as them.
    const other = { ...ctx, auth: { user: { id: "user_other" } } };
    for (const [tool, args] of [
      ["list_rooms", {}],
      ["add_to_room", { room: "room-a" }],
    ] as const) {
      await expect(
        call(other as unknown as StudioContext, tool, args),
      ).rejects.toThrow("You aren't signed in to deco.chat");
    }
    expect(store.secrets.get("sign-in")).toBe("access-1");

    // An hour later nobody does: it is ended at deco.chat too.
    store.signInEnds = new Date(Date.now() - 1);
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      signed_in: false,
    });
    expect(store.secrets.size).toBe(0);
  });

  test("two rooms in a row: one bot, named after the channel, that reads both, and no login kept", async () => {
    const { seen, bots } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    expect(await call(ctx, "add_to_room", { room: "room-a" })).toEqual({
      ok: true,
      room: ROOMS[0],
      bot_name: "example-bot",
    });
    expect(bots).toMatchObject([{ url: WEBHOOK, reads: new Set(["room-a"]) }]);
    expect(store.externalId).toBe(bots[0]?.id ?? "");
    // The sign-in did its job: it ends, at deco.chat too.
    expect(Object.fromEntries(store.secrets)).toEqual({
      api: "token-1",
      webhook: "secret-example",
    });
    expect(changes(seen)).toEqual(["/api/books/room-a/bots", "/oauth/token"]);
    expect(seen.at(-1)?.body).toBe(
      "token=refresh-of-access-1&token_type_hint=refresh_token&client_id=client-example",
    );
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      bot_saved: true,
      rooms: [ROOMS[0]],
      connected_by: USER,
      signed_in: false,
    });

    store.secrets.set("sign-in", "access-2");
    await call(ctx, "add_to_room", { room: "room-b" });
    expect(bots).toMatchObject([{ reads: new Set(["room-a", "room-b"]) }]);
    expect(store.secrets.get("api")).toBe("token-1");
    expect(store.secrets.has("sign-in")).toBe(false);
    expect(await call(ctx, "setup_status", {})).toMatchObject({ rooms: ROOMS });
  });

  test("two rooms at the same time: one bot, and the other room asks for a new sign-in", async () => {
    const { bots } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    const added = await Promise.allSettled(
      ROOMS.map(({ id }) => call(ctx, "add_to_room", { room: id })),
    );
    expect(added.map((a) => a.status)).toEqual(["fulfilled", "rejected"]);
    expect(String((added[1] as PromiseRejectedResult).reason)).toContain(
      "each sign-in is for one room",
    );
    expect(bots).toMatchObject([{ rooms: new Set(["room-a"]) }]);
    expect(store.externalId).toBe(bots[0]?.id ?? "");
  });

  test("someone else's sign-in, made while the bot is being added, stays theirs", async () => {
    fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    const { credentials } = ctx.storage;
    const { saveAccount } = credentials;
    credentials.saveAccount = (...args) => {
      store.secrets.set("sign-in", "access-2");
      store.signedInBy = "user_other";
      return saveAccount(...args);
    };
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(Object.fromEntries(store.secrets)).toEqual({
      api: "token-1",
      webhook: "secret-example",
      "sign-in": "access-2",
    });

    // As does one made while deco.chat refuses the sign-in before it.
    fakeDecoChat(() => {
      store.secrets.set("sign-in", "access-3");
      return Response.json({ error: "unauthenticated" }, { status: 401 });
    });
    store.signedInBy = USER;
    await expect(call(ctx, "list_rooms", {})).rejects.toThrow(
      "You aren't signed in to deco.chat",
    );
    expect(store.secrets.get("sign-in")).toBe("access-3");
  });

  test("a room renamed in deco.chat, and a bot removed there, show as they are now", async () => {
    const rooms = ROOMS.map((r) => ({ ...r }));
    const { bots } = fakeRooms(rooms);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    await call(ctx, "add_to_room", { room: "room-a" });
    store.secrets.set("sign-in", "access-2");
    await call(ctx, "add_to_room", { room: "room-b" });

    if (rooms[0]) rooms[0].title = "Renamed room";
    bots[0]?.rooms.delete("room-b");
    // One it may not read keeps the name Studio has.
    bots[0]?.rooms.add("room-c");
    store.rooms.set("room-c", "Their room");
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      rooms: [
        { id: "room-a", title: "Renamed room" },
        { id: "room-c", title: "Their room" },
      ],
    });
    expect(store.rooms.get("room-a")).toBe("Renamed room");

    // deco.chat doesn't answer: what Studio has.
    fakeDecoChat(() => new Response("down", { status: 502 }));
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      rooms: [
        { id: "room-a", title: "Renamed room" },
        { id: "room-b", title: "Second room" },
        { id: "room-c", title: "Their room" },
      ],
    });
  });

  test("a bot that left its last room is made again", async () => {
    const { bots } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ signedIn: true });
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(bots).toHaveLength(1);
    expect(store.externalId).toBe(bots[0]?.id ?? "");
    expect(store.secrets.get("api")).toBe("token-1");
  });

  test("in a room that already has it, the bot may read, is renewed, tested and turned on", async () => {
    const { seen, bots } = fakeRooms(ROOMS);
    bots.push({
      id: BOT_ID,
      url: WEBHOOK,
      token: "bot-token-example",
      created_by: EMAIL,
      rooms: new Set(["room-a"]),
      reads: new Set(),
      status: "paused",
    });
    // Saved, or with this channel's URL when its install's answer got lost.
    for (const bot of [true, false]) {
      seen.length = 0;
      const { ctx, store } = fakeContext({ bot, signedIn: true });
      await call(ctx, "add_to_room", { room: "room-a" });
      expect(changes(seen)).toEqual([
        `/api/books/room-a/bots/${BOT_ID}/reads`,
        `/api/books/room-a/bots/${BOT_ID}/rotate-secret`,
        `/api/books/room-a/bots/${BOT_ID}/rotate-token`,
        `/api/books/room-a/bots/${BOT_ID}/test`,
        "/oauth/token",
      ]);
      expect(bots).toHaveLength(1);
      expect(bots[0]?.status).toBe("active");
      expect(store.externalId).toBe(BOT_ID);
      expect(store.secrets.get("api")).toBe(bots[0]?.token ?? "");
      expect(store.secrets.get("webhook")).toBe("new-secret");
    }

    // Its events still don't arrive: said, with the way to try again.
    if (bots[0]) bots[0].status = "down";
    const { ctx, store } = fakeContext({ signedIn: true });
    store.secrets.set("api", bots[0]?.token ?? "");
    await expect(call(ctx, "add_to_room", { room: "room-a" })).rejects.toThrow(
      "Pick the room again",
    );
    expect(store.secrets.get("api")).toBe(bots[0]?.token ?? "");
    expect(store.secrets.has("sign-in")).toBe(true);
  });

  test("a bot with this channel's URL that someone else put in the room isn't taken", async () => {
    const { bots } = fakeRooms(ROOMS);
    bots.push({
      id: BOT_ID,
      url: WEBHOOK,
      token: "theirs",
      created_by: "someone@example.com",
      rooms: new Set(["room-a"]),
      reads: new Set(),
    });
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(bots).toHaveLength(2);
    expect(bots[0]?.token).toBe("theirs");
    expect(store.externalId).toBe(bots[1]?.id ?? "");
  });

  test("a token changed in deco.chat is renewed where the bot is, before another room", async () => {
    const { bots } = fakeRooms(ROOMS);
    bots.push({
      id: BOT_ID,
      url: WEBHOOK,
      token: "changed-by-hand",
      created_by: EMAIL,
      rooms: new Set(["room-a"]),
      reads: new Set(),
    });
    const { ctx } = fakeContext({ signedIn: true });
    await expect(call(ctx, "add_to_room", { room: "room-b" })).rejects.toThrow(
      "Pick First room first",
    );
    expect(bots).toHaveLength(1);
  });

  test("a name someone else has never stops it: it gets one like it", async () => {
    const { seen } = fakeRooms(ROOMS, { taken: 2 });
    const { ctx } = fakeContext({
      bot: false,
      signedIn: true,
      name: "Support",
    });
    const { bot_name } = (await call(ctx, "add_to_room", {
      room: "room-a",
    })) as { bot_name: string };
    expect(bot_name).toMatch(/^support-bot-[0-9a-f]{4}$/);
    expect(
      seen
        .filter((s) => s.url.endsWith("/bots") && s.method === "POST")
        .map((s) => JSON.parse(s.body).name),
    ).toEqual(["Support", "support-bot", bot_name]);
  });

  test("a room the person isn't in, or a refusal, changes nothing here and keeps the sign-in", async () => {
    const { seen } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    await expect(call(ctx, "add_to_room", { room: "room-x" })).rejects.toThrow(
      "pick another one",
    );
    expect(changes(seen)).toEqual([]);

    fakeDecoChat(({ url, method }) =>
      method === "POST"
        ? Response.json({ error: "at most 10 bots in a room" }, { status: 400 })
        : Response.json(
            url.endsWith("/me") ? { email: EMAIL, books: ROOMS } : { bots: [] },
          ),
    );
    await expect(call(ctx, "add_to_room", { room: "room-a" })).rejects.toThrow(
      "at most 10 bots in a room",
    );
    expect([...store.secrets.keys()]).toEqual(["sign-in"]);
  });
});

describe("reading a room", () => {
  const AT = Date.parse("2026-12-01T10:00:00.000Z");
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    thread: "main",
    ts: AT + id,
    text: `line ${id}`,
    reply_to: null,
    edited: null,
    from: { kind: "person", id: "u123", name: "Ana" },
    files: [],
    ...over,
  });
  const read = (
    ctx: StudioContext,
    opts: { limit?: number; before?: string; threadId?: string } = {},
  ) =>
    chatProvider.readMessages?.({
      ctx,
      target: TARGET,
      conversationId: ROOM,
      limit: 20,
      ...opts,
    });

  test("gives its lines, the threads' too, newest first, with a cursor to older ones", async () => {
    const files = [{ name: "a.png", type: "image/png", size: 3 }];
    const seen = fakeRoom({
      lines: [
        line(8, { from: { kind: "bot", id: BOT_ID, name: "helper" } }),
        line(7, {
          thread: "a1b2c3d4",
          reply_to: 5,
          edited: AT + 9,
          from: { kind: "agent", id: "a_example", name: "claude-3" },
          files,
        }),
        line(6),
      ],
      more: true,
    });
    const got = await read(fakeContext().ctx, { limit: 500, before: "9" });
    if (!got || !("messages" in got)) throw new Error("no live page");
    const common = { connection_id: TARGET.connectionId, deleted_at: null };
    expect(got.messages).toMatchObject([
      { ...common, id: "8", author_id: BOT_ID, kind: "bot" },
      {
        ...common,
        id: "7",
        conversation_id: ROOM,
        thread_id: "thread:a1b2c3d4",
        author_id: "a_example",
        author_name: "claude-3",
        kind: "agent",
        ts: "2026-12-01T10:00:00.007Z",
        text: "line 7",
        reply_to: "5",
        edited_at: "2026-12-01T10:00:00.009Z",
        attachments: files,
      },
      {
        ...common,
        id: "6",
        thread_id: null,
        author_id: "u123",
        author_name: "Ana",
        kind: null,
        reply_to: null,
        edited_at: null,
        attachments: null,
      },
    ]);
    expect(got.nextBefore).toBe("6");
    expect(seen).toMatchObject([
      {
        url: `https://chat.example.com/bot/${BOT_ID}/rooms/${ROOM}/messages?limit=100&before=9`,
        auth: "Bearer bot-token-example",
      },
    ]);
  });

  test("a thread is read by its id, the main conversation too; a cursor that isn't one is refused", async () => {
    const seen = fakeRoom({ lines: [line(1)] });
    const { ctx } = fakeContext();
    const got = await read(ctx, { threadId: "thread:a1b2c3d4" });
    expect(got).toMatchObject({ nextBefore: null });
    await read(ctx, { threadId: "thread:main" });
    expect(seen.map((s) => new URL(s.url).searchParams.get("thread"))).toEqual([
      "a1b2c3d4",
      "main",
    ]);
    await expect(read(ctx, { before: "eyJ0cyI6IjIwMjYifQ" })).rejects.toThrow(
      "isn't a cursor",
    );
    // An id that names no thread has no lines.
    expect(await read(ctx, { threadId: "a1b2c3d4" })).toEqual({
      messages: [],
      nextBefore: null,
    });
    expect(seen).toHaveLength(2);
  });

  test("a room the bot isn't in, or may not read, says so; another refusal, its words", async () => {
    const { ctx, store } = fakeContext();
    for (const [status, notice] of [
      [404, BOT_NOT_IN_ROOM],
      [403, BOT_NOT_ALLOWED],
    ] as const) {
      fakeRoom({ status });
      expect(await read(ctx)).toEqual({ notice });
    }
    fakeRoom({ status: 429 });
    await expect(read(ctx)).rejects.toThrow("deco.chat refused the read");
    expect(store.secrets.has("api")).toBe(true);
  });

  test("with no bot saved, Studio reads what it stored", async () => {
    const seen = fakeRoom({ lines: [line(1)] });
    expect(await read(fakeContext({ bot: false }).ctx)).toBeNull();
    expect(seen).toEqual([]);
  });
});

describe("the reply settings", () => {
  let n = 0;
  /** Each test its own room: whether the bot is in one is kept a while. */
  const nextRoom = () => `room_settings_${++n}`;
  const lineIn = (room: string, thread = "main") => ({
    event_id: "e",
    type: "message",
    room,
    thread,
    message: { id: 7, text: "@bot hi", from: { kind: "person", name: "Ana" } },
  });
  const deliver = (ctx: StudioContext, payload: unknown) =>
    chatProvider.handleWebhook?.(payload, { ctx, target: TARGET });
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
   * identity, then the provider's hook (welcome, notice).
   */
  const judged = async (
    policy: ChannelPolicy,
    room: string,
    opts: { id?: number; first?: boolean } = {},
  ): Promise<PolicyVerdict> => {
    const { ctx } = fakeContext({ held: [room] });
    const context: PolicyContext = { ctx, target: TARGET };
    const message = stored(room, opts.id);
    const identity = chatProvider.policyIdentity?.(context);
    if (!identity) throw new Error("deco.chat names people");
    const verdict = await judgeMessage(policy, message, identity);
    await chatProvider.policyApplied?.({ ...context, policy }, [
      { message, verdict, first: opts.first ?? false },
    ]);
    return verdict;
  };
  /**
   * A room where deco.chat answers `match` about its members, or a line's
   * author; a status refuses it. Posts answer an id.
   */
  const roomWhere = (match: boolean | number) =>
    fakeDecoChat(({ url }) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/post")) return Response.json({ ok: true, id: 8 });
      if (typeof match === "number") {
        return Response.json({ error: "no" }, { status: match });
      }
      return Response.json(
        searchParams.has("author_of")
          ? { author_match: match }
          : { all_match: match },
      );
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
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    const room = nextRoom();
    const installed = await deliver(fakeContext().ctx, {
      event_id: "e",
      type: "installed",
      room,
    });
    expect(kinds(installed)).toEqual(["conversation.upsert"]);
    expect(posts(seen)).toEqual([]);
    seen.length = 0;
    const line = await deliver(fakeContext({ held: [room] }).ctx, lineIn(room));
    expect(kinds(line)).toEqual(["conversation.upsert", "message.upsert"]);
    expect(seen).toEqual([]);
  });

  test("save_settings writes the connection's policy, normalized; null turns one off", async () => {
    const { ctx, store } = fakeContext();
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
    const policy = { welcome_message: "Hi, room!" };
    let room = nextRoom();
    let seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    await deliver(fakeContext({ policy }).ctx, {
      event_id: "e",
      type: "installed",
      room,
    });
    expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
      { text: "Hi, room!", client_id: `welcome-${BOT_ID}-${room}` },
    ]);
    expect(posts(seen)[0]?.auth).toBe("Bearer bot-token-example");

    // A line is stored as it comes; the welcome waits for the policy.
    room = nextRoom();
    seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    const first = await deliver(fakeContext({ policy }).ctx, lineIn(room));
    expect(kinds(first)).toEqual(["conversation.upsert", "message.upsert"]);
    expect(posts(seen)).toHaveLength(0);
    expect(await judged(policy, room, { first: true })).toBe("allowed");
    expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
      { text: "Hi, room!", client_id: `welcome-${BOT_ID}-${room}` },
    ]);

    // A room the bot heard from before had it.
    seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    await judged(policy, room, { first: false });
    expect(posts(seen)).toHaveLength(0);

    // A failed welcome never fails the step.
    room = nextRoom();
    fakeDecoChat(() => Response.json({ error: "gone" }, { status: 404 }));
    expect(await judged(policy, room, { first: true })).toBe("allowed");
    expect(logged().map((l) => l.event)).toContain(
      "channels_chat_welcome_failed",
    );
  });

  const byAuthor: ChannelPolicy = {
    allow: { email_domains: ["example.com"], scope: "author" },
  };

  test("author scope answers a line whose author deco.chat says is at the domains", async () => {
    const room = nextRoom();
    const seen = roomWhere(true);
    expect(await judged(byAuthor, room)).toBe("allowed");
    // Asked as the bot, about that line only: never an email.
    expect(seen).toMatchObject([
      {
        url: `https://chat.example.com/bot/${BOT_ID}/rooms/${room}/members?domains=example.com&author_of=7`,
        auth: "Bearer bot-token-example",
      },
    ]);
  });

  test("author scope refuses a line from anyone else, and says nothing to them", async () => {
    const seen = roomWhere(false);
    expect(
      await judged({ ...byAuthor, welcome_message: "Hi!" }, nextRoom(), {
        first: true,
      }),
    ).toBe("not_allowed");
    // No welcome on a line that isn't answered, and no notice.
    expect(posts(seen)).toHaveLength(0);
  });

  test("author scope fails closed: a room the bot may not read, a line it can't, a failure", async () => {
    for (const status of [403, 404, 502]) {
      const seen = roomWhere(status);
      expect(await judged(byAuthor, nextRoom())).toBe("unchecked");
      expect(posts(seen)).toHaveLength(0);
    }
    // Why is logged, never who wrote it.
    expect(lookupFailures()).toEqual(
      [403, 404, 502].map((status) => ({
        event: "channels_chat_lookup_failed",
        connection_id: TARGET.connectionId,
        lookup: "author",
        detail: `deco.chat refused the members check (HTTP ${status}: no).`,
      })),
    );
  });

  test("a blocked author is refused whatever the allowlist, and told nothing", async () => {
    const seen = roomWhere(true);
    expect(
      await judged({ block: { email_domains: ["example.org"] } }, nextRoom()),
    ).toBe("blocked");
    expect(posts(seen)).toHaveLength(0);
  });

  test("with a block list, a line whose author can't be checked is refused, and nobody is told", async () => {
    let seen = roomWhere(403);
    const block = { email_domains: ["example.net"] };
    expect(await judged({ block }, nextRoom())).toBe("unknown_author");
    expect(posts(seen)).toHaveLength(0);

    // deco.chat says nothing about one email, so a list of them can't be checked.
    seen = roomWhere(false);
    const emails = ["ana@example.net"];
    expect(await judged({ block: { emails } }, nextRoom())).toBe(
      "unknown_author",
    );
    expect(seen).toEqual([]);
  });

  test("a phone allowlist matches nobody in deco.chat", async () => {
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    expect(
      await judged({ allow: { phones: ["15550000000"] } }, nextRoom()),
    ).toBe("not_allowed");
    // Nothing was asked; the room is told why.
    expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
    expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
      ROOM_NOT_ALLOWED_NOTICE,
    );
  });

  describe("room scope", () => {
    const at = (...email_domains: string[]) => ({ allow: { email_domains } });
    const on = at("example.com");
    test("is the default: with domains and no scope the room is checked", async () => {
      const room = nextRoom();
      const seen = roomWhere(true);
      expect(await judged(on, room)).toBe("allowed");
      expect(seen).toMatchObject([
        {
          url: `https://chat.example.com/bot/${BOT_ID}/rooms/${room}/members?domains=example.com`,
          auth: "Bearer bot-token-example",
        },
      ]);
    });

    test("refuses the line when someone in the room is outside, and says why once", async () => {
      const seen = roomWhere(false);
      expect(await judged(on, nextRoom())).toBe("not_allowed");
      expect(posts(seen).map((r) => JSON.parse(r.body))).toEqual([
        {
          text: ROOM_NOT_ALLOWED_NOTICE,
          thread: "main",
          reply_to: 7,
          client_id: expect.stringMatching(/^notice-[0-9a-f]{40}$/),
        },
      ]);
      expect(posts(seen)[0]?.auth).toBe("Bearer bot-token-example");
    });

    test("fails closed when deco.chat doesn't answer, and says so", async () => {
      for (const status of [404, 429, 502]) {
        const seen = roomWhere(status);
        expect(await judged(on, nextRoom())).toBe("unchecked");
        expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
          ROOM_UNCHECKED_NOTICE,
        );
      }
      expect(lookupFailures().map((l) => l.lookup)).toEqual([
        "room",
        "room",
        "room",
      ]);
    });

    test("keeps the room's answer a minute, and says why at most once in it", async () => {
      const room = nextRoom();
      let seen = roomWhere(false);
      // Lines that arrive together share one check.
      await Promise.all([
        judged(on, room, { id: 7 }),
        judged(on, room, { id: 8 }),
      ]);
      expect(await judged(on, room, { id: 9 })).toBe("not_allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);
      expect(posts(seen)).toHaveLength(1);

      // Another list of domains is asked again.
      seen = roomWhere(true);
      const other = at("example.org");
      expect(await judged(other, room, { id: 10 })).toBe("allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);

      // A yes is kept too.
      seen = roomWhere(false);
      expect(await judged(other, room, { id: 11 })).toBe("allowed");
      expect(seen).toEqual([]);
    });
  });
});
