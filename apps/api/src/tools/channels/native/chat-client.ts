/**
 * deco.chat's HTTP API, as the `chat` channel uses it (`chat.ts`):
 *
 * - Its signed events: `v1=` + hex HMAC-SHA256 of `v1:<X-Deco-Timestamp>:<raw
 *   body>` under the bot's signing secret. The webhook route keeps the
 *   timestamp to a 5-minute window. Each event's `event_id` (in the signed
 *   body, and as `X-Deco-Delivery-Id`) is the same on each retry; a retry
 *   is signed again with a new timestamp.
 * - The bot's own calls, with its bearer token: post a line in a room where
 *   it has a seat, ack one (`doing` / `done` / `idle`), open a thread from
 *   one of its own lines in main, and ask whether
 *   every person in the room is at some email domains (a yes or a no). The
 *   token does nothing else: it reads no history and no member.
 * - A person's calls, with the OAuth token of their sign-in (scope
 *   `person`): the rooms they are in, and the bot's install in one of them
 *   and its new credentials.
 * - The reader's calls: the person whose sign-in the channel keeps. The same
 *   kind of token reads a room's messages, by thread or by
 *   id, as that person sees them, its members' names, its threads and its
 *   title. None of them marks anything as read for that person.
 *   deco.chat answers 401 to a token it no longer takes and 403 (or, for a
 *   link, `private`) when the person isn't a member of the room. deco.chat
 *   is the OAuth server: dynamic registration of a public client, PKCE,
 *   refresh tokens.
 *
 * Bodies carry message content and tokens: never log them. A refusal keeps
 * deco.chat's short error and the HTTP status only.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { InvalidInputError } from "@/core/invalid-input-error";
import { ChannelRefusal } from "../refusal";
import { hmacSha256Matches } from "./webhook";

const DECO_CHAT_ORIGIN = "https://chat.decocms.com";

/** deco.chat takes a line of up to 16 KB; the worker cut at this. */
export const MAX_TEXT = 15_000;
/** A sign-in's scope: acts as the person on `/api/*`, never on `/mcp`. */
const SIGN_IN_SCOPE = "person offline_access";

const TIMEOUT_MS = 10_000;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

let origin = DECO_CHAT_ORIGIN;
let send: Fetch = (input, init) => fetch(input, init);

/** Tests talk to a fake deco.chat; null restores the real one. */
export function __setDecoChatForTesting(
  fake: { origin?: string; fetch: Fetch } | null,
): void {
  origin = fake?.origin ?? DECO_CHAT_ORIGIN;
  send = fake?.fetch ?? ((input, init) => fetch(input, init));
}

/**
 * When deco.chat signed the delivery, if it is signed with `secret`; null
 * when it isn't. How old it may be is the webhook route's check
 * (`isFreshDelivery`).
 */
export function decoSignedAt(
  secret: string,
  headers: Headers,
  rawBody: string,
): Date | null {
  const timestamp = headers.get("x-deco-timestamp") ?? "";
  const signature = headers.get("x-deco-signature") ?? "";
  if (!/^\d{1,12}$/.test(timestamp)) return null;
  if (!signature.startsWith("v1=")) return null;
  const signed = hmacSha256Matches(
    secret,
    `v1:${timestamp}:${rawBody}`,
    signature.slice(3),
  );
  return signed ? new Date(Number(timestamp) * 1000) : null;
}

/**
 * The event's id from the signed body (`event_id`), the same on each retry;
 * null when it has none. Never the `X-Deco-Delivery-Id` header, which the
 * signature doesn't cover.
 */
export function signedEventId(rawBody: string): string | null {
  try {
    const id = (JSON.parse(rawBody) as { event_id?: unknown } | null)?.event_id;
    return typeof id === "string" && id.trim() ? id : null;
  } catch {
    return null;
  }
}

async function call(
  path: string,
  init: RequestInit & { token?: string; timeoutMs?: number },
): Promise<Response> {
  const { token, timeoutMs = TIMEOUT_MS, ...rest } = init;
  return send(`${origin}${path}`, {
    ...rest,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // A JSON string; a form (an image) carries its own multipart type.
      ...(typeof rest.body === "string"
        ? { "content-type": "application/json" }
        : {}),
      ...(rest.headers as Record<string, string> | undefined),
    },
  });
}

/** deco.chat's own words for a refusal: its short `error`, never the body. */
async function refusal(r: Response, what: string): Promise<ChannelRefusal> {
  const body = (await r.json().catch(() => null)) as { error?: unknown } | null;
  const error =
    typeof body?.error === "string" ? `: ${body.error.slice(0, 200)}` : "";
  const wait =
    r.status === 429
      ? ` Try again in ${Number(r.headers.get("retry-after")) || 60} s.`
      : "";
  return new ChannelRefusal(
    `deco.chat refused ${what} (HTTP ${r.status}${error}).${wait}`,
  );
}

const botPath = (
  botId: string,
  room: string,
  action: "post" | "image" | "ack" | "members" | "thread",
) =>
  `/bot/${encodeURIComponent(botId)}/rooms/${encodeURIComponent(room)}/${action}`;

export interface BotPost {
  text: string;
  /** `main` or a thread's id; none: where the line it answers is. */
  thread?: string;
  reply_to?: number;
  /** 8–64 of `[A-Za-z0-9_-]`: a retry with the same one posts once. */
  client_id?: string;
  /** Roles whose agents the line wakes, when the room lets the bot. */
  mention?: string[];
}

const Woken = z.object({
  woke: z.boolean().optional(),
  mentioned: z.array(z.string()).optional(),
  unknown_mentions: z.array(z.string()).optional(),
});

/** Posts a line as the bot; the line's id, and with `mention` whom it woke. */
export async function botPost(
  bot: { id: string; token: string },
  room: string,
  post: BotPost,
): Promise<{ id: string; repeat: boolean } & z.infer<typeof Woken>> {
  const r = await call(botPath(bot.id, room, "post"), {
    method: "POST",
    token: bot.token,
    body: JSON.stringify({ ...post, text: post.text.slice(0, MAX_TEXT) }),
  });
  if (!r.ok) throw await refusal(r, "the message");
  const body = (await r.json().catch(() => null)) as {
    id?: unknown;
    repeat?: unknown;
  } | null;
  return {
    id: body?.id === undefined || body.id === null ? "" : String(body.id),
    repeat: body?.repeat === true,
    // The line is posted by now: an answer of another shape must not fail it.
    ...(post.mention ? Woken.safeParse(body).data : undefined),
  };
}

/** An image the bot posts: its bytes and the type they were checked as. */
export interface BotImage {
  bytes: Uint8Array<ArrayBuffer>;
  type: "image/png" | "image/jpeg" | "image/webp";
}

const IMAGE_NAMES: Record<BotImage["type"], string> = {
  "image/png": "imagem.png",
  "image/jpeg": "imagem.jpg",
  "image/webp": "imagem.webp",
};

/**
 * Posts an image as the bot, with `post.text` as its caption (it may be
 * empty): one line with the file, as deco.chat's `POST .../image` stores it.
 */
export async function botImagePost(
  bot: { id: string; token: string },
  room: string,
  image: BotImage,
  post: Omit<BotPost, "text"> & { text?: string },
): Promise<{ id: string; repeat: boolean }> {
  const form = new FormData();
  form.set(
    "file",
    new Blob([image.bytes], { type: image.type }),
    IMAGE_NAMES[image.type],
  );
  form.set(
    "meta",
    JSON.stringify({ ...post, text: (post.text ?? "").slice(0, MAX_TEXT) }),
  );
  const r = await call(botPath(bot.id, room, "image"), {
    method: "POST",
    token: bot.token,
    body: form,
    // Up to 5 MB uploaded, then stored before the line is posted: more than a text post's 10s.
    timeoutMs: 30_000,
  });
  if (!r.ok) throw await refusal(r, "the image");
  const body = (await r.json().catch(() => null)) as {
    id?: unknown;
    repeat?: unknown;
  } | null;
  return {
    id: body?.id === undefined || body.id === null ? "" : String(body.id),
    repeat: body?.repeat === true,
  };
}

/** deco.chat's longest thread title. */
export const MAX_THREAD_TITLE = 200;

export interface BotThread {
  /** One of the bot's own lines in the room's main conversation. */
  from_message_id: number;
  title: string;
  why?: string;
  /** The thread's first line, posted by the bot right after it opens. */
  text?: string;
  /** 8–64 of `[A-Za-z0-9_-]`: a retry with the same one opens one thread. */
  client_id?: string;
}

const OpenedThread = z.object({
  thread: z.string().min(1),
  created: z.boolean().optional(),
  id: z.union([z.number(), z.string()]).nullish(),
});

/**
 * Opens a thread from one of the bot's lines in main, or returns the one that
 * line already has. `id` is the first line's message id when `text` was posted.
 */
export async function botThread(
  bot: { id: string; token: string },
  room: string,
  open: BotThread,
): Promise<{ thread: string; created: boolean; id?: string }> {
  const r = await call(botPath(bot.id, room, "thread"), {
    method: "POST",
    token: bot.token,
    body: JSON.stringify({
      ...open,
      ...(open.text ? { text: open.text.slice(0, MAX_TEXT) } : {}),
    }),
  });
  if (!r.ok) throw await refusal(r, "the thread");
  const parsed = OpenedThread.safeParse(await r.json().catch(() => null));
  if (!parsed.success) {
    throw new ChannelRefusal("deco.chat opened the thread but gave no id.");
  }
  return {
    thread: parsed.data.thread,
    created: parsed.data.created === true,
    ...(parsed.data.id != null ? { id: String(parsed.data.id) } : {}),
  };
}

export type AckStatus = "doing" | "done" | "idle";

/** Marks a line as being worked on (`doing`), finished, or neither. */
export async function botAck(
  bot: { id: string; token: string },
  room: string,
  messageId: number,
  status: AckStatus,
): Promise<void> {
  const r = await call(botPath(bot.id, room, "ack"), {
    method: "POST",
    token: bot.token,
    body: JSON.stringify({ message_id: messageId, status }),
  });
  if (!r.ok) throw await refusal(r, "the ack");
}

/** The most domains deco.chat's members route takes in one call. */
export const MAX_MEMBER_DOMAINS = 10;

const MembersAnswer = z.object({ all_match: z.boolean() });
/** Every member must be an email: anything else makes the room unreadable. */
const RoomMembers = z.object({ members: z.array(z.string()) });

/**
 * Whether the room has at least one person and every person has an email at
 * one of `domains` (`GET /bot/:id/rooms/:room/members?domains=`). deco.chat
 * answers the bot a yes or a no, never who is in the room, and skips bots
 * and webhooks (the `.invalid` addresses). Throws when it doesn't answer: a
 * bot without a seat in the room (404), more than 10 domains (400), a rate
 * limit (429), an error, or a deco.chat without the route.
 */
export async function botRoomAllMatch(
  bot: { id: string; token: string },
  room: string,
  domains: readonly string[],
  timeoutMs?: number,
): Promise<boolean> {
  const query = new URLSearchParams({ domains: domains.join(",") });
  const r = await call(`${botPath(bot.id, room, "members")}?${query}`, {
    method: "GET",
    token: bot.token,
    timeoutMs,
  });
  if (!r.ok) throw await refusal(r, "the members check");
  const body = MembersAnswer.safeParse(await r.json().catch(() => null));
  if (!body.success) {
    throw new Error("deco.chat's members check gave no answer.");
  }
  return body.data.all_match;
}

/** A message as `GET /api/books/:room/messages` returns it (what is read of it). */
export interface DecoChatMessage {
  id: number;
  thread: string;
  author: string;
  ts: number;
  text: string;
  kind?: string | null;
  agent_name?: string;
  /** The agent (an `a_` id) that posted it; absent on a person's line. */
  agent_id?: string;
  /** What kind of agent posted it (claude, codex…; `webhook` or `channel` for a bot). */
  agent_kind?: string | null;
  reply_to?: number | null;
  for_who?: string | null;
  edited?: number | null;
  deleted?: number | null;
  files?: { id: string; name: string; type: string; size: number }[];
}

export interface DecoChatPage {
  messages: DecoChatMessage[];
  /** More on the far side of the page (older, for `before` or newest). */
  more: boolean;
}

/** Thrown when deco.chat no longer takes a person's token. */
export class ReaderRefused extends Error {
  constructor() {
    super("deco.chat no longer takes this sign-in.");
    this.name = "ReaderRefused";
  }
}

/**
 * Thrown when deco.chat answers that the reader isn't a member of the room:
 * their token is fine, the room isn't theirs to read.
 */
export class ReaderNotInRoom extends Error {
  constructor() {
    super("deco.chat's reader isn't a member of this room.");
    this.name = "ReaderNotInRoom";
  }
}

/** A reader call's answer: 401 is the token refused, 403 the room. */
async function readerAnswer(r: Response, what: string): Promise<Response> {
  if (r.status === 401) throw new ReaderRefused();
  if (r.status === 403) throw new ReaderNotInRoom();
  if (!r.ok) throw await refusal(r, what);
  return r;
}

/** One page of a room's thread, newest last, as the reader sees it. */
export async function readMessages(
  accessToken: string,
  room: string,
  query: { thread: string; before?: number; limit: number },
): Promise<DecoChatPage> {
  const params = new URLSearchParams({
    thread: query.thread,
    limit: String(query.limit),
    ...(query.before !== undefined ? { before: String(query.before) } : {}),
  });
  const r = await readerAnswer(
    await call(`/api/books/${encodeURIComponent(room)}/messages?${params}`, {
      method: "GET",
      token: accessToken,
    }),
    "the read",
  );
  const body = (await r.json()) as Partial<DecoChatPage>;
  return {
    messages: Array.isArray(body.messages) ? body.messages : [],
    more: body.more === true,
  };
}

const LinesAnswer = z.object({
  result: z
    .object({
      items: z.array(z.looseObject({ id: z.number(), thread: z.string() })),
    })
    .optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
/** deco.chat's JSON-RPC error for a person who isn't a member of the room. */
const NOT_A_MEMBER = -32001;

/**
 * The room's lines with these ids (100 at most), whatever their thread; an id
 * with no line the reader sees is left out.
 */
export async function readLines(
  accessToken: string,
  room: string,
  ids: number[],
): Promise<DecoChatMessage[]> {
  const r = await readerAnswer(
    await call("/api/rpc", {
      method: "POST",
      token: accessToken,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "messages.getMany",
        params: { room, ids },
      }),
    }),
    "the read",
  );
  const { result, error } =
    LinesAnswer.safeParse(await r.json().catch(() => null)).data ?? {};
  if (error?.code === NOT_A_MEMBER) throw new ReaderNotInRoom();
  if (!result) {
    throw new ChannelRefusal(
      `deco.chat refused the read (${error?.message.slice(0, 200) ?? "no lines in its answer"}).`,
    );
  }
  return result.items as unknown as DecoChatMessage[];
}

/**
 * A room's members by email: their names, @handles and public user ids
 * (the id of their `/u/<uid>` link), when they have one.
 */
export interface DecoChatPeople {
  names: Record<string, string>;
  handles: Record<string, string>;
  uids: Record<string, string>;
}

/** What Studio reads of a room's snapshot. */
export interface DecoChatRoom extends DecoChatPeople {
  /** The room's threads, finished ones too; a deleted one isn't there. */
  threads: ReadonlySet<string>;
  /** The newest line it knows of; it leaves out a finished thread's. */
  newest: number;
  /** When it was taken, by the clock of the lines' `ts`. */
  at: number;
}

const RoomSnapshot = z.object({
  at: z.number(),
  countsAt: z.number(),
  epics: z.array(z.object({ id: z.string() })),
  names: z.unknown().optional(),
  handles: z.unknown().optional(),
  uids: z.unknown().optional(),
});
/** The threads a room always has: its main conversation and its old call chat. */
const FIXED_THREADS = ["main", "call"];

const textRecord = (value: unknown): Record<string, string> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      )
    : {};

/**
 * The room's members' names and handles and its threads, from its snapshot
 * (`GET /api/books/:room/room`): deco.chat has no lighter read of them.
 */
export async function readSnapshot(
  accessToken: string,
  room: string,
): Promise<DecoChatRoom> {
  const r = await readerAnswer(
    await call(`/api/books/${encodeURIComponent(room)}/room`, {
      method: "GET",
      token: accessToken,
    }),
    "the room",
  );
  const body = RoomSnapshot.safeParse(await r.json().catch(() => null));
  if (!body.success) {
    throw new Error("deco.chat's room snapshot has no thread list.");
  }
  const { at, countsAt, epics, names, handles, uids } = body.data;
  return {
    names: textRecord(names),
    handles: textRecord(handles),
    uids: textRecord(uids),
    threads: new Set([...FIXED_THREADS, ...epics.map((e) => e.id)]),
    newest: countsAt,
    at,
  };
}

/**
 * The emails of the room's members, from its snapshot
 * (`GET /api/books/:room/room`), as the reader reads it. Throws when the
 * snapshot has no member list, or one with anything but emails in it.
 */
export async function readMemberEmails(
  accessToken: string,
  room: string,
  timeoutMs?: number,
): Promise<string[]> {
  const r = await readerAnswer(
    await call(`/api/books/${encodeURIComponent(room)}/room`, {
      method: "GET",
      token: accessToken,
      timeoutMs,
    }),
    "the room",
  );
  const body = RoomMembers.safeParse(await r.json().catch(() => null));
  if (!body.success) {
    throw new Error("deco.chat's room snapshot has no member list.");
  }
  return body.data.members;
}

const RoomBots = z.object({
  bots: z.array(
    z.object({
      id: z.string(),
      /** Where its events go. */
      url: z.string().nullish(),
      /** The email of who installed it. */
      created_by: z.string().nullish(),
    }),
  ),
});

/** The bots installed in the room (`GET /api/books/:room/bots`). */
export async function readBots(
  accessToken: string,
  room: string,
  timeoutMs?: number,
) {
  const r = await readerAnswer(
    await call(`/api/books/${encodeURIComponent(room)}/bots`, {
      method: "GET",
      token: accessToken,
      timeoutMs,
    }),
    "the room's bots",
  );
  return RoomBots.safeParse(await r.json().catch(() => null)).data?.bots ?? [];
}

/**
 * The room's title (`GET /api/books/:room/link`, a light read). deco.chat
 * answers `private` to a person who isn't a member of the room.
 */
export async function readTitle(
  accessToken: string,
  room: string,
  timeoutMs?: number,
): Promise<string | null> {
  const r = await readerAnswer(
    await call(`/api/books/${encodeURIComponent(room)}/link`, {
      method: "GET",
      token: accessToken,
      timeoutMs,
    }),
    "the room's title",
  );
  const body = (await r.json().catch(() => null)) as {
    kind?: unknown;
    title?: unknown;
  } | null;
  if (body?.kind === "private") throw new ReaderNotInRoom();
  return body?.kind === "room" && typeof body.title === "string"
    ? body.title
    : null;
}

// ---------------------------------------------------------------------------
// Putting the bot in a room, as a person who is in it.
// ---------------------------------------------------------------------------

const Me = z.object({
  email: z.string(),
  books: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      /** Set on a direct message. */
      dm: z.unknown().optional(),
      /** Set on a private room, made for sensitive subjects. */
      private: z.unknown().optional(),
    }),
  ),
});
/** A person's smart Inbox. */
const SMART_INBOX = /^si[0-9a-f]{20}$/;

/**
 * Who the person is, and the rooms they are in that can have the bot.
 * deco.chat refuses a bot in a direct message and in a smart Inbox; a private
 * room is left out because what is said there should stay there.
 */
export async function readMe(
  accessToken: string,
  timeoutMs?: number,
): Promise<{ email: string; rooms: { id: string; title: string }[] }> {
  const r = await readerAnswer(
    await call("/api/me", { method: "GET", token: accessToken, timeoutMs }),
    "the list of rooms",
  );
  const body = Me.safeParse(await r.json().catch(() => null));
  if (!body.success) throw new Error("deco.chat gave no list of rooms.");
  const { email, books } = body.data;
  return {
    email,
    rooms: books
      .filter((b) => !b.dm && !b.private && !SMART_INBOX.test(b.id))
      .map(({ id, title }) => ({ id, title })),
  };
}

/** A call about a room's bots, as the person. A 403 keeps deco.chat's reason. */
async function asPerson(
  accessToken: string,
  room: string,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const r = await call(`/api/books/${encodeURIComponent(room)}/bots${path}`, {
    ...init,
    token: accessToken,
  });
  if (r.status === 401) throw new ReaderRefused();
  return r;
}

const Bot = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  /** What people mention it by. */
  name: z.string(),
  /** Each only in the answer that made it. */
  token: z.string().min(1).optional(),
  signing_secret: z.string().min(1).optional(),
});
export type DecoChatBot = z.infer<typeof Bot>;

/** deco.chat's longest bot name. */
export const MAX_BOT_NAME = 40;

/** A 409 for a name someone else has; null for any other answer. */
async function nameTaken(r: Response) {
  if (r.status !== 409) return null;
  const body = await r
    .clone()
    .json()
    .catch(() => null);
  return (
    z
      .object({
        error: z.literal("handle_taken"),
        handle: z.string(),
        /** A free one like it; none for a reserved word. */
        suggestion: z.string().optional(),
      })
      .safeParse(body).data ?? null
  );
}

/**
 * Installs a bot in the room: a new one, with its token and signing secret,
 * or one more room for a bot whose token is given. Null when deco.chat
 * doesn't take that token: someone changed it, or the bot left its last
 * room. Names are deco.chat's, the same for everyone in it: a new bot whose
 * name is taken gets one like it.
 */
export async function installBot(
  accessToken: string,
  room: string,
  bot: { name: string } & ({ url: string } | { bot_id: string; token: string }),
) {
  const install = (name: string) =>
    asPerson(accessToken, room, "", {
      method: "POST",
      body: JSON.stringify({ ...bot, name }),
    });
  let r = await install(bot.name);
  let taken = await nameTaken(r);
  if ("bot_id" in bot) {
    if (r.status === 404) return null;
    if (taken) {
      throw new InvalidInputError(
        `Someone in this room is already called ${taken.handle}, the bot's name. Rename them in deco.chat, then add the bot again.`,
      );
    }
  } else {
    if (taken) {
      r = await install(taken.suggestion ?? `${taken.handle}-bot`);
      taken = await nameTaken(r);
    }
    if (taken) {
      // deco.chat keeps the first 24 characters of a name.
      r = await install(
        `${taken.handle.slice(0, 19)}-${randomBytes(2).toString("hex")}`,
      );
    }
  }
  if (!r.ok) throw await refusal(r, "the bot");
  return Bot.parse(await r.json());
}

/**
 * Changes the token or the signing secret of a bot in the room; the old one
 * stops at once. When the bot is in more than one room, deco.chat takes this
 * only from the person who created it, or with its token.
 */
export async function rotateBot(
  accessToken: string,
  room: string,
  bot: { id: string; token?: string },
  what: "token" | "secret",
) {
  const r = await asPerson(accessToken, room, `/${bot.id}/rotate-${what}`, {
    method: "POST",
    headers: bot.token ? { "x-bot-token": bot.token } : {},
  });
  if (!r.ok) throw await refusal(r, `the bot's new ${what}`);
  return Bot.parse(await r.json());
}

/**
 * Has deco.chat send the bot one signed event now: whether this channel took
 * it. One that failed too many times in a row was paused; this turns it on.
 */
export async function testBot(
  accessToken: string,
  room: string,
  botId: string,
): Promise<boolean> {
  const r = await asPerson(accessToken, room, `/${botId}/test`, {
    method: "POST",
  });
  if (!r.ok) throw await refusal(r, "the bot's test");
  return z.object({ ok: z.boolean() }).parse(await r.json()).ok;
}

const MyBots = z.object({
  bots: z.array(
    z.object({
      id: z.string(),
      rooms: z.array(z.object({ room: z.string(), title: z.string() })),
    }),
  ),
});

/** The rooms the bot is in, of the ones the person is in (`GET /api/me/bots`). */
export async function readBotRooms(
  accessToken: string,
  botId: string,
  timeoutMs?: number,
): Promise<{ id: string; title: string }[]> {
  const r = await readerAnswer(
    await call("/api/me/bots", {
      method: "GET",
      token: accessToken,
      timeoutMs,
    }),
    "the bot's rooms",
  );
  const { bots } = MyBots.parse(await r.json());
  return (bots.find((b) => b.id === botId)?.rooms ?? []).map((b) => ({
    id: b.room,
    title: b.title,
  }));
}

// ---------------------------------------------------------------------------
// The sign-in: deco.chat's /oauth/register, /authorize, /oauth/token.
// ---------------------------------------------------------------------------

const b64url = (bytes: Buffer) => bytes.toString("base64url");

export const randomToken = (bytes = 32) => b64url(randomBytes(bytes));

const pkceChallenge = (verifier: string) =>
  b64url(createHash("sha256").update(verifier).digest());

/** Registers Studio as a public client of deco.chat for `redirectUri`. */
export async function registerClient(redirectUri: string): Promise<string> {
  const r = await call("/oauth/register", {
    method: "POST",
    body: JSON.stringify({
      client_name: "deco Studio channels",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const body = (await r.json().catch(() => null)) as {
    client_id?: unknown;
  } | null;
  if (!r.ok || typeof body?.client_id !== "string") {
    throw new Error(
      `deco.chat didn't register Studio as an app (HTTP ${r.status}).`,
    );
  }
  return body.client_id;
}

export function authorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
}): string {
  const url = new URL(`${origin}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", SIGN_IN_SCOPE);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", pkceChallenge(params.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Where a login is refreshed (`oauth/token-refresh.ts`). */
export const tokenEndpoint = () => `${origin}/oauth/token`;

/** A sign-in's code for its grant, as `ctx.storage.credentials` saves it. */
export async function exchangeCode(params: {
  clientId: string;
  code: string;
  redirectUri: string;
  verifier: string;
}) {
  const r = await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: params.clientId,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.verifier,
    }).toString(),
  });
  const body = (await r.json().catch(() => null)) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  } | null;
  if (!r.ok || typeof body?.access_token !== "string") {
    throw new Error(`deco.chat refused the sign-in (HTTP ${r.status}).`);
  }
  const expiresIn =
    typeof body.expires_in === "number" && body.expires_in > 0
      ? body.expires_in
      : 3600;
  return {
    type: "oauth" as const,
    secret: body.access_token,
    refreshToken:
      typeof body.refresh_token === "string" ? body.refresh_token : null,
    scope: SIGN_IN_SCOPE,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
    clientId: params.clientId,
    clientSecret: null,
    tokenEndpoint: tokenEndpoint(),
  };
}

/** Ends a sign-in at deco.chat: its refresh token and its access tokens. */
export async function revokeSignIn(grant: {
  refreshToken: string | null;
  clientId: string | null;
}): Promise<void> {
  if (!grant.refreshToken || !grant.clientId) return;
  const r = await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: grant.refreshToken,
      token_type_hint: "refresh_token",
      client_id: grant.clientId,
    }).toString(),
  });
  if (!r.ok) throw await refusal(r, "to end the sign-in");
}
