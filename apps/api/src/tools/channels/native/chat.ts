/**
 * deco.chat as a native channel (`chat`): one connection per deco.chat bot.
 * The bot is installed in deco.chat rooms with the connection's webhook URL
 * (`POST /api/_channels/native/chat/<connection>/webhook`); each room it is
 * in becomes one conversation, a thin row that holds labels, visibility and
 * share keys.
 *
 * Nothing is copied from deco.chat but what its webhook delivers: the lines
 * addressed to the bot (a mention or a reply to one of its lines, from a
 * person or a person's agent, never from a bot), stored as they arrive so
 * the message triggers start on them. The rest of a room is read
 * live (`readMessages`), with the login of the channel's reader, a person
 * who put the bot in a room: it shows what that person sees, never more.
 * With no reader, or a reader who isn't in the room, Studio shows what it
 * stored. The same token reads a room's title when the room is first seen.
 *
 * Nobody copies anything between the two products: a person signs in to
 * deco.chat (`sign_in`, finished by the OAuth callback route), picks one of
 * their rooms (`list_rooms`), and Studio puts the bot there with their login
 * (`add_to_room`), the same bot in every room.
 *
 * The connection's `external_id` is the bot's id. Its credentials
 * (`ctx.storage.credentials`) are the bot's token (`api`) and signing secret
 * (`webhook`), which deco.chat gives in the install, a person's login
 * until they pick the room (`sign-in`), and the reader's (`reader`). The
 * reply settings (`save_settings`: a welcome line and an allowlist of email
 * domains, checked on the whole room or on each line's author) are the
 * connection's policy (`../policy.ts`), which Studio applies to every line
 * after it is stored; this provider tells it who wrote a line and whether a
 * room is all at some domains, and says the welcome and why it doesn't
 * answer. The bot's token only posts, acks, opens a thread from one of its
 * own lines and asks whether a room is all at some domains; the reader's
 * only reads.
 */
import { createHash } from "node:crypto";
import { delay } from "@decocms/shared/std";
import { z } from "zod";
import { InvalidInputError } from "@/core/invalid-input-error";
import { getUserId, type StudioContext } from "@/core/studio-context";
import type {
  ChannelEvent,
  ChannelMessage,
  InsertedMessage,
} from "@/storage/channels";
import type { NewCredential } from "@/storage/credentials";
import { STATE_TTL_MS } from "@/storage/oauth-pkce-states";
import type { StoredDownstreamToken } from "@/storage/types";
import type { ActionInventory, ActionSpec, FileArg } from "../action-binding";
import {
  type ChannelPolicy,
  emailAtDomains,
  isDomain,
  isPersonEmail,
  MAX_POLICY_DOMAINS,
  MAX_WELCOME,
  normalizeDomain,
  POLICY_SCOPES,
  type PolicyIdentity,
  type PolicyIdentitySource,
  type PolicyScope,
  type PolicyVerdict,
  storedPolicy,
  tidyPolicy,
} from "../policy";
import { MESSAGE_EVENTS } from "../trigger-events";
import { ChannelRefusal } from "../refusal";
import type {
  ChannelProvider,
  ChannelTarget,
  LiveMessages,
  LiveRead,
  LiveUnavailable,
  PolicyContext,
  PolicyOutcome,
} from "../provider";
import type { WorkerTool } from "../worker";
import type { NativeWebhookContext, NativeWebhookScope } from "./webhook";
import {
  authorizeUrl,
  botAck,
  type BotPost,
  botImagePost,
  botPost,
  botRoomAllMatch,
  botThread,
  type DecoChatBot,
  type DecoChatMessage,
  type DecoChatPeople,
  type DecoChatRoom,
  decoSignedAt,
  exchangeCode,
  installBot,
  MAX_BOT_NAME,
  MAX_MEMBER_DOMAINS,
  MAX_TEXT,
  MAX_THREAD_TITLE,
  ReaderNotInRoom,
  ReaderRefused,
  randomToken,
  readBotRooms,
  readBots,
  readMe,
  readLines,
  readMemberEmails,
  readMessages,
  readSnapshot,
  readTitle,
  registerClient,
  revokeSignIn,
  rotateBot,
  signedEventId,
  testBot,
} from "./chat-client";

export const CHAT_SOURCE = "chat";

/** A deco.chat room id: a conversation of a `chat` connection. */
const ROOM_ID = /^[\w-]{1,64}$/;
/** A deco.chat thread: `main` (the room's own conversation) or an epic's id. */
const THREAD_ID = /^[\w-]{1,64}$/;
/** A message's `thread_id` for a line of a thread other than `main`. */
const THREAD_PREFIX = "thread:";
/** A deco.chat role: the name of a room's `agents/<role>.md`. */
const ROLE_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;
/** deco.chat takes at most this many roles in a line's `mention`. */
const MAX_MENTIONS = 5;
/** deco.chat answers at most this many lines a page. */
const MAX_PAGE = 100;

const webhookUrl = (baseUrl: string, connectionId: string) =>
  `${baseUrl.replace(/\/+$/, "")}/api/_channels/native/chat/${encodeURIComponent(connectionId)}/webhook`;

const signInRedirectUri = (baseUrl: string) =>
  `${baseUrl.replace(/\/+$/, "")}/api/_channels/native/chat/oauth/callback`;

/** A deco.chat thread as a message's `thread_id`: none for `main`. */
export const threadIdOf = (thread: string | null | undefined) =>
  thread && thread !== "main" ? `${THREAD_PREFIX}${thread}` : null;

/** The deco.chat thread a `thread_id` names, or null for one that isn't one. */
export function threadOfId(threadId: string | undefined): string | null {
  if (threadId === undefined) return "main";
  if (!threadId.startsWith(THREAD_PREFIX)) return null;
  const thread = threadId.slice(THREAD_PREFIX.length);
  return THREAD_ID.test(thread) ? thread : null;
}

/** The connection's bot; null until it is in a room: `external_id` is then a placeholder. */
async function botOf(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
): Promise<{ id: string; token: string } | null> {
  const [connection, token] = await Promise.all([
    ctx.storage.channels.connectionPolicy(target.connectionId),
    ctx.storage.credentials.read({ ...target, purpose: "api" }),
  ]);
  return connection && token
    ? { id: connection.externalId, token: token.secret }
    : null;
}

async function requireBot(ctx: NativeWebhookScope, target: ChannelTarget) {
  const bot = await botOf(ctx, target);
  if (!bot) {
    throw new Error(
      "This deco.chat channel has no bot yet: `sign_in` to deco.chat and put it in a room with `add_to_room`.",
    );
  }
  return bot;
}

// ---------------------------------------------------------------------------
// The reply settings: the connection's policy (`../policy.ts`).
// ---------------------------------------------------------------------------

const chatPolicy = async (ctx: NativeWebhookScope, target: ChannelTarget) =>
  storedPolicy(
    (await ctx.storage.channels.connectionPolicy(target.connectionId))?.policy,
  );

interface ChatSettings {
  /** The line said in a room the bot joins; null: none. */
  welcome: string | null;
  /** Only emails at these domains are answered; null: anyone's. */
  allowedDomains: string[] | null;
  allowlistMode: PolicyScope;
}

/** The policy as `save_settings` and `setup_status` show it. */
export function chatSettingsOf(policy: ChannelPolicy | null): ChatSettings {
  const domains = policy?.allow?.email_domains ?? [];
  return {
    welcome: policy?.welcome_message ?? null,
    allowedDomains: domains.length > 0 ? domains : null,
    allowlistMode: policy?.allow?.scope ?? "room",
  };
}

// ---------------------------------------------------------------------------
// The webhook.
// ---------------------------------------------------------------------------

const MessageEvent = z.object({
  type: z.literal("message"),
  room: z.string().regex(ROOM_ID),
  thread: z.string().regex(THREAD_ID).nullish(),
  message: z.object({
    id: z.union([z.number().int().positive(), z.string().regex(/^\d{1,18}$/)]),
    text: z.string(),
    ts: z.number().nonnegative().optional(),
    reply_to: z
      .union([z.number().int().positive(), z.string().regex(/^\d{1,18}$/)])
      .nullish(),
    from: z.object({
      kind: z.string(),
      name: z.string().nullish(),
    }),
  }),
});

const InstalledEvent = z.object({
  type: z.literal("installed"),
  room: z.string().regex(ROOM_ID),
});

/** Who the bot answers: a person, or a person's agent. Never a bot. */
const ANSWERED = new Set(["person", "agent"]);

const roomRow = (room: string, lastMessageAt?: Date): ChannelEvent => ({
  type: "conversation.upsert",
  conversation: {
    id: room,
    kind: "room",
    ...(lastMessageAt ? { last_message_at: lastMessageAt } : {}),
  },
});

const label = (text: string | null | undefined) => {
  const trimmed = text?.trim().slice(0, 1000);
  return trimmed ? trimmed : undefined;
};

/**
 * What a verified delivery stores: the room's row for every event about a
 * room, and the line itself when it is a message to the bot (`test` and
 * anything unknown store nothing).
 */
/** 9999-12-31T23:59:59.999Z, the last instant with a four-digit year. */
const LAST_ISO_MS = 253_402_300_799_999;

export function chatEvents(payload: unknown, now = new Date()): ChannelEvent[] {
  const installed = InstalledEvent.safeParse(payload);
  if (installed.success) return [roomRow(installed.data.room)];
  const parsed = MessageEvent.safeParse(payload);
  if (!parsed.success) return [];
  const { room, thread, message } = parsed.data;
  if (!ANSWERED.has(message.from.kind) || !message.text.trim()) return [];
  // Past year 9999 a date has no ISO form the stored batch takes.
  const ts =
    message.ts !== undefined &&
    Number.isFinite(message.ts) &&
    message.ts <= LAST_ISO_MS
      ? new Date(message.ts)
      : now;
  const threadId = threadIdOf(thread);
  return [
    roomRow(room, ts),
    {
      type: "message.upsert",
      message: {
        id: String(message.id),
        conversation_id: room,
        author_name: label(message.from.name),
        ts,
        text: message.text.slice(0, 100_000),
        // A person's agent: the room draws its tile (people carry no kind).
        ...(message.from.kind === "agent" ? { kind: "agent" } : {}),
        ...(message.reply_to != null
          ? { reply_to: String(message.reply_to) }
          : {}),
        ...(threadId ? { thread_id: threadId } : {}),
        // deco.chat sends only the lines addressed to the bot.
        addressed: true,
        raw: { thread: thread ?? "main", from_kind: message.from.kind },
      },
    },
  ];
}

/**
 * How long a delivery's `parse` waits for the room's title, so each try of
 * the step stays short. A refresh of the reader's token, which waits up to a
 * second for its queue, fits in it; a slower one finishes and is kept.
 */
const TITLE_WAIT_MS = 4_000;

/**
 * The room's title, read with the reader's token when the channel's bot is
 * in the room; undefined with no reader, a reader who isn't in the room, a
 * room without the bot, a slow answer or any failure. Never fails the
 * delivery.
 */
async function roomTitle(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  room: string,
): Promise<string | undefined> {
  const lookup = asReader(ctx, target, async (token) => {
    const [title, bots, bot] = await Promise.all([
      readTitle(token, room, TITLE_WAIT_MS),
      readBots(token, room, TITLE_WAIT_MS),
      requireBot(ctx, target),
    ]);
    return bots.some((b) => b.id === bot.id) ? title : null;
  }).then(label, (error: unknown) => {
    console.warn(
      JSON.stringify({
        event: "channels_chat_room_title_failed",
        connection_id: target.connectionId,
        reason:
          error instanceof ReaderNotInRoom ? "reader_not_in_room" : "error",
      }),
    );
    return undefined;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, TITLE_WAIT_MS, undefined);
  });
  try {
    return await Promise.race([lookup, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long the policy step waits for one lookup of who wrote a line or who is
 * in a room, a refresh of the reader's token included, as for the title.
 */
const LOOKUP_WAIT_MS = 4_000;

/** Why a lookup gave no answer: logged, never who wrote it or who is in the room. */
type LookupFailure =
  | "no_reader"
  | "reader_not_in_room"
  | "not_found"
  | "timeout"
  | "error";

/** `lookup`, or `timeout` when it doesn't answer within `LOOKUP_WAIT_MS`. */
async function inTime<T>(lookup: Promise<T>): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => {
    timer = setTimeout(resolve, LOOKUP_WAIT_MS, "timeout");
  });
  try {
    return await Promise.race([lookup, late]);
  } finally {
    clearTimeout(timer);
  }
}

function logLookupFailure(
  target: ChannelTarget,
  lookup: "author" | "room",
  reason: LookupFailure,
) {
  console.warn(
    JSON.stringify({
      event: "channels_chat_lookup_failed",
      connection_id: target.connectionId,
      lookup,
      reason,
    }),
  );
}

/** A stored line, as deco.chat names it. */
function lineOf(message: InsertedMessage) {
  return {
    room: message.conversationId,
    thread: threadOfId(message.threadId ?? undefined) ?? "main",
    id: Number(message.externalId),
  };
}

/**
 * Who wrote a line, by email. deco.chat's events carry a display name only,
 * so the line is read back with the reader's token, which works only while
 * the reader is in the room. Null with no answer in time (logged).
 */
async function authorOf(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  line: { room: string; thread: string; id: number },
): Promise<PolicyIdentity | null> {
  const found = await inTime(
    asReader(ctx, target, async (token) => {
      const page = await readMessages(token, line.room, {
        thread: line.thread,
        before: line.id + 1,
        limit: 1,
      });
      return { author: page.messages.find((m) => m.id === line.id)?.author };
    }).then(
      (read): { email: string } | LookupFailure =>
        !read
          ? "no_reader"
          : read.author === undefined
            ? "not_found"
            : { email: read.author },
      (error: unknown): LookupFailure =>
        error instanceof ReaderNotInRoom ? "reader_not_in_room" : "error",
    ),
  );
  if (typeof found === "object") return { emails: [found.email], phones: [] };
  logLookupFailure(target, "author", found);
  return null;
}

/**
 * How long a room's answer is kept, and how often the bot says in a room
 * that it doesn't answer there.
 */
const ROOM_CHECK_TTL_MS = 60_000;
/** Whether every person in the room is at the allowed domains, per domain list. */
const roomChecks = roomCache<boolean>(ROOM_CHECK_TTL_MS);
/** The rooms told, this minute, that the bot doesn't answer there. */
const roomNotices = roomCache<true>(ROOM_CHECK_TTL_MS);
/** The room checks in flight, so lines that arrive together share one. */
const roomChecking = new Map<string, Promise<boolean>>();
/**
 * How long deco.chat's members route gets, out of `LOOKUP_WAIT_MS`: the
 * rest is left for the reader when it can't say.
 */
const BOT_CHECK_WAIT_MS = 700;

/**
 * deco.chat's yes or no for the room, asked with the bot's token; null when
 * it can't say (more domains than the route takes, no seat, a rate limit, an
 * error), and the reader is asked instead.
 */
async function roomAllMatchAsBot(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  room: string,
  domains: readonly string[],
): Promise<boolean | null> {
  if (domains.length > MAX_MEMBER_DOMAINS) return null;
  try {
    return await botRoomAllMatch(
      await requireBot(ctx, target),
      room,
      domains,
      BOT_CHECK_WAIT_MS,
    );
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "channels_chat_members_check_failed",
        connection_id: target.connectionId,
        detail:
          error instanceof ChannelRefusal
            ? error.detail.slice(0, 300)
            : error instanceof Error
              ? error.message.slice(0, 300)
              : "error",
      }),
    );
    return null;
  }
}

/**
 * Whether the room has at least one person and every person has an email
 * at one of `domains`. Bots and webhooks (deco.chat's `.invalid` addresses)
 * aren't people; a person's agent is in the room through that person.
 * deco.chat is asked with the bot's token first, which answers only yes or
 * no; when it can't say, the members are read with the reader's token. A
 * yes or a no is kept a minute per room, also when it comes after the step
 * stopped waiting, and lines that arrive while it is asked share the one
 * check. Null with no answer in time (logged).
 */
async function roomAllAt(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  room: string,
  domains: readonly string[],
): Promise<boolean | null> {
  const key = `${roomKey(target, room)}:${[...domains].sort().join(",")}`;
  const kept = roomChecks.get(key);
  if (kept !== undefined) return kept;
  let checking = roomChecking.get(key);
  if (!checking) {
    checking = (async () => {
      const asBot = await roomAllMatchAsBot(ctx, target, room, domains);
      if (asBot !== null) return asBot;
      const members = await asReader(ctx, target, (token) =>
        readMemberEmails(token, room, LOOKUP_WAIT_MS),
      );
      if (!members) throw new NoReader();
      const people = members.filter(isPersonEmail);
      return (
        people.length > 0 &&
        people.every((email) => emailAtDomains(email, domains))
      );
    })().then((allMatch) => {
      roomChecks.set(key, allMatch);
      return allMatch;
    });
    const settled = checking;
    void settled
      .catch(() => {})
      .finally(() => {
        if (roomChecking.get(key) === settled) roomChecking.delete(key);
      });
    roomChecking.set(key, settled);
  }
  const answer = await inTime(
    checking.then(
      (allMatch): boolean => allMatch,
      (error: unknown): LookupFailure =>
        error instanceof NoReader
          ? "no_reader"
          : error instanceof ReaderNotInRoom
            ? "reader_not_in_room"
            : "error",
    ),
  );
  if (typeof answer === "boolean") return answer;
  logLookupFailure(target, "room", answer);
  return null;
}

/** The room check had no reader to fall back on. */
class NoReader extends Error {}

/**
 * Who people are in deco.chat, for the connection's policy: a line's author
 * by email (read back with the reader's token), and whether everyone in a
 * room is at the allowed domains (asked with the bot's token, else the
 * reader's). deco.chat knows no phones: a phone allowlist matches nobody.
 */
function chatIdentity({ ctx, target }: PolicyContext): PolicyIdentitySource {
  return {
    author: (message) => authorOf(ctx, target, lineOf(message)),
    room: async (message, allow) => {
      const domains = allow.email_domains ?? [];
      if (domains.length === 0) return false;
      return roomAllAt(ctx, target, message.conversationId, domains);
    },
  };
}

/** What the bot says in a room where `room` scope keeps it from answering. */
export const ROOM_NOT_ALLOWED_NOTICE =
  "I don't answer in this room: someone in it isn't at one of the email domains this bot answers.";
export const ROOM_UNCHECKED_NOTICE =
  "I couldn't check who is in this room, so I didn't answer. If this keeps happening, whoever set up this bot in Studio should add it to this room again there.";

/** A `client_id` for a bot's line: `prefix` and a hash of `parts`, at most 64 characters. */
function botClientId(prefix: string, ...parts: string[]): string {
  return `${prefix}-${createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 40)}`;
}

/** The welcome's `client_id`: deco.chat posts it once per bot and room. */
function welcomeClientId(botId: string, room: string): string {
  const id = `welcome-${botId}-${room}`;
  return id.length <= 64 ? id : botClientId("welcome", botId, room);
}

/**
 * How long a step waits for the welcome. A slower post goes on; a retry of
 * the step posts it again under the same `client_id`, which deco.chat posts
 * once.
 */
const WELCOME_WAIT_MS = 1_000;

/**
 * Posts a line as the bot, as `send_message` posts, waiting for it at most
 * `waitMs` (a slower post goes on). Never fails the step: a failure is
 * logged as `failureEvent`.
 */
async function sayAsBot(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  room: string,
  post: (botId: string) => BotPost,
  failureEvent: string,
  waitMs: number,
): Promise<void> {
  const logFailure = (error: unknown) =>
    console.warn(
      JSON.stringify({
        event: failureEvent,
        connection_id: target.connectionId,
        detail:
          error instanceof ChannelRefusal
            ? error.detail.slice(0, 300)
            : error instanceof Error
              ? error.message.slice(0, 300)
              : "error",
      }),
    );
  let posted: Promise<unknown>;
  try {
    const bot = await requireBot(ctx, target);
    posted = botPost(bot, room, post(bot.id)).catch(logFailure);
  } catch (error) {
    logFailure(error);
    return;
  }
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  try {
    await Promise.race([posted, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Says the welcome in the room as the bot. */
function sayWelcome(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  room: string,
  text: string,
): Promise<void> {
  return sayAsBot(
    ctx,
    target,
    room,
    (botId) => ({ text, client_id: welcomeClientId(botId, room) }),
    "channels_chat_welcome_failed",
    WELCOME_WAIT_MS,
  );
}

/**
 * Says, under the line, why the bot doesn't answer in this room: once a
 * minute per room, so a busy room isn't flooded. A retry of the same line
 * posts once (its `client_id`). The step doesn't wait for it.
 */
async function sayNotAnswered(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  line: { room: string; thread: string; id: number },
  verdict: PolicyVerdict,
): Promise<void> {
  const key = roomKey(target, line.room);
  if (roomNotices.get(key)) return;
  roomNotices.set(key, true);
  await sayAsBot(
    ctx,
    target,
    line.room,
    (botId) => ({
      text:
        verdict === "not_allowed"
          ? ROOM_NOT_ALLOWED_NOTICE
          : ROOM_UNCHECKED_NOTICE,
      thread: line.thread,
      reply_to: line.id,
      client_id: botClientId("notice", botId, line.room, String(line.id)),
    }),
    "channels_chat_notice_failed",
    0,
  );
}

/**
 * After the policy judged a batch: a line answered in a room the bot never
 * heard from before gets the welcome, and in `room` scope a line the
 * allowlist kept from being answered gets the notice of why. A blocked
 * author, or a line not addressed to the bot, is told nothing.
 */
async function chatPolicyApplied(
  { ctx, target, policy }: PolicyContext & { policy: ChannelPolicy },
  outcomes: PolicyOutcome[],
): Promise<void> {
  const roomScope = policy.allow?.scope !== "author";
  for (const { message, verdict, first } of outcomes) {
    const line = lineOf(message);
    if (verdict === "allowed") {
      if (first && policy.welcome_message) {
        await sayWelcome(ctx, target, line.room, policy.welcome_message);
      }
    } else if (
      roomScope &&
      (verdict === "not_allowed" || verdict === "unchecked")
    ) {
      await sayNotAnswered(ctx, target, line, verdict);
    }
  }
}

/**
 * `chatEvents`, with the room's title on its row when the room is new to
 * Studio (an install, or the first line from a room Studio doesn't hold),
 * and, on an install, the policy's welcome. Every line is stored; whether
 * it is answered is the connection's policy, applied after the store
 * (`policy-gate.ts`, with `chatIdentity` and `chatPolicyApplied`).
 */
async function handleDelivery(
  payload: unknown,
  { ctx, target }: NativeWebhookContext,
): Promise<ChannelEvent[]> {
  const events = chatEvents(payload);
  const [row, ...rest] = events;
  if (row?.type !== "conversation.upsert") return events;
  const room = row.conversation.id;
  const installed = InstalledEvent.safeParse(payload).success;
  const isNew =
    installed ||
    !(await ctx.storage.channels.holdsConversation(
      target.organizationId,
      { connectionId: target.connectionId, conversationId: room },
      null,
    ));
  const [title, policy] = await Promise.all([
    isNew ? roomTitle(ctx, target, room) : undefined,
    installed ? chatPolicy(ctx, target) : null,
  ]);
  if (policy?.welcome_message) {
    await sayWelcome(ctx, target, room, policy.welcome_message);
  }
  return [
    title ? { ...row, conversation: { ...row.conversation, title } } : row,
    ...rest,
  ];
}

// ---------------------------------------------------------------------------
// The live read.
// ---------------------------------------------------------------------------

const iso = (ms: number | null | undefined) =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0
    ? new Date(ms).toISOString()
    : null;

/** The name a line shows when deco.chat gives none of its author. */
export const UNNAMED_AUTHOR = "deco.chat member";

const NO_PEOPLE: DecoChatPeople = { names: {}, handles: {}, uids: {} };
const EMAIL = /\S+@\S+/;

/**
 * Who wrote a line, as a name and never an email: an agent's own name, else
 * the member's name, else their @handle, else `UNNAMED_AUTHOR`.
 */
export function authorNameOf(
  m: Pick<DecoChatMessage, "author" | "agent_name">,
  people: DecoChatPeople = NO_PEOPLE,
): string {
  const shown = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed && !EMAIL.test(trimmed) ? trimmed : null;
  };
  const author = (m.author ?? "").trim().toLowerCase();
  const handle = shown(people.handles[author])?.replace(/^@+/, "");
  return (
    shown(m.agent_name) ??
    shown(people.names[author]) ??
    (handle ? `@${handle}` : UNNAMED_AUTHOR)
  );
}

/** deco.chat's bots (a webhook, a channel bot such as this one): not a person's agent. */
const BOT_KINDS = new Set(["webhook", "channel"]);

/**
 * Who posted a line, as a message's `kind`: `bot` for a bot, `agent` for a
 * person's coding agent, null for a person. The room draws each its own way.
 */
function authorKindOf(
  m: Pick<DecoChatMessage, "kind" | "agent_kind">,
): "agent" | "bot" | null {
  if (m.agent_kind && BOT_KINDS.has(m.agent_kind)) return "bot";
  return m.kind === "agent" ? "agent" : null;
}

/** The author of a bot's line: its `agent_id` is another in each room. */
const BOT_AUTHOR = /^bot-([0-9a-f]{16})@channel\.invalid$/;

/** A deco.chat line as a channel message; null for a line meant for one person. */
export function messageOf(
  target: ChannelTarget,
  room: string,
  m: DecoChatMessage,
  people: DecoChatPeople = NO_PEOPLE,
): ChannelMessage | null {
  if (m.for_who) return null;
  const deleted = iso(m.deleted);
  const author = (m.author ?? "").trim().toLowerCase();
  return {
    connection_id: target.connectionId,
    conversation_id: room,
    id: String(m.id),
    // Never the email deco.chat keys a person by: a bot's id, else the
    // agent's, else the member's public user id.
    author_id:
      BOT_AUTHOR.exec(author)?.[1] || m.agent_id || people.uids[author] || null,
    author_name: authorNameOf(m, people),
    ts: iso(m.ts) ?? new Date(0).toISOString(),
    text: deleted ? null : m.text,
    derived_text: null,
    kind: authorKindOf(m),
    reply_to: m.reply_to != null ? String(m.reply_to) : null,
    thread_id: threadIdOf(m.thread),
    attachments:
      !deleted && m.files?.length
        ? m.files.map((f) => ({ name: f.name, type: f.type, size: f.size }))
        : null,
    offset_ms: null,
    duration_ms: null,
    edited_at: iso(m.edited),
    deleted_at: deleted,
    withheld: false,
    author_avatar_path: null,
    issue: null,
  };
}

/**
 * `run` with the reader's token, and once more with a new one when deco.chat
 * refuses it. Null with no reader, or one deco.chat no longer takes: its
 * grant is then forgotten, unless it changed meanwhile. Throws when deco.chat
 * can't renew the login now. A reader who isn't in the room
 * (`ReaderNotInRoom`) keeps their grant: the error is the caller's.
 */
async function asReader<T>(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  run: (token: string) => Promise<T>,
): Promise<T | null> {
  const { credentials } = ctx.storage;
  const reader = await credentials.read({ ...target, purpose: "reader" });
  if (!reader) return null;
  // Imported here: it reaches `./index`, which imports this module.
  const { getValidDownstreamAccessToken } = await import(
    "@/oauth/token-refresh"
  );
  let refused: string | null = null;
  for (const force of [false, true]) {
    const { state, accessToken } = await getValidDownstreamAccessToken({
      connectionId: reader.id,
      tokenStorage: credentials,
      force,
    });
    // The refresh deletes a grant deco.chat refused for good.
    if (state === "refresh_failed" && (await credentials.get(reader.id))) {
      throw new Error(
        "deco.chat didn't renew the login this channel's rooms are read with. Try again in a few minutes; if it keeps failing, disconnect it and add the bot to its room again.",
      );
    }
    if (!accessToken) break;
    try {
      return await run(accessToken);
    } catch (error) {
      if (!(error instanceof ReaderRefused)) throw error;
      refused = accessToken;
    }
  }
  const grant = await credentials.get(reader.id);
  if (
    grant &&
    grant.accessToken === refused &&
    (await credentials.deleteIfUnchanged(grant))
  ) {
    console.warn(
      JSON.stringify({
        event: "channels_chat_reader_refused",
        connection_id: target.connectionId,
      }),
    );
  }
  return null;
}

/** A value kept per room for a few minutes, per replica. */
function roomCache<T>(ttlMs: number, max = 1_000) {
  const kept = new Map<string, { at: number; value: T }>();
  return {
    get(key: string): T | undefined {
      const hit = kept.get(key);
      return hit && Date.now() - hit.at < ttlMs ? hit.value : undefined;
    },
    set(key: string, value: T) {
      kept.delete(key);
      if (kept.size >= max) {
        const oldest = kept.keys().next().value;
        if (oldest !== undefined) kept.delete(oldest);
      }
      kept.set(key, { at: Date.now(), value });
    },
  };
}

const roomKey = (target: ChannelTarget, room: string) =>
  `${target.organizationId}:${target.connectionId}:${room}`;

/** Whether the channel's bot is installed in the room, kept 5 minutes. */
const seats = roomCache<boolean>(5 * 60_000);

async function botSeated(
  target: ChannelTarget,
  room: string,
  token: string,
  botId: string,
): Promise<boolean> {
  const key = `${roomKey(target, room)}:${botId}`;
  const kept = seats.get(key);
  if (kept !== undefined) return kept;
  const seated = (await readBots(token, room)).some((b) => b.id === botId);
  seats.set(key, seated);
  return seated;
}

/** The rooms' members and threads, kept 5 minutes. */
const snapshots = roomCache<DecoChatRoom>(5 * 60_000);

async function snapshotOf(
  target: ChannelTarget,
  room: string,
  token: string,
  fresh = false,
): Promise<DecoChatRoom> {
  const key = roomKey(target, room);
  const kept = fresh ? undefined : snapshots.get(key);
  if (kept) return kept;
  const snapshot = await readSnapshot(token, room);
  snapshots.set(key, snapshot);
  return snapshot;
}

interface RoomPage {
  /** Newest first. */
  lines: DecoChatMessage[];
  /** The next page has the lines before this id; null when there is none. */
  older: number | null;
  people: DecoChatPeople;
}

async function threadPage(
  target: ChannelTarget,
  room: string,
  token: string,
  query: { thread: string; before?: number; limit: number },
): Promise<RoomPage> {
  const page = await readMessages(token, room, query);
  const lines = [...page.messages].sort((a, b) => b.id - a.id);
  const unnamed = lines.some((m) => !m.agent_name?.trim());
  return {
    lines,
    older: page.more ? (lines.at(-1)?.id ?? null) : null,
    // Best effort: a line without its author's name still shows.
    people: unnamed
      ? await snapshotOf(target, room, token).catch(() => NO_PEOPLE)
      : NO_PEOPLE,
  };
}

/**
 * How far past a known line to look for newer ones: each of the next 60 ids,
 * then further and further apart, up to some 88,000 on. The snapshot's newest
 * line can be old: it leaves out finished threads' and is kept 5 minutes.
 */
const AHEAD = Array.from({ length: MAX_PAGE }, (_, i) =>
  i < 60 ? i + 1 : Math.round(60 * 1.2 ** (i - 59)),
);

/** The room's newest line, starting from a known one: a few reads. */
async function newestLine(
  token: string,
  room: string,
  from: number,
): Promise<number> {
  const ids = AHEAD.map((step) => from + step);
  const later = await readLines(token, room, ids);
  const newest = Math.max(from, ...later.map((m) => m.id));
  return newest === from ? from : newestLine(token, room, newest);
}

/**
 * A page of the whole room: its main conversation and every thread. deco.chat
 * numbers a room's lines in the order they are said, whatever their thread,
 * so the page is read by id: it costs the same however many threads there are.
 */
async function wholePage(
  target: ChannelTarget,
  room: string,
  token: string,
  {
    before = Number.POSITIVE_INFINITY,
    limit,
  }: { before?: number; limit: number },
): Promise<RoomPage> {
  let snapshot = await snapshotOf(target, room, token);
  if (before > snapshot.newest) {
    // Kept with the snapshot, so the older pages don't look for it again.
    snapshot.newest = await newestLine(token, room, snapshot.newest);
  }
  const end = Math.min(before, snapshot.newest + 1);
  const start = Math.max(1, end - MAX_PAGE);
  const ids = Array.from({ length: end - start }, (_, i) => start + i);
  const found = ids.length > 0 ? await readLines(token, room, ids) : [];
  // A thread the snapshot doesn't have was deleted, or opened after it.
  const { at, threads } = snapshot;
  if (found.some((m) => m.ts >= at && !threads.has(m.thread))) {
    snapshot = await snapshotOf(target, room, token, true);
  }
  const shown = found
    .filter((m) => snapshot.threads.has(m.thread))
    .sort((a, b) => b.id - a.id);
  const lines = shown.slice(0, limit);
  const older = shown.length > limit ? (lines.at(-1)?.id ?? start) : start;
  return { lines, older: older > 1 ? older : null, people: snapshot };
}

/**
 * How a line starts when the reader's own coding agent asks them for a
 * permission or an answer. In deco.chat only the reader sees it, and nothing
 * else in the line says so.
 */
const PRIVATE_ASK = /^(?:⏸|❓) Seu Claude/;

/** `lines` without what the reader's agent asked them, and their answers. */
function withoutAsks(lines: DecoChatMessage[]): DecoChatMessage[] {
  const asks = new Set(
    lines
      .filter((m) => m.kind === "agent" && PRIVATE_ASK.test(m.text))
      .map((m) => m.id),
  );
  return lines.filter((m) => !asks.has(m.id) && !asks.has(m.reply_to ?? 0));
}

/** Why a room is read from storage only, when the bot isn't in it. */
export const BOT_NOT_IN_ROOM =
  "This channel's bot isn't installed in this room in deco.chat, so Studio doesn't read it live: only the lines it stored are shown.";

/** Why a room is read from storage only, when the reader isn't in it. */
export const READER_NOT_IN_ROOM =
  "Studio reads this channel's rooms with one person's deco.chat login, and they aren't in this room: only the lines sent to the bot are shown. Add them to the room in deco.chat, or disconnect their login and add the bot to the room again with someone who is in it.";

/**
 * A page of the room, newest first, as the reader sees it: the whole room,
 * or the thread `threadId` names (`thread:<id>`). Only a room the channel's
 * bot is installed in is read, so a conversation row alone never opens
 * another of the reader's rooms. Null with no bot or no reader, or one
 * deco.chat no longer takes; a notice when the reader or the bot isn't in
 * the room. Either way Studio reads what it stored instead.
 */
async function readRoom({
  ctx,
  target,
  conversationId,
  limit,
  before,
  threadId,
}: LiveRead): Promise<LiveMessages | LiveUnavailable | null> {
  const thread = threadOfId(threadId);
  if (thread === null) return { messages: [], nextBefore: null };
  if (before !== undefined && !/^\d{1,18}$/.test(before)) {
    throw new Error("`before` isn't a cursor of this deco.chat conversation.");
  }
  const query = {
    limit: Math.min(limit, MAX_PAGE),
    ...(before !== undefined ? { before: Number(before) } : {}),
  };
  const bot = await botOf(ctx, target);
  if (!bot) return null;
  let read: RoomPage | "no-bot" | null;
  try {
    read = await asReader(ctx, target, async (token) => {
      if (!(await botSeated(target, conversationId, token, bot.id))) {
        return "no-bot" as const;
      }
      return threadId === undefined
        ? wholePage(target, conversationId, token, query)
        : threadPage(target, conversationId, token, { ...query, thread });
    });
  } catch (error) {
    if (!(error instanceof ReaderNotInRoom)) throw error;
    console.warn(
      JSON.stringify({
        event: "channels_chat_reader_not_in_room",
        connection_id: target.connectionId,
      }),
    );
    return { notice: READER_NOT_IN_ROOM };
  }
  if (!read) return null;
  if (read === "no-bot") return { notice: BOT_NOT_IN_ROOM };
  const { lines, older, people } = read;
  return {
    messages: withoutAsks(lines).flatMap(
      (m) => messageOf(target, conversationId, m, people) ?? [],
    ),
    nextBefore: older === null ? null : String(older),
  };
}

// ---------------------------------------------------------------------------
// Connecting: a person signs in to deco.chat and picks a room for the bot.
// ---------------------------------------------------------------------------

/**
 * A link that signs the caller in to deco.chat. Its `state` is
 * `<connection id>.<state id>.<client id>`: the PKCE verifier is kept under
 * the state id for 10 minutes, for the Studio user who asked. Only that
 * user's Studio session finishes it, so a link sent to someone else connects
 * nothing.
 */
async function startSignIn(ctx: StudioContext, target: ChannelTarget) {
  const userId = getUserId(ctx);
  if (!userId) throw new Error("sign_in needs a signed-in Studio user.");
  const redirectUri = signInRedirectUri(ctx.baseUrl);
  const clientId = await registerClient(redirectUri);
  const verifier = `${target.connectionId}.${randomToken()}`;
  const stateId = await ctx.storage.oauthPkceStates.create(
    verifier,
    target.organizationId,
    userId,
  );
  return {
    authorize_url: authorizeUrl({
      clientId,
      redirectUri,
      state: `${target.connectionId}.${stateId}.${clientId}`,
      verifier,
    }),
    expires_in_s: STATE_TTL_MS / 1000,
    note: "Open the link in the browser where you are signed in to Studio. After it, `list_rooms` gives your deco.chat rooms and `add_to_room` puts the bot in one.",
  };
}

/** What a callback's `state` names, or null for one that isn't a state. */
export function signInStateOf(state: string) {
  const [, connectionId, stateId, clientId] =
    /^([\w-]+)\.([\w-]+)\.(.+)$/.exec(state) ?? [];
  return connectionId && stateId && clientId
    ? { connectionId, stateId, clientId }
    : null;
}

/** The purpose of a person's login while they pick a room for the bot. */
const SIGN_IN = "sign-in";

/** How a sign-in ended: `refused` by the person in deco.chat, or `failed`. */
type SignInOutcome = "done" | "refused" | "failed";

/**
 * The OAuth callback: the code for the person's login, when `userId`'s Studio
 * session finishes a link they asked for, once and in time. Null for any
 * other link; from there on, how deco.chat's sign-in ended.
 */
export async function finishSignIn(
  ctx: StudioContext,
  target: ChannelTarget,
  link: {
    stateId: string;
    clientId: string;
    code?: string;
    /** deco.chat's `error`, when it gives no code. */
    error?: string;
    userId: string;
  },
): Promise<SignInOutcome | null> {
  const { clientId, code, userId } = link;
  const verifier = await ctx.storage.oauthPkceStates
    .consume(link.stateId, target.organizationId, userId)
    .catch(() => null);
  // Another connection's sign-in, or another flow's (an AI provider's).
  if (!verifier?.startsWith(`${target.connectionId}.`)) return null;
  if (!code) return link.error === "access_denied" ? "refused" : "failed";
  try {
    const redirectUri = signInRedirectUri(ctx.baseUrl);
    const grant = await exchangeCode({ clientId, code, redirectUri, verifier });
    await endLogin(ctx, target, SIGN_IN);
    await ctx.storage.credentials.save(
      { ...target, purpose: SIGN_IN },
      { ...grant, createdBy: userId },
    );
    return "done";
  } catch (error) {
    logLogin(target, "channels_chat_sign_in_failed", error);
    return "failed";
  }
}

function logLogin(target: ChannelTarget, event: string, error: unknown) {
  console.warn(
    JSON.stringify({
      event,
      connection_id: target.connectionId,
      detail: error instanceof Error ? error.message.slice(0, 300) : "error",
    }),
  );
}

/** Ends a login at deco.chat, when it answers. */
const revoke = (target: ChannelTarget, login: StoredDownstreamToken) =>
  revokeSignIn(login).catch((error) =>
    logLogin(target, "channels_chat_revoke_failed", error),
  );

/** Ends a person's login: at deco.chat and here. */
async function endLogin(
  ctx: StudioContext,
  target: ChannelTarget,
  purpose: string,
): Promise<void> {
  const { credentials } = ctx.storage;
  const saved = await credentials.read({ ...target, purpose });
  const login = saved && (await credentials.get(saved.id));
  if (login) await revoke(target, login);
  await credentials.remove({ ...target, purpose });
}

/** Ends the logins of a channel that is about to be deleted. */
export async function endChatLogins(
  ctx: StudioContext,
  target: ChannelTarget,
): Promise<void> {
  await Promise.all(
    [SIGN_IN, "reader"].map((purpose) => endLogin(ctx, target, purpose)),
  );
}

/** Ends this sign-in; one made since then stays. */
async function endSignIn(
  ctx: StudioContext,
  target: ChannelTarget,
  signIn: StoredDownstreamToken,
): Promise<void> {
  await ctx.storage.credentials.deleteIfUnchanged(signIn);
  await revoke(target, signIn);
}

/**
 * The caller's own sign-in, until its access token expires. Nobody acts in
 * deco.chat as someone else: another person of the organization signs in
 * themself.
 */
async function signInOf(ctx: StudioContext, target: ChannelTarget) {
  const { credentials } = ctx.storage;
  const saved = await credentials.read({ ...target, purpose: SIGN_IN });
  const signIn = saved && (await credentials.get(saved.id));
  // Another person's may have taken its place between the two reads.
  if (!saved || signIn?.accessToken !== saved.secret) return null;
  if (credentials.isExpired(signIn)) {
    await endSignIn(ctx, target, signIn);
    return null;
  }
  return saved.createdBy === getUserId(ctx) ? signIn : null;
}

const notSignedIn = () =>
  new InvalidInputError(
    "You aren't signed in to deco.chat. Sign in again: each sign-in is for one room and lasts an hour.",
  );

/** `run` with the caller's sign-in; asks for one when there is none. */
async function asSignedIn<T>(
  ctx: StudioContext,
  target: ChannelTarget,
  run: (signIn: StoredDownstreamToken) => Promise<T>,
): Promise<T> {
  const signIn = await signInOf(ctx, target);
  if (!signIn) throw notSignedIn();
  try {
    return await run(signIn);
  } catch (error) {
    if (!(error instanceof ReaderRefused)) throw error;
    await endSignIn(ctx, target, signIn);
    throw notSignedIn();
  }
}

/** Keeps the caller's login as the channel's `purpose`; ends it when there is one. */
async function keepOrEnd(
  ctx: StudioContext,
  target: ChannelTarget,
  purpose: string,
  login: StoredDownstreamToken,
): Promise<void> {
  const { credentials } = ctx.storage;
  if (await credentials.read({ ...target, purpose })) {
    return revoke(target, login);
  }
  await credentials.save(
    { ...target, purpose },
    {
      type: "oauth",
      secret: login.accessToken,
      refreshToken: login.refreshToken,
      scope: login.scope,
      expiresAt: login.expiresAt ? new Date(login.expiresAt) : null,
      clientId: login.clientId,
      clientSecret: login.clientSecret,
      tokenEndpoint: login.tokenEndpoint,
      createdBy: getUserId(ctx) ?? null,
    },
  );
}

/** The room as a conversation, by its name in deco.chat. */
const namedRoom = ({ id, title }: { id: string; title: string }) =>
  ({
    type: "conversation.upsert",
    conversation: { id, kind: "room", title },
  }) satisfies ChannelEvent;

/**
 * Puts the channel's bot in one of the caller's rooms, with their sign-in,
 * which ends with it, unless the channel has no login to read its rooms with:
 * then it is that one.
 */
function addToRoom(ctx: StudioContext, target: ChannelTarget, roomId: string) {
  return asSignedIn(ctx, target, async (signIn) => {
    const { channels, credentials } = ctx.storage;
    // Whoever takes it is alone: two calls at once would make two bots.
    if (!(await credentials.deleteIfUnchanged(signIn))) throw notSignedIn();
    try {
      const { room, bot } = await putBot(
        ctx,
        target,
        signIn.accessToken,
        roomId,
      );
      // deco.chat says once that the bot was installed, maybe before its
      // secret is saved here: what that delivery does is done now too.
      await channels.ingest(target.organizationId, target.connectionId, [
        namedRoom(room),
      ]);
      const welcome = (await chatPolicy(ctx, target))?.welcome_message;
      if (welcome) await sayWelcome(ctx, target, roomId, welcome);
      await keepOrEnd(ctx, target, "reader", signIn);
      return { ok: true, room, bot_name: bot.name };
    } catch (error) {
      if (!(error instanceof ReaderRefused)) {
        await keepOrEnd(ctx, target, SIGN_IN, signIn);
      }
      throw error;
    }
  });
}

/**
 * The bot in the room, as `person`: the first room makes it, the next ones
 * get the same. In a room that already has it, it gets a new token and
 * signing secret, which is how a channel whose bot stopped working is
 * connected again.
 */
async function putBot(
  ctx: StudioContext,
  target: ChannelTarget,
  person: string,
  roomId: string,
) {
  const { email, rooms } = await readMe(person);
  const room = rooms.find((r) => r.id === roomId);
  if (!room) {
    throw new InvalidInputError(
      "You aren't in that room any more, or it can't have a bot: pick another one.",
    );
  }
  const [saved, bots, channel] = await Promise.all([
    botOf(ctx, target),
    readBots(person, roomId),
    ctx.storage.channels.getConnection(
      target.organizationId,
      target.connectionId,
    ),
  ]);
  const url = webhookUrl(ctx.baseUrl, target.connectionId);
  const name = channel?.connection.name?.trim().slice(0, MAX_BOT_NAME) || "bot";
  // With none saved, the one this person made here: its answer got lost.
  const here = bots.find((b) =>
    saved ? b.id === saved.id : b.url === url && b.created_by === email,
  );
  let bot: DecoChatBot | null = null;
  if (here) {
    const known = { id: here.id, token: saved?.token };
    const renew = async (what: "token" | "secret") => {
      const renewed = await rotateBot(person, roomId, known, what);
      await saveBot(ctx, target, renewed);
      return renewed;
    };
    // The token last: until it changes, the saved one still proves who asks.
    await renew("secret");
    // deco.chat keeps both in one KV entry, which takes one write a second.
    await delay(1_100);
    bot = await renew("token");
    if (!(await testBot(person, roomId, here.id))) {
      throw new InvalidInputError(
        "deco.chat couldn't reach this channel with the bot's new access. Pick the room again in a minute.",
      );
    }
  } else if (saved) {
    const { id: bot_id, token } = saved;
    bot = await installBot(person, roomId, { name, bot_id, token });
    if (!bot) {
      // Another bot would leave that one's rooms without an answer.
      const roomsOf = (login: string) => readBotRooms(login, bot_id);
      const [other] = [
        ...(await roomsOf(person)),
        ...((await asReader(ctx, target, roomsOf)) ?? []),
      ];
      if (other) {
        throw new InvalidInputError(
          `The bot's access was changed in deco.chat. Someone in ${other.title}, where it already is, has to pick that room here first, to connect it again.`,
        );
      }
    }
  }
  if (!bot) {
    bot = await installBot(person, roomId, { name, url });
    if (!bot) throw new Error("deco.chat made no bot.");
    await saveBot(ctx, target, bot);
  }
  return { room, bot };
}

/** Saves what deco.chat just gave of the bot: its token, signing secret or both. */
async function saveBot(
  ctx: StudioContext,
  target: ChannelTarget,
  { id, token, signing_secret }: DecoChatBot,
): Promise<void> {
  const createdBy = getUserId(ctx) ?? null;
  const given: Record<string, NewCredential> = {};
  if (token) given.api = { type: "token", secret: token, createdBy };
  if (signing_secret) {
    given.webhook = { type: "webhook", secret: signing_secret, createdBy };
  }
  await ctx.storage.credentials.saveAccount(target, id, given);
}

/** The most rooms `setup_status` names. */
const MAX_ROOMS = 50;

/**
 * The rooms the bot is in, by their names in deco.chat now: there a room can
 * be renamed and the bot removed. Asked with the login the channel's rooms
 * are read with; a room that person isn't in, and every room when deco.chat
 * doesn't say, is as Studio stored it.
 */
async function botRooms(
  ctx: StudioContext,
  target: ChannelTarget,
  botId: string,
): Promise<{ id: string; title: string | null }[]> {
  const stored = (
    await ctx.storage.channels.listConversations(target.organizationId, {
      connectionId: target.connectionId,
      limit: MAX_ROOMS,
    })
  ).conversations.map(({ id, title }) => ({ id, title }));
  const asked = await inTime(
    asReader(ctx, target, async (token) => {
      const [now, { rooms }] = await Promise.all([
        readBotRooms(token, botId, LOOKUP_WAIT_MS),
        readMe(token, LOOKUP_WAIT_MS),
      ]);
      // One of that person's rooms without the bot lost it.
      const known = new Set([...now, ...rooms].map((room) => room.id));
      return { now, others: stored.filter((room) => !known.has(room.id)) };
    }).catch(() => null),
  );
  if (!asked || asked === "timeout") return stored;
  const renamed = asked.now.filter((room) =>
    stored.some((s) => s.id === room.id && s.title !== room.title),
  );
  if (renamed.length > 0) {
    await ctx.storage.channels.ingest(
      target.organizationId,
      target.connectionId,
      renamed.map(namedRoom),
    );
  }
  return [...asked.now, ...asked.others];
}

// ---------------------------------------------------------------------------
// The actions.
// ---------------------------------------------------------------------------

interface ChatAction {
  spec: ActionSpec;
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  run(
    ctx: StudioContext,
    target: ChannelTarget,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

function action<S extends z.ZodType<Record<string, unknown>>>(
  spec: ActionSpec,
  description: string,
  input: S,
  run: (
    ctx: StudioContext,
    target: ChannelTarget,
    args: z.output<S>,
  ) => Promise<unknown>,
): ChatAction {
  return {
    spec,
    description,
    input,
    run: (ctx, target, args) => run(ctx, target, args as z.output<S>),
  };
}

const Room = z
  .string()
  .regex(ROOM_ID)
  .describe("The room's conversation id (the deco.chat room id).");
const LineId = z
  .string()
  .regex(/^\d{1,18}$/)
  .describe("A line of the room, by its message id.");
const Thread = z
  .string()
  .regex(/^(thread:)?[\w-]{1,64}$/)
  .describe(
    "`main` or a thread: a message's `thread_id` (`thread:<id>`) or the thread's id.",
  );

const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** An image the bot posts, as deco.chat's \`POST .../image\` takes it (≤ 5 MB). */
const CHAT_IMAGE: FileArg = {
  path: "image_path",
  data: "image",
  type: "image_type",
  types: CHAT_IMAGE_TYPES,
  kinds: "a JPEG, PNG or WebP image",
  maxBytes: 5 * 1024 * 1024,
};

const inRoom = (args: readonly string[], share?: readonly string[]) => ({
  scope: "channels:send" as const,
  conversation: { arg: "conversation_id", shape: ROOM_ID },
  args,
  ...(share ? { share } : {}),
});

const ACTIONS: Record<string, ChatAction> = {
  setup_status: action(
    { scope: "channels:manage", args: [] },
    "How the channel is set up: whether it has a bot, the rooms it is in (`rooms`) and the Studio user id of who connected it, whether you are signed in to deco.chat to put it in a room (`sign_in`), whether it has a login to read its rooms with, and whose, and its reply settings (`save_settings`; null is off).",
    z.object({}).strict(),
    async (ctx, target) => {
      const { credentials } = ctx.storage;
      const bot = await botOf(ctx, target);
      // First: a login deco.chat no longer takes is forgotten here.
      const rooms = bot ? await botRooms(ctx, target, bot.id) : [];
      const [token, reader, signIn, policy] = await Promise.all([
        credentials.read({ ...target, purpose: "api" }),
        credentials.read({ ...target, purpose: "reader" }),
        signInOf(ctx, target),
        chatPolicy(ctx, target),
      ]);
      const settings = chatSettingsOf(policy);
      return {
        bot_saved: !!bot,
        bot_id: bot?.id ?? null,
        rooms,
        // The oldest bots were saved without who did it.
        connected_by: token?.createdBy ?? reader?.createdBy ?? null,
        signed_in: !!signIn,
        reader_connected: !!reader,
        reader_connected_by: reader?.createdBy ?? null,
        welcome_message: settings.welcome,
        allowed_email_domains: settings.allowedDomains,
        allowlist_mode: settings.allowlistMode,
      };
    },
  ),
  sign_in: action(
    { scope: "channels:manage", args: [] },
    "A link to sign in to deco.chat (valid 10 minutes), to put the bot in one of your rooms. After it, `list_rooms` and `add_to_room` run as you, for an hour or until the bot is in the room.",
    z.object({}).strict(),
    (ctx, target) => startSignIn(ctx, target),
  ),
  list_rooms: action(
    { scope: "channels:manage", args: [] },
    "Your deco.chat rooms, to pick the bot's from. Direct messages and private rooms aren't listed. Needs your `sign_in`.",
    z.object({}).strict(),
    async (ctx, target) => ({
      rooms: await asSignedIn(
        ctx,
        target,
        async (signIn) => (await readMe(signIn.accessToken)).rooms,
      ),
    }),
  ),
  add_to_room: action(
    { scope: "channels:manage", args: ["room"] },
    "Put the bot in one of your rooms (`room`, an id `list_rooms` gives). The first room makes the bot, named after the channel; the next rooms get the same one. In a room that already has it, its token and signing secret are changed, which connects again a bot that stopped working. Your sign-in ends with it, unless the channel has no login to read its rooms with: then it keeps yours (`disconnect_reader` forgets it). Needs your `sign_in`.",
    z.object({ room: z.string().regex(ROOM_ID) }).strict(),
    (ctx, target, args) => addToRoom(ctx, target, args.room),
  ),
  disconnect_reader: action(
    { scope: "channels:manage", args: ["confirm"] },
    "End the deco.chat login the channel's rooms are read with: Studio shows only the lines sent to the bot until someone adds it to a room again.",
    z.object({ confirm: z.literal(true) }).strict(),
    async (ctx, target) => {
      await endLogin(ctx, target, "reader");
      return { disconnected: true };
    },
  ),
  save_settings: action(
    {
      scope: "channels:manage",
      args: ["welcome_message", "allowed_email_domains", "allowlist_mode"],
    },
    `How the bot replies; each is off when null. They are the connection's policy (CHANNELS_CONNECTION_POLICY_GET shows it whole). \`welcome_message\`: a line (up to ${MAX_WELCOME} characters) the bot says in a room when it is added there, or on the first line it answers in a room it never heard from. \`allowed_email_domains\`: the bot answers only emails at one of these domains (exact, no subdomains). \`allowlist_mode\` says whose: \`room\` (the default) answers a line only when, as it arrives, every person in its room is at one of the domains (bots don't count; a person's agent counts as that person), asking deco.chat with the bot's token (up to ${MAX_MEMBER_DOMAINS} domains) and else with the reader's login, and the bot says in the room, at most once a minute, why it doesn't answer; \`author\` answers a line whose author is at one of them, read back with the reader's login. Either way, with no answer (no reader, a reader outside the room, any failure) the line isn't answered; it is stored all the same. Each argument left out keeps what is saved.`,
    z
      .object({
        welcome_message: z
          .string()
          .trim()
          .min(1)
          .max(MAX_WELCOME)
          .nullable()
          .optional(),
        allowed_email_domains: z
          .array(z.string().max(254))
          .min(1)
          .max(MAX_POLICY_DOMAINS)
          .nullable()
          .optional(),
        allowlist_mode: z.enum(POLICY_SCOPES).optional(),
      })
      .strict(),
    async (ctx, target, args) => {
      // Undefined keeps what is saved; null turns the allowlist's domains off.
      const domains =
        args.allowed_email_domains === undefined
          ? undefined
          : (args.allowed_email_domains?.map(normalizeDomain) ?? null);
      const bad = domains?.filter((d) => !isDomain(d)) ?? [];
      if (bad.length > 0) {
        throw new Error(
          `Not a domain: ${bad.slice(0, 5).join(", ")}. Write each as example.com.`,
        );
      }
      const current: ChannelPolicy = (await chatPolicy(ctx, target)) ?? {};
      const allow = {
        ...current.allow,
        ...(domains !== undefined
          ? { email_domains: domains ?? undefined }
          : {}),
        ...(args.allowlist_mode !== undefined
          ? { scope: args.allowlist_mode }
          : {}),
      };
      const policy = tidyPolicy({
        ...current,
        allow,
        welcome_message:
          args.welcome_message === undefined
            ? current.welcome_message
            : (args.welcome_message ?? undefined),
      });
      if (
        !(await ctx.storage.channels.setConnectionPolicy(
          target.organizationId,
          target.connectionId,
          policy,
        ))
      ) {
        throw new Error("Channel connection not found");
      }
      const settings = chatSettingsOf(policy);
      return {
        saved: true,
        welcome_message: settings.welcome,
        allowed_email_domains: settings.allowedDomains,
        allowlist_mode: settings.allowlistMode,
      };
    },
  ),
  send_message: action(
    {
      // `mention` isn't for share keys: waking a room's agents is the owner's.
      ...inRoom(
        ["text", "thread", "reply_to", "client_id", "mention"],
        ["text", "thread", "reply_to", "client_id"],
      ),
      file: CHAT_IMAGE,
    },
    `Post a line in the room as the bot (up to ${MAX_TEXT} characters, markdown). \`thread\`: \`main\` or a thread; with \`reply_to\` and no thread, it goes where that line is. \`client_id\` (8 to 64 of A-Z a-z 0-9 _ -) makes a retry post once. To post an image (a screenshot, a chart), save it in the organization's home folder and pass its path as \`image_path\` (\`/app/org/home/<path>\`): a JPEG, PNG or WebP of at most 5 MB, with \`text\` as its caption (then optional). \`mention\` (up to ${MAX_MENTIONS} role names, not with an image) wakes the room's agents of those roles, when a member of the room allowed this bot to; an @ in \`text\` wakes no agent. Returns the line's message id, and with \`mention\` whether it \`woke\` them, the roles \`mentioned\` and the \`unknown_mentions\`. deco.chat takes about 30 lines a minute from a bot.`,
    z
      .object({
        conversation_id: Room,
        text: z.string().min(1).max(MAX_TEXT).optional(),
        thread: Thread.optional(),
        reply_to: LineId.optional(),
        client_id: z
          .string()
          .regex(/^[\w-]{8,64}$/)
          .optional(),
        mention: z
          .array(z.string().regex(ROLE_NAME))
          .min(1)
          .max(MAX_MENTIONS)
          .optional(),
        // Filled by Studio from `image_path` (`withSentFile`), never by the caller.
        image: z.string().min(1).optional(),
        image_type: z.enum(CHAT_IMAGE_TYPES).optional(),
      })
      .strict()
      .refine((a) => a.text !== undefined || a.image !== undefined, {
        message: "send_message needs `text`, `image_path` or both.",
      })
      .refine((a) => (a.image === undefined) === (a.image_type === undefined), {
        message: "An image needs its type.",
      })
      .refine((a) => a.mention === undefined || a.image === undefined, {
        message: "`mention` goes with a line of text, not with an image.",
      }),
    async (ctx, target, args) => {
      const bot = await requireBot(ctx, target);
      const thread = args.thread?.replace(/^thread:/, "");
      const where = {
        ...(thread ? { thread } : {}),
        ...(args.reply_to ? { reply_to: Number(args.reply_to) } : {}),
        ...(args.client_id ? { client_id: args.client_id } : {}),
      };
      const posted =
        args.image !== undefined && args.image_type !== undefined
          ? await botImagePost(
              bot,
              args.conversation_id,
              {
                bytes: new Uint8Array(Buffer.from(args.image, "base64")),
                type: args.image_type,
              },
              {
                ...(args.text !== undefined ? { text: args.text } : {}),
                ...where,
              },
            )
          : await botPost(bot, args.conversation_id, {
              text: args.text ?? "",
              ...where,
              ...(args.mention ? { mention: args.mention } : {}),
            });
      const { id, repeat, ...woken } = posted;
      return { ok: true, id, ...(repeat ? { repeat: true } : {}), ...woken };
    },
  ),
  open_thread: action(
    // `from_message_id` isn't a checked `message`: it is one of the bot's own
    // lines, which Studio doesn't store. deco.chat checks it is, in that room.
    inRoom(
      ["from_message_id", "title", "why", "text", "client_id"],
      ["from_message_id", "title", "why", "text", "client_id"],
    ),
    `Open a thread in the room from one of the bot's own lines in main (\`from_message_id\`, the id \`send_message\` returned), titled \`title\` (up to ${MAX_THREAD_TITLE} characters). A line that already has a thread returns it (\`created: false\`). \`why\`: one line on what the thread is for. \`text\`: the bot's first line in it (markdown). \`client_id\` (8 to 64 of A-Z a-z 0-9 _ -) makes a retry open one thread. Returns the thread id to pass as \`thread\` to \`send_message\`.`,
    z
      .object({
        conversation_id: Room,
        from_message_id: LineId,
        title: z.string().trim().min(1).max(MAX_THREAD_TITLE),
        why: z.string().max(500).optional(),
        text: z.string().min(1).max(MAX_TEXT).optional(),
        client_id: z
          .string()
          .regex(/^[\w-]{8,64}$/)
          .optional(),
      })
      .strict(),
    async (ctx, target, args) => {
      const bot = await requireBot(ctx, target);
      const opened = await botThread(bot, args.conversation_id, {
        from_message_id: Number(args.from_message_id),
        title: args.title,
        ...(args.why ? { why: args.why } : {}),
        ...(args.text ? { text: args.text } : {}),
        ...(args.client_id ? { client_id: args.client_id } : {}),
      });
      return { ok: true, ...opened };
    },
  ),
  ack: action(
    {
      scope: "channels:send",
      conversation: {
        arg: "conversation_id",
        message: "message_id",
        shape: ROOM_ID,
      },
      args: ["status"],
      share: ["status"],
    },
    "Show under a line sent to the bot that it is working on it (`doing`), finished (`done`), or neither (`idle`).",
    z
      .object({
        conversation_id: Room,
        message_id: LineId,
        status: z.enum(["doing", "done", "idle"]),
      })
      .strict(),
    async (ctx, target, args) => {
      const bot = await requireBot(ctx, target);
      await botAck(
        bot,
        args.conversation_id,
        Number(args.message_id),
        args.status,
      );
      return { ok: true, status: args.status };
    },
  ),
};

const TOOLS: WorkerTool[] = Object.entries(ACTIONS).map(([name, a]) => ({
  name,
  description: a.description,
  inputSchema: z.toJSONSchema(a.input, { io: "input" }),
}));

const INVENTORY: ActionInventory = Object.fromEntries(
  Object.entries(ACTIONS).map(([name, a]) => [name, a.spec]),
);

function parse<T>(schema: z.ZodType<T>, tool: string, args: unknown): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new Error(
      `'${tool}' arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

export const chatProvider: ChannelProvider = {
  source: CHAT_SOURCE,
  runtime: "native",
  credential: "org-integration",
  actions: INVENTORY,
  events: MESSAGE_EVENTS,
  // Every action checks the credential it needs.
  ready: async () => {},
  listTools: async () => TOOLS,
  callTool: async ({ ctx, target, tool, args }) => {
    const run = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
    if (!run) throw new Error(`'${tool}' is an unknown action on chat.`);
    return run.run(ctx, target, parse(run.input, tool, args));
  },
  verifyWebhook: async ({ rawBody, headers }, secret) => {
    const timestamp = secret ? decoSignedAt(secret, headers, rawBody) : null;
    if (!timestamp) return { ok: false };
    return { ok: true, deliveryId: signedEventId(rawBody), timestamp };
  },
  handleWebhook: handleDelivery,
  readMessages: readRoom,
  policyIdentity: chatIdentity,
  policyApplied: chatPolicyApplied,
};

/**
 * A new deco.chat channel: a connection with no credential yet, until its
 * bot is put in a room (`add_to_room`). Each connection is one bot; its
 * external id is Studio's until then, since deco.chat names the bot only on
 * the install.
 */
export async function connectChatChannel(
  ctx: StudioContext,
  organizationId: string,
  userId: string,
  name: string | undefined,
): Promise<string> {
  const connection = await ctx.storage.channels.createNativeConnection(
    organizationId,
    {
      source: CHAT_SOURCE,
      externalId: `bot-${randomToken(12)}`,
      name: name ?? "deco.chat bot",
      kind: "bot",
      createdBy: userId,
    },
  );
  return connection.id;
}
