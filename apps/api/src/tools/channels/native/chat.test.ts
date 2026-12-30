import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { StudioContext } from "@/core/studio-context";
// `chat.ts` imports it at its first use, which here is a lookup with a time limit.
import "@/oauth/token-refresh";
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
  authorNameOf,
  BOT_NOT_IN_ROOM,
  chatEvents,
  chatProvider,
  chatSettingsOf,
  messageOf,
  READER_NOT_IN_ROOM,
  ROOM_NOT_ALLOWED_NOTICE,
  ROOM_UNCHECKED_NOTICE,
  threadIdOf,
  threadOfId,
  UNNAMED_AUTHOR,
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
 * A context with only what the provider uses: the connection's bot, its
 * reader (whose token hasn't expired and can't be renewed), the caller's
 * sign-in, its policy, and the rooms Studio holds, by title.
 */
function fakeContext(
  opts: {
    bot?: boolean;
    reader?: boolean;
    signedIn?: boolean;
    name?: string;
    policy?: ChannelPolicy;
    held?: string[];
  } = {},
) {
  const { bot = true, reader = false, signedIn = false, held = [] } = opts;
  const store = {
    policy: opts.policy ?? null,
    externalId: bot ? BOT_ID : "bot-example",
    rooms: new Map<string, string | null>(held.map((id) => [id, null])),
    /** The credentials by purpose, which here is their id too. */
    secrets: new Map<string, string>([
      ...(bot ? [["api", "bot-token-example"] as const] : []),
      ...(reader ? [["reader", "access-1"] as const] : []),
      ...(signedIn ? [["sign-in", "access-2"] as const] : []),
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
 * A fake deco.chat room: its bots (this channel's by default), title,
 * snapshot (`people`), pages of a thread and lines by id, by path; `override`
 * answers first when it returns.
 */
function fakeRoom(
  opts: {
    bots?: string[];
    title?: string;
    people?: Record<string, unknown>;
    page?: unknown;
    lines?: { id: number }[];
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
    if (path.endsWith("/room")) {
      return Response.json({ at: 0, countsAt: 0, epics: [], ...opts.people });
    }
    if (path === "/api/rpc") {
      const { id, params } = JSON.parse(seen.body);
      const items = opts.lines?.filter((m) => params.ids.includes(m.id)) ?? [];
      return Response.json({ jsonrpc: "2.0", id, result: { items } });
    }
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
    // A bot's own id: its agent id is another in each room.
    expect(
      messageOf(TARGET, ROOM, {
        ...line,
        author: `bot-${BOT_ID}@channel.invalid`,
        agent_id: "a_example",
      })?.author_id,
    ).toBe(BOT_ID);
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
  const deliver = (ctx: StudioContext, payload: unknown) =>
    chatProvider.handleWebhook?.(payload, { ctx, target: TARGET });
  const bare = (room: string) => ({
    type: "conversation.upsert" as const,
    conversation: { id: room, kind: "room" },
  });

  test("an install reads it with the reader's token and stores it on the room's row", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ title: " Launch room " });
    const { ctx } = fakeContext({ reader: true });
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
    const first = await deliver(fakeContext({ reader: true }).ctx, message);
    expect(first?.[0]).toMatchObject({
      conversation: { id: room, title: "Launch room" },
    });
    const again = await deliver(
      fakeContext({ reader: true, held: [room] }).ctx,
      message,
    );
    expect(again?.[0]).toMatchObject({ conversation: { id: room } });
    expect(again?.[0]).not.toHaveProperty("conversation.title");
    expect(seen).toHaveLength(2);
  });

  test("no reader, no bot in the room, a reader who isn't in it, or a failure: the id stays and the delivery goes on", async () => {
    let room = nextRoom();
    const withReader = { reader: true };
    expect(await deliver(fakeContext().ctx, installed(room))).toEqual([
      bare(room),
    ]);

    room = nextRoom();
    fakeRoom({ title: "Someone else's room", bots: ["fedcba9876543210"] });
    expect(await deliver(fakeContext(withReader).ctx, installed(room))).toEqual(
      [bare(room)],
    );

    room = nextRoom();
    fakeRoom({
      override: ({ url }) =>
        url.endsWith("/link")
          ? Response.json({ kind: "private" })
          : Response.json({ error: "forbidden" }, { status: 403 }),
    });
    const outside = fakeContext(withReader);
    expect(await deliver(outside.ctx, installed(room))).toEqual([bare(room)]);
    // Not an auth failure: the reader stays.
    expect(outside.store.secrets.get("reader")).toBe("access-1");

    room = nextRoom();
    fakeDecoChat(() => new Response("down", { status: 502 }));
    expect(await deliver(fakeContext(withReader).ctx, installed(room))).toEqual(
      [bare(room)],
    );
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
      ["sign_in", "channels:manage"],
      ["list_rooms", "channels:manage"],
      ["add_to_room", "channels:manage"],
      ["disconnect_reader", "channels:manage"],
      ["save_settings", "channels:manage"],
      ["send_message", "channels:send"],
      ["open_thread", "channels:send"],
      ["ack", "channels:send"],
    ]);
  });

  test("binds the room, and a share key answers in it with the owner's arguments", () => {
    const answers = [
      [
        "send_message",
        { text: "hi", thread: "main", reply_to: "6", client_id: "abcdefgh" },
        null,
      ],
      // Its line is the bot's own, which Studio doesn't store to check.
      [
        "open_thread",
        {
          from_message_id: "7",
          title: "A task",
          why: "To follow it up",
          text: "On it",
          client_id: "abcdefgh",
        },
        null,
      ],
      // The ack names a line Studio stored: the one sent to the bot.
      ["ack", { message_id: "42", status: "doing" }, "42"],
    ] as const;
    for (const share of [false, true]) {
      for (const [tool, rest, messageId] of answers) {
        const args = { conversation_id: ROOM, ...rest };
        expect(
          bindAction("chat", tool, args, "bot-x", { share }),
        ).toMatchObject({ arguments: args, conversationId: ROOM, messageId });
      }
    }
    expect(() =>
      bindAction(
        "chat",
        "send_message",
        { conversation_id: "a room/with slash", text: "hi" },
        "bot-x",
      ),
    ).toThrow("doesn't reach");
    expect(() =>
      bindAction("chat", "setup_status", {}, "bot-x", { share: true }),
    ).toThrow("not run 'setup_status'");
  });

  test("before the bot is in a room, setup says so and nothing is sent", async () => {
    const { ctx } = fakeContext({ bot: false });
    expect(await call(ctx, "setup_status", {})).toEqual({
      bot_saved: false,
      bot_id: null,
      rooms: [],
      connected_by: null,
      signed_in: false,
      reader_connected: false,
      reader_connected_by: null,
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

  test("send_message with roles wakes their agents, and says whom it woke", async () => {
    let answer: Record<string, unknown> = {
      ok: true,
      id: 43,
      woke: true,
      mentioned: ["analyst"],
      unknown_mentions: ["ghost"],
    };
    const seen = fakeDecoChat(() => Response.json(answer));
    const { ctx } = fakeContext();
    const send = (extra: Record<string, unknown>) =>
      call(ctx, "send_message", {
        conversation_id: ROOM,
        text: "the report",
        ...extra,
      });
    const mention = ["analyst", "ghost"];
    expect(await send({ mention })).toEqual({
      ok: true,
      id: "43",
      woke: true,
      mentioned: ["analyst"],
      unknown_mentions: ["ghost"],
    });
    expect(JSON.parse(String(seen[0]?.body))).toEqual({
      text: "the report",
      mention,
    });
    // An answer of another shape still counts as posted.
    answer = { ok: true, id: 44, woke: "yes" };
    expect(await send({ mention })).toEqual({ ok: true, id: "44" });
    for (const bad of [
      [],
      ["Analyst"],
      ["@analyst"],
      ["a", "b", "c", "d", "e", "f"],
    ]) {
      await expect(send({ mention: bad })).rejects.toThrow();
    }
    await expect(
      send({ mention, image: "aGk=", image_type: "image/png" }),
    ).rejects.toThrow("not with an image");
    expect(seen).toHaveLength(2);
  });

  test("a share key can't wake a room's agents", () => {
    const args = { conversation_id: ROOM, text: "hi", mention: ["analyst"] };
    expect(bindAction("chat", "send_message", args, "bot-x")).toMatchObject({
      arguments: args,
    });
    expect(() =>
      bindAction("chat", "send_message", args, "bot-x", { share: true }),
    ).toThrow("can't set 'mention'");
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
   * A fake deco.chat with the person's rooms, by title, and their bots. The
   * first `taken` names asked for are someone else's; the person who signs in
   * (`access-2`) isn't in the `others` rooms, which the reader is in.
   */
  function fakeRooms(
    all: Record<string, unknown>[],
    { taken = 0, others = [] }: { taken?: number; others?: string[] } = {},
  ) {
    interface FakeBot {
      id: string;
      url: string;
      token: string;
      created_by: string;
      rooms: Set<string>;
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
      if (path.startsWith("/bot/")) return Response.json({ ok: true, id: 1 });
      if (!["Bearer access-1", "Bearer access-2"].includes(auth ?? "")) {
        return no(401, "unauthenticated");
      }
      const books = all.filter(
        (r) => auth !== "Bearer access-2" || !others.includes(String(r.id)),
      );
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
    expect(store.secrets.get("sign-in")).toBe("access-2");

    // An hour later nobody does: it is ended at deco.chat too.
    store.signInEnds = new Date(Date.now() - 1);
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      signed_in: false,
    });
    expect(store.secrets.size).toBe(0);
  });

  test("two rooms in a row: one bot, named after the channel, and one login kept", async () => {
    const { seen, bots } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    expect(await call(ctx, "add_to_room", { room: "room-a" })).toEqual({
      ok: true,
      room: ROOMS[0],
      bot_name: "example-bot",
    });
    expect(bots).toMatchObject([{ url: WEBHOOK, rooms: new Set(["room-a"]) }]);
    expect(store.externalId).toBe(bots[0]?.id ?? "");
    expect(Object.fromEntries(store.secrets)).toEqual({
      api: "token-1",
      webhook: "secret-example",
      reader: "access-2",
    });
    expect(await call(ctx, "setup_status", {})).toMatchObject({
      bot_saved: true,
      rooms: [ROOMS[0]],
      connected_by: USER,
      signed_in: false,
      reader_connected_by: USER,
    });

    store.secrets.set("sign-in", "access-1");
    seen.length = 0;
    await call(ctx, "add_to_room", { room: "room-b" });
    expect(bots).toHaveLength(1);
    expect(store.secrets.get("api")).toBe("token-1");
    // The second sign-in ends, at deco.chat too; the first still reads.
    expect(store.secrets.get("reader")).toBe("access-2");
    expect(store.secrets.has("sign-in")).toBe(false);
    expect(changes(seen)).toEqual(["/api/books/room-b/bots", "/oauth/token"]);
    expect(seen.at(-1)?.body).toContain("refresh-of-access-1");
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
      store.secrets.set("sign-in", "access-1");
      store.signedInBy = "user_other";
      return saveAccount(...args);
    };
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(Object.fromEntries(store.secrets)).toEqual({
      api: "token-1",
      webhook: "secret-example",
      reader: "access-2",
      "sign-in": "access-1",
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
    store.secrets.set("sign-in", "access-1");
    await call(ctx, "add_to_room", { room: "room-b" });

    if (rooms[0]) rooms[0].title = "Renamed room";
    bots[0]?.rooms.delete("room-b");
    // One the person who signed in isn't in keeps the name Studio has.
    store.rooms.set("room-c", "Their room");
    const status = async () =>
      ((await call(ctx, "setup_status", {})) as { rooms: unknown }).rooms;
    expect(await status()).toEqual([
      { id: "room-a", title: "Renamed room" },
      { id: "room-c", title: "Their room" },
    ]);
    expect(store.rooms.get("room-a")).toBe("Renamed room");

    // With no login to ask with, what Studio has.
    store.secrets.delete("reader");
    expect(await status()).toEqual([
      { id: "room-a", title: "Renamed room" },
      { id: "room-b", title: "Second room" },
      { id: "room-c", title: "Their room" },
    ]);
  });

  test("a bot that left its last room is made again", async () => {
    const { bots } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ signedIn: true });
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(bots).toHaveLength(1);
    expect(store.externalId).toBe(bots[0]?.id ?? "");
    expect(store.secrets.get("api")).toBe("token-1");
  });

  test("in a room that already has it, the bot is renewed, tested and turned on", async () => {
    const { seen, bots } = fakeRooms(ROOMS);
    bots.push({
      id: BOT_ID,
      url: WEBHOOK,
      token: "bot-token-example",
      created_by: EMAIL,
      rooms: new Set(["room-a"]),
      status: "paused",
    });
    // Saved, or with this channel's URL when its install's answer got lost.
    for (const bot of [true, false]) {
      seen.length = 0;
      const { ctx, store } = fakeContext({ bot, signedIn: true });
      await call(ctx, "add_to_room", { room: "room-a" });
      expect(changes(seen).slice(0, 3)).toEqual([
        `/api/books/room-a/bots/${BOT_ID}/rotate-secret`,
        `/api/books/room-a/bots/${BOT_ID}/rotate-token`,
        `/api/books/room-a/bots/${BOT_ID}/test`,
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
    });
    const { ctx, store } = fakeContext({ bot: false, signedIn: true });
    await call(ctx, "add_to_room", { room: "room-a" });
    expect(bots).toHaveLength(2);
    expect(bots[0]?.token).toBe("theirs");
    expect(store.externalId).toBe(bots[1]?.id ?? "");
  });

  test("a token changed in deco.chat is renewed where the bot is, before another room", async () => {
    // Also when only the login the channel keeps is in the bot's room.
    for (const others of [[], ["room-a"]]) {
      const { bots } = fakeRooms(ROOMS, { others });
      bots.push({
        id: BOT_ID,
        url: WEBHOOK,
        token: "changed-by-hand",
        created_by: EMAIL,
        rooms: new Set(["room-a"]),
      });
      const { ctx, store } = fakeContext({
        reader: others.length > 0,
        signedIn: true,
      });
      await expect(
        call(ctx, "add_to_room", { room: "room-b" }),
      ).rejects.toThrow("Someone in First room");
      expect(bots).toHaveLength(1);
      expect(store.externalId).toBe(BOT_ID);
      expect(store.secrets.get("sign-in")).toBe("access-2");
    }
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

  test("disconnect_reader ends the login at deco.chat and here", async () => {
    const { seen } = fakeRooms(ROOMS);
    const { ctx, store } = fakeContext({ reader: true });
    await call(ctx, "disconnect_reader", { confirm: true });
    expect(store.secrets.has("reader")).toBe(false);
    expect(seen).toMatchObject([
      {
        url: "https://chat.example.com/oauth/token",
        body: "token=refresh-of-access-1&token_type_hint=refresh_token&client_id=client-example",
      },
    ]);
  });
});

describe("the reader", () => {
  const AT = Date.parse("2026-12-01T10:00:00.000Z");
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    thread: "main",
    author: "person@example.com",
    ts: AT + id,
    text: `line ${id}`,
    ...over,
  });
  const page = (ids: number[], more: boolean) => ({
    thread: "main",
    acks: [],
    more,
    messages: ids.map((id) => line(id)),
  });

  let n = 0;
  /** Each test its own room: what deco.chat said about one is kept a while. */
  const nextRoom = () => `room_read_${++n}`;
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

  /** `read`, where the room must be read live. */
  const live = async (...args: Parameters<typeof read>) => {
    const got = await read(...args);
    if (!got || !("messages" in got)) throw new Error("no live page");
    return got;
  };
  const idsOf = (got: { messages: { id: string }[] }) =>
    got.messages.map((m) => m.id);

  test("reads the whole room, each thread's lines too, newest first, with a cursor to older ones", async () => {
    const room = nextRoom();
    const seen = fakeRoom({
      lines: [
        line(5),
        line(6, { thread: "a1b2c3d4" }),
        line(7, { thread: "e5f6a7b8" }),
        line(8),
      ],
      people: {
        at: AT + 9,
        countsAt: 8,
        epics: [{ id: "a1b2c3d4" }, { id: "e5f6a7b8" }],
        names: { "person@example.com": "Ana" },
      },
    });
    const { ctx } = fakeContext({ reader: true });
    const got = await live(ctx, room, { limit: 3 });
    expect(
      got.messages.map((m) => [m.id, m.thread_id, m.author_name, m.ts]),
    ).toEqual([
      ["8", null, "Ana", "2026-12-01T10:00:00.008Z"],
      ["7", "thread:e5f6a7b8", "Ana", "2026-12-01T10:00:00.007Z"],
      ["6", "thread:a1b2c3d4", "Ana", "2026-12-01T10:00:00.006Z"],
    ]);
    expect(got.nextBefore).toBe("6");
    const older = await live(ctx, room, { before: "6" });
    expect(idsOf(older)).toEqual(["5"]);
    expect(older.nextBefore).toBeNull();
    expect(seen.every((s) => s.auth === "Bearer access-1")).toBe(true);
  });

  test("finds the newest line in a few reads, in a room with hundreds of finished threads", async () => {
    const room = nextRoom();
    const threads = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}` }));
    const seen = fakeRoom({
      // The snapshot leaves out a finished thread's lines.
      lines: Array.from({ length: 5_000 }, (_, i) =>
        line(i + 1, { thread: threads[i % 400]?.id }),
      ),
      people: { at: AT + 9_000, countsAt: 10, epics: threads },
    });
    const { ctx } = fakeContext({ reader: true });
    const got = await live(ctx, room, { limit: 500 });
    expect(got.messages).toHaveLength(100);
    expect(got.messages[0]?.id).toBe("5000");
    expect(got.nextBefore).toBe("4901");
    expect(seen.length).toBeLessThan(10);
    // An older page is one read.
    const asked = seen.length;
    const older = await live(ctx, room, { before: "4901" });
    expect(older.messages[0]?.id).toBe("4900");
    expect(seen).toHaveLength(asked + 1);
    // A cursor past the newest line starts at it.
    expect((await live(ctx, room, { before: "9000" })).messages[0]?.id).toBe(
      "5000",
    );
  });

  test("a deleted thread's lines stay out, and a thread opened meanwhile is in", async () => {
    const room = nextRoom();
    const lines = [line(1), line(2, { thread: "deleted1" })];
    const people = { at: AT + 10, countsAt: 1, epics: [{ id: "a1b2c3d4" }] };
    const seen = fakeRoom({ lines, people });
    const { ctx } = fakeContext({ reader: true });
    const snapshots = () =>
      pathsOf(seen).filter((p) => p.endsWith("/room")).length;
    expect(idsOf(await live(ctx, room))).toEqual(["1"]);
    expect(idsOf(await live(ctx, room))).toEqual(["1"]);
    expect(snapshots()).toBe(1);

    lines.push(line(20, { thread: "e5f6a7b8" }));
    people.at = AT + 21;
    people.epics.push({ id: "e5f6a7b8" });
    expect(idsOf(await live(ctx, room))).toEqual(["20", "1"]);
    expect(snapshots()).toBe(2);
  });

  test("what the reader's own agent asks them, and their answer, are left out", async () => {
    const room = nextRoom();
    fakeRoom({
      lines: [
        line(1, { kind: "agent", text: "⏸ Seu Claude pede permissão: x" }),
        line(2, { reply_to: 1, text: "Aprovar" }),
        line(3, { kind: "agent", text: "❓ Seu Claude pergunta: which one?" }),
        line(4, { text: "⏸ Seu Claude is what it says" }),
        line(5, { reply_to: 4 }),
      ],
      people: { at: AT + 9, countsAt: 5 },
    });
    const { ctx } = fakeContext({ reader: true });
    expect(idsOf(await live(ctx, room))).toEqual(["5", "4"]);
  });

  test("a room deco.chat no longer shows the reader gives the notice; another refusal, its words", async () => {
    const room = nextRoom();
    let error = { code: -32001, message: "not a member of this room" };
    fakeRoom({
      override: (seen) =>
        seen.url.endsWith("/api/rpc")
          ? Response.json({ jsonrpc: "2.0", id: 1, error })
          : undefined,
    });
    const { ctx, store } = fakeContext({ reader: true });
    expect(await read(ctx, room)).toEqual({ notice: READER_NOT_IN_ROOM });
    expect(store.secrets.get("reader")).toBe("access-1");
    error = { code: -32603, message: "internal error" };
    await expect(read(ctx, room)).rejects.toThrow(
      "deco.chat refused the read (internal error).",
    );
  });

  test("reads the main conversation alone, a page at a time", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ page: page([5, 6, 7], true) });
    const { ctx } = fakeContext({ reader: true });
    const got = await live(ctx, room, {
      limit: 500,
      before: "8",
      threadId: "thread:main",
    });
    expect(idsOf(got)).toEqual(["7", "6", "5"]);
    expect(got.nextBefore).toBe("5");
    const messages = seen.find((s) => s.url.includes("/messages"));
    expect(messages?.url).toBe(
      `https://chat.example.com/api/books/${room}/messages?thread=main&limit=100&before=8`,
    );
    expect(messages?.auth).toBe("Bearer access-1");
  });

  test("a thread is read by its id, the main conversation too; a cursor that isn't one is refused", async () => {
    const room = nextRoom();
    const seen = fakeRoom({ page: page([1], false) });
    const { ctx } = fakeContext({ reader: true });
    const got = await read(ctx, room, { threadId: "thread:a1b2c3d4" });
    expect(got).toMatchObject({ nextBefore: null });
    await read(ctx, room, { threadId: "thread:main" });
    expect(
      seen
        .filter((s) => s.url.includes("/messages"))
        .map((s) => new URL(s.url).searchParams.get("thread")),
    ).toEqual(["a1b2c3d4", "main"]);
    await expect(
      read(ctx, room, { before: "eyJ0cyI6IjIwMjYifQ" }),
    ).rejects.toThrow("isn't a cursor");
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
    const { ctx } = fakeContext({ reader: true });
    const thread = { threadId: "thread:a1b2c3d4" };
    const first = await live(ctx, room, thread);
    expect(first.messages.map((m) => [m.author_name, m.author_id])).toEqual([
      ["Ana", "u123"],
      ["Ana", "u123"],
    ]);
    await read(ctx, room, thread);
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
    const { ctx } = fakeContext({ reader: true });
    expect(await read(ctx, room)).toEqual({ notice: BOT_NOT_IN_ROOM });
    expect(pathsOf(seen)).toEqual([`/api/books/${room}/bots`]);
    // No bot saved: nothing to check against, so nothing is read.
    const none = fakeContext({ bot: false, reader: true });
    expect(await read(none.ctx, nextRoom())).toBeNull();
    expect(seen).toHaveLength(1);
  });

  test("a reader who isn't in the room stays, and the list says why", async () => {
    fakeDecoChat(() => Response.json({ error: "forbidden" }, { status: 403 }));
    const { ctx, store } = fakeContext({ reader: true });
    expect(await read(ctx, nextRoom())).toEqual({
      notice: READER_NOT_IN_ROOM,
    });
    expect(store.secrets.get("reader")).toBe("access-1");
  });

  test("without a reader, or with one deco.chat refuses, Studio reads what it stored", async () => {
    expect(await read(fakeContext().ctx, nextRoom())).toBeNull();

    fakeDecoChat(() =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );
    const refused = fakeContext({ reader: true });
    expect(await read(refused.ctx, nextRoom())).toBeNull();
    // The reader is forgotten; the bot stays.
    expect([...refused.store.secrets.keys()]).toEqual(["api"]);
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
    opts: { reader?: boolean; id?: number; first?: boolean } = {},
  ): Promise<PolicyVerdict> => {
    const { ctx } = fakeContext({ reader: opts.reader, held: [room] });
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
    const seen = fakeDecoChat(() => Response.json({ ok: true, id: 8 }));
    const room = nextRoom();
    const installed = await deliver(fakeContext().ctx, {
      event_id: "e",
      type: "installed",
      room,
    });
    expect(kinds(installed)).toEqual(["conversation.upsert"]);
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

  test("author scope takes a line from an allowed author, read with the reader's token", async () => {
    const room = nextRoom();
    const seen = roomWith("ana@example.com");
    expect(await judged(byAuthor, room, { reader: true })).toBe("allowed");
    const read = seen.find((r) => r.url.includes("/messages?"));
    expect(read?.auth).toBe("Bearer access-1");
    const query = new URL(read?.url ?? "http://x").searchParams;
    expect(query.get("thread")).toBe("main");
    expect(query.get("before")).toBe("8");
    // The room isn't asked about.
    expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
  });

  test("author scope refuses a line from anyone else, and says nothing to them", async () => {
    const seen = roomWith("someone@example.org");
    expect(
      await judged({ ...byAuthor, welcome_message: "Hi!" }, nextRoom(), {
        reader: true,
        first: true,
      }),
    ).toBe("not_allowed");
    // No welcome on a line that isn't answered, and no notice.
    expect(posts(seen)).toHaveLength(0);
  });

  test("author scope fails closed: no reader, a reader outside the room, a failure, a line not found", async () => {
    const verdicts: PolicyVerdict[] = [];
    const check = async (reader: boolean) => {
      verdicts.push(await judged(byAuthor, nextRoom(), { reader }));
    };

    fakeDecoChat(() => Response.json({ ok: true }));
    await check(false);

    roomWith("ana@example.com", (seen) =>
      seen.url.includes("/messages?")
        ? Response.json({ error: "forbidden" }, { status: 403 })
        : undefined,
    );
    await check(true);

    roomWith("ana@example.com", (seen) =>
      seen.url.includes("/messages?")
        ? new Response("down", { status: 502 })
        : undefined,
    );
    await check(true);

    fakeRoom({ page: { messages: [], more: false } });
    await check(true);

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
    const seen = roomWith("someone@example.org");
    expect(
      await judged({ block: { email_domains: ["example.org"] } }, nextRoom(), {
        reader: true,
      }),
    ).toBe("blocked");
    expect(posts(seen)).toHaveLength(0);
  });

  test("with a block list, a line whose author can't be read is refused, and nobody is told", async () => {
    const seen = roomWith("someone@example.org");
    // No reader: nobody can say who wrote it.
    expect(
      await judged({ block: { email_domains: ["example.net"] } }, nextRoom()),
    ).toBe("unknown_author");
    expect(posts(seen)).toHaveLength(0);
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

    test("is the default: with domains and no scope the room is checked", async () => {
      const room = nextRoom();
      const seen = roomOf({ members: true });
      expect(await judged(on, room)).toBe("allowed");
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
      const seen = roomOf({ members: false });
      expect(await judged(on, nextRoom(), { reader: true })).toBe(
        "not_allowed",
      );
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
      const check = (policy = on) =>
        judged(policy, nextRoom(), { reader: true });
      let seen = roomOf({
        emails: ["Ana@Example.com", `bot-${BOT_ID}@channel.invalid`],
      });
      expect(await check()).toBe("allowed");
      expect(seen.find((r) => r.url.endsWith("/room"))?.auth).toBe(
        "Bearer access-1",
      );

      seen = roomOf({ emails: ["ana@example.com", "bia@example.org"] });
      expect(await check()).toBe("not_allowed");
      expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
        ROOM_NOT_ALLOWED_NOTICE,
      );

      // A room with no person in it isn't all at the domains.
      roomOf({ emails: [`bot-${BOT_ID}@channel.invalid`] });
      expect(await check()).toBe("not_allowed");

      // More domains than deco.chat's route takes: the reader is asked alone.
      seen = roomOf({ members: true, emails: ["ana@example.com"] });
      const many = Array.from({ length: 11 }, (_, i) => `example${i}.com`);
      expect(await check(at("example.com", ...many))).toBe("allowed");
      expect(pathsOf(seen).some((p) => p.endsWith("/members"))).toBe(false);
      expect(pathsOf(seen).some((p) => p.endsWith("/room"))).toBe(true);
    });

    test("fails closed: no reader, a reader outside the room, an error, a timeout", async () => {
      const verdicts: PolicyVerdict[] = [];
      const check = async (
        reader: boolean,
        opts: Parameters<typeof roomOf>[0],
      ) => {
        const seen = roomOf(opts);
        verdicts.push(await judged(on, nextRoom(), { reader }));
        expect(JSON.parse(posts(seen)[0]?.body ?? "{}").text).toBe(
          ROOM_UNCHECKED_NOTICE,
        );
      };
      await check(false, { members: 404 });
      await check(true, { members: 429, snapshot: 403 });
      await check(true, { members: 502, snapshot: 502 });
      // A member list with anything but emails in it can't be read.
      await check(true, {
        emails: ["ana@example.com", { email: "bia@example.org" }],
      });
      await check(true, { members: "hang" });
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
      await Promise.all([
        judged(on, room, { id: 7 }),
        judged(on, room, { id: 8 }),
      ]);
      expect(await judged(on, room, { id: 9 })).toBe("not_allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);
      expect(posts(seen)).toHaveLength(1);

      // Another list of domains is asked again.
      seen = roomOf({ members: true });
      const other = at("example.org");
      expect(await judged(other, room, { id: 10 })).toBe("allowed");
      expect(seen.filter((r) => r.url.includes("/members?"))).toHaveLength(1);

      // A yes is kept too.
      seen = roomOf({ members: false });
      expect(await judged(other, room, { id: 11 })).toBe("allowed");
      expect(seen).toEqual([]);
    });
  });
});
