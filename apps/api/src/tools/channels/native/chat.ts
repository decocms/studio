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
 * live (`readMessages`), with the OAuth token of the person who connected
 * the channel's reader: it shows what that person sees, never more. With no
 * reader, or a reader who isn't in the room, Studio shows what it stored.
 * The same token reads a room's title when the room is first seen.
 *
 * The connection's credential (`ctx.storage.channelCredentials`) holds the
 * bot's id, token and signing secret (`save_bot`) and the reader's tokens
 * (`connect_reader`, finished by the OAuth callback route). The reply
 * settings (`save_settings`: a welcome line and an allowlist of email
 * domains, checked on the whole room or on each line's author) are the
 * connection's policy (`../policy.ts`), which Studio applies to every line
 * after it is stored; this provider tells it who wrote a line and whether a
 * room is all at some domains, and says the welcome and why it doesn't
 * answer. The bot's token only posts, acks, opens a thread from one of its
 * own lines and asks whether a room is all at some domains; the reader's
 * only reads.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { StudioContext } from "@/core/studio-context";
import type { NativeCredential } from "@/storage/channel-credentials";
import type {
  ChannelEvent,
  ChannelMessage,
  InsertedMessage,
} from "@/storage/channels";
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
  type DecoChatMessage,
  type DecoChatPage,
  type DecoChatPeople,
  decoSignedAt,
  MAX_MEMBER_DOMAINS,
  MAX_TEXT,
  MAX_THREAD_TITLE,
  ReaderNotInRoom,
  ReaderRefused,
  randomToken,
  readBotIds,
  readMemberEmails,
  readMessages,
  readPeople,
  readTitle,
  registerClient,
  signedEventId,
  tokenCall,
} from "./chat-client";

export const CHAT_SOURCE = "chat";

/** A deco.chat room id: a conversation of a `chat` connection. */
const ROOM_ID = /^[\w-]{1,64}$/;
/** A deco.chat thread: `main` (the room's own conversation) or an epic's id. */
const THREAD_ID = /^[\w-]{1,64}$/;
/** deco.chat's bot ids. */
const BOT_ID = /^[0-9a-f]{16}$/;
/** A message's `thread_id` for a line of a thread other than `main`. */
const THREAD_PREFIX = "thread:";
/** deco.chat answers at most this many lines a page. */
const MAX_PAGE = 100;
/** How long a `connect_reader` link works. */
const STATE_TTL_MS = 10 * 60_000;
/**
 * The shortest signing secret `save_bot` takes, as for a native webhook's
 * `webhook_secret`. deco.chat's are 32 random bytes in base64url (43
 * characters), so a real one always passes.
 */
const MIN_SIGNING_SECRET = 32;

/** The names the connection's credential keeps. */
const KEY = {
  botId: "bot_id",
  botToken: "bot_token",
  signingSecret: "signing_secret",
  clientId: "reader_client_id",
  redirectUri: "reader_redirect_uri",
  state: "reader_state",
  /** The Studio user who asked for the link: only their session finishes it. */
  stateUser: "reader_state_user",
  verifier: "reader_verifier",
  stateExpiresAt: "reader_state_expires_at",
  accessToken: "reader_access_token",
  refreshToken: "reader_refresh_token",
  expiresAt: "reader_expires_at",
  /** The Studio user who connected the reader, and when: what setup shows. */
  connectedBy: "reader_connected_by",
  connectedAt: "reader_connected_at",
  /**
   * The reply settings `save_settings` kept here before they were the
   * connection's policy: read while it has none (`legacyChatPolicy`), and
   * still written with each policy (`keepLegacySettings`).
   */
  welcome: "welcome_message",
  allowedDomains: "allowed_email_domains",
  /** Who the allowlist checks: `room` (none saved) or `author`. */
  allowlistMode: "allowlist_mode",
} as const;

const READER_TOKENS = [
  KEY.accessToken,
  KEY.refreshToken,
  KEY.expiresAt,
  KEY.connectedBy,
  KEY.connectedAt,
];
const READER_STATE = [
  KEY.state,
  KEY.stateUser,
  KEY.verifier,
  KEY.stateExpiresAt,
];

export const webhookUrl = (baseUrl: string, connectionId: string) =>
  `${baseUrl.replace(/\/+$/, "")}/api/_channels/native/chat/${encodeURIComponent(connectionId)}/webhook`;

const readerRedirectUri = (baseUrl: string) =>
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

// ---------------------------------------------------------------------------
// The credential.
// ---------------------------------------------------------------------------

async function credentialOf(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
): Promise<NativeCredential> {
  return (
    (await ctx.storage.channelCredentials.get(
      target.organizationId,
      target.connectionId,
    )) ?? {}
  );
}

/** Writes `changes` over the credential; `null` removes a name. */
async function updateCredential(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  changes: Record<string, string | null>,
): Promise<NativeCredential> {
  const next: Record<string, string> = {
    ...(await credentialOf(ctx, target)),
  };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  if (Object.keys(next).length === 0) {
    await ctx.storage.channelCredentials.delete(
      target.organizationId,
      target.connectionId,
    );
  } else if (
    !(await ctx.storage.channelCredentials.set(
      target.organizationId,
      target.connectionId,
      next,
    ))
  ) {
    throw new Error("Channel connection not found");
  }
  return next;
}

const removing = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, null]));

function botOf(credential: NativeCredential): { id: string; token: string } {
  const id = credential[KEY.botId];
  const token = credential[KEY.botToken];
  if (!id || !token) {
    throw new Error(
      "This deco.chat channel has no bot yet: save its id, token and signing secret with `save_bot`.",
    );
  }
  return { id, token };
}

// ---------------------------------------------------------------------------
// The reply settings: the connection's policy (`../policy.ts`).
// ---------------------------------------------------------------------------

/**
 * The reply settings a credential kept before the policy was the
 * connection's (`channels.connection_policies`): a welcome line, and an
 * allowlist of email domains checked on the room (no mode saved) or on
 * each line's author. Read while the connection has no policy stored. Null
 * when it kept none.
 */
export function legacyChatPolicy(
  credential: NativeCredential | null,
): ChannelPolicy | null {
  if (!credential) return null;
  const domains = (credential[KEY.allowedDomains] ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  const author = credential[KEY.allowlistMode] === "author";
  const welcome = credential[KEY.welcome];
  const policy = tidyPolicy({
    allow: {
      email_domains: domains,
      ...(author ? { scope: "author" as const } : {}),
    },
    ...(welcome ? { welcome_message: welcome } : {}),
  });
  return Object.keys(policy).length > 0 ? policy : null;
}

/**
 * Writes a connection's new policy over the settings its credential keeps,
 * as far as they can say it: the welcome, and the allowed domains with their
 * scope. The previous release (a rollback, or a pod of it during a rollout)
 * reads only those, and would answer everyone without them. It has no phones,
 * block list or `addressed_only`. The stored policy wins on read, so what
 * that release changes in a rollback is ignored once this one is back. To be
 * removed, with the keys, one release after `channels.connection_policies`.
 */
async function keepLegacySettings(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  policy: ChannelPolicy,
): Promise<void> {
  const settings: Record<string, string | null> = {
    [KEY.welcome]: policy.welcome_message ?? null,
    [KEY.allowedDomains]: policy.allow?.email_domains?.join(",") || null,
    [KEY.allowlistMode]: policy.allow?.scope === "author" ? "author" : null,
  };
  const credential = await credentialOf(ctx, target);
  if (
    Object.entries(settings).some(
      ([name, value]) => (credential[name] ?? null) !== value,
    )
  ) {
    await updateCredential(ctx, target, settings);
  }
}

/** The connection's policy: stored, else its credential's legacy settings. */
async function chatPolicy(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  credential: NativeCredential | null,
): Promise<ChannelPolicy | null> {
  const row = await ctx.storage.channels.connectionPolicy(target.connectionId);
  return storedPolicy(row?.policy) ?? legacyChatPolicy(credential);
}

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
 * the step stays short. A token refresh started meanwhile is not cut short;
 * it finishes and is kept.
 */
const TITLE_WAIT_MS = 1_500;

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
  botId: string,
): Promise<string | undefined> {
  const lookup = asReader(ctx, target, async (token) => {
    const [title, bots] = await Promise.all([
      readTitle(token, room, TITLE_WAIT_MS),
      readBotIds(token, room, TITLE_WAIT_MS),
    ]);
    return bots.includes(botId) ? title : null;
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

/** How long the policy step waits for one lookup of who wrote a line or who is in a room. */
const LOOKUP_WAIT_MS = 1_500;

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
  target: ChannelTarget,
  credential: NativeCredential,
  room: string,
  domains: readonly string[],
): Promise<boolean | null> {
  const id = credential[KEY.botId];
  const token = credential[KEY.botToken];
  if (!id || !token || domains.length > MAX_MEMBER_DOMAINS) return null;
  try {
    return await botRoomAllMatch(
      { id, token },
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
  credential: NativeCredential,
  room: string,
  domains: readonly string[],
): Promise<boolean | null> {
  const key = `${roomKey(target, room)}:${[...domains].sort().join(",")}`;
  const kept = roomChecks.get(key);
  if (kept !== undefined) return kept;
  let checking = roomChecking.get(key);
  if (!checking) {
    checking = (async () => {
      const asBot = await roomAllMatchAsBot(target, credential, room, domains);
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
function chatIdentity({
  ctx,
  target,
  credential,
}: PolicyContext): PolicyIdentitySource {
  return {
    author: (message) => authorOf(ctx, target, lineOf(message)),
    room: async (message, allow) => {
      const domains = allow.email_domains ?? [];
      if (domains.length === 0 || !credential) return false;
      return roomAllAt(
        ctx,
        target,
        credential,
        message.conversationId,
        domains,
      );
    },
  };
}

/** What the bot says in a room where `room` scope keeps it from answering. */
export const ROOM_NOT_ALLOWED_NOTICE =
  "I don't answer in this room: someone in it isn't at one of the email domains this bot answers.";
export const ROOM_UNCHECKED_NOTICE =
  "I couldn't check who is in this room, so I didn't answer. If this keeps happening, whoever set up this bot in Studio should check its deco.chat reader.";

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
  target: ChannelTarget,
  credential: NativeCredential,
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
    const bot = botOf(credential);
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
  target: ChannelTarget,
  credential: NativeCredential,
  room: string,
  text: string,
): Promise<void> {
  return sayAsBot(
    target,
    credential,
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
  target: ChannelTarget,
  credential: NativeCredential,
  line: { room: string; thread: string; id: number },
  verdict: PolicyVerdict,
): Promise<void> {
  const key = roomKey(target, line.room);
  if (roomNotices.get(key)) return;
  roomNotices.set(key, true);
  await sayAsBot(
    target,
    credential,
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
  { target, credential, policy }: PolicyContext & { policy: ChannelPolicy },
  outcomes: PolicyOutcome[],
): Promise<void> {
  if (!credential?.[KEY.botId]) return;
  const roomScope = policy.allow?.scope !== "author";
  for (const { message, verdict, first } of outcomes) {
    const line = lineOf(message);
    if (verdict === "allowed") {
      if (first && policy.welcome_message) {
        await sayWelcome(target, credential, line.room, policy.welcome_message);
      }
    } else if (
      roomScope &&
      (verdict === "not_allowed" || verdict === "unchecked")
    ) {
      await sayNotAnswered(target, credential, line, verdict);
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
  { ctx, target, credential }: NativeWebhookContext,
): Promise<ChannelEvent[]> {
  const events = chatEvents(payload);
  const [row, ...rest] = events;
  const botId = credential?.[KEY.botId];
  if (row?.type !== "conversation.upsert" || !botId || !credential) {
    return events;
  }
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
    isNew ? roomTitle(ctx, target, room, botId) : undefined,
    installed ? chatPolicy(ctx, target, credential) : null,
  ]);
  if (installed && policy?.welcome_message) {
    await sayWelcome(target, credential, room, policy.welcome_message);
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

/** A deco.chat line as a channel message; null for a line meant for one person. */
export function messageOf(
  target: ChannelTarget,
  room: string,
  m: DecoChatMessage,
  people: DecoChatPeople = NO_PEOPLE,
): ChannelMessage | null {
  if (m.for_who) return null;
  const deleted = iso(m.deleted);
  return {
    connection_id: target.connectionId,
    conversation_id: room,
    id: String(m.id),
    // Never the email deco.chat keys a person by: the agent's id, else the
    // member's public user id.
    author_id:
      m.agent_id || people.uids[(m.author ?? "").trim().toLowerCase()] || null,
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

/** The reader's access token, refreshed when it expired; null without one. */
async function readerToken(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  credential: NativeCredential,
  force = false,
): Promise<string | null> {
  const access = credential[KEY.accessToken];
  if (!access) return null;
  const expiresAt = Number(credential[KEY.expiresAt] ?? 0);
  if (!force && expiresAt > Date.now()) return access;
  const refresh = credential[KEY.refreshToken];
  const clientId = credential[KEY.clientId];
  if (!refresh || !clientId) throw new ReaderRefused();
  // One refresh per refresh token at a time in this replica: a delivery
  // reads the title and the author at once, and a refresh token deco.chat
  // rotates works once.
  const key = `${roomKey(target, "")}:${refresh}`;
  const running = refreshing.get(key);
  if (running) return running;
  const refreshed = (async () => {
    const tokens = await tokenCall(clientId, {
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    await updateCredential(ctx, target, {
      [KEY.accessToken]: tokens.access,
      [KEY.refreshToken]: tokens.refresh,
      [KEY.expiresAt]: String(tokens.expiresAt),
    });
    return tokens.access;
  })();
  refreshing.set(key, refreshed);
  try {
    return await refreshed;
  } finally {
    refreshing.delete(key);
  }
}

/** The reader refreshes in flight, by connection and refresh token. */
const refreshing = new Map<string, Promise<string>>();

/**
 * `run` with the reader's token: refreshed when it expired, and once more
 * when deco.chat refuses it. Null with no reader, or one deco.chat no
 * longer takes (its tokens are then forgotten, unless another request
 * refreshed or reconnected them meanwhile). A reader who isn't in the room
 * (`ReaderNotInRoom`) keeps their tokens: the error is the caller's.
 */
async function asReader<T>(
  ctx: NativeWebhookScope,
  target: ChannelTarget,
  run: (token: string) => Promise<T>,
): Promise<T | null> {
  const credential = await credentialOf(ctx, target);
  let used = credential[KEY.accessToken];
  try {
    const token = await readerToken(ctx, target, credential);
    if (!token) return null;
    used = token;
    try {
      return await run(token);
    } catch (error) {
      if (!(error instanceof ReaderRefused)) throw error;
      const fresh = await readerToken(ctx, target, credential, true);
      if (!fresh) return null;
      used = fresh;
      return await run(fresh);
    }
  } catch (error) {
    if (!(error instanceof ReaderRefused)) throw error;
    // A concurrent refresh (or a new connect_reader) saved other tokens:
    // those stay.
    if ((await credentialOf(ctx, target))[KEY.accessToken] !== used) {
      return null;
    }
    console.warn(
      JSON.stringify({
        event: "channels_chat_reader_refused",
        connection_id: target.connectionId,
      }),
    );
    await updateCredential(ctx, target, removing(READER_TOKENS));
    return null;
  }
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
  const seated = (await readBotIds(token, room)).includes(botId);
  seats.set(key, seated);
  return seated;
}

/** The room's members' names, kept 5 minutes. */
const peopleKept = roomCache<DecoChatPeople>(5 * 60_000);

/** The room's members' names, for the lines' authors: best effort. */
async function peopleOf(
  target: ChannelTarget,
  room: string,
  token: string,
): Promise<DecoChatPeople> {
  const key = roomKey(target, room);
  const kept = peopleKept.get(key);
  if (kept) return kept;
  const people = await readPeople(token, room).catch(() => null);
  if (!people) return NO_PEOPLE;
  peopleKept.set(key, people);
  return people;
}

/** Why a room is read from storage only, when the bot isn't in it. */
export const BOT_NOT_IN_ROOM =
  "This channel's bot isn't installed in this room in deco.chat, so Studio doesn't read it live: only the lines it stored are shown.";

/** Why a room is read from storage only, when the reader isn't in it. */
export const READER_NOT_IN_ROOM =
  "deco.chat refused to show this room to the channel's reader: they aren't a member of it. Only the lines sent to the bot are shown. Add the reader (the person who connected it with `connect_reader`) to the room in deco.chat, or connect a reader who is in it.";

/**
 * A page of the room, newest first, as the reader sees it: `main` without
 * `threadId`, else the thread it names (`thread:<id>`). Only a room the
 * channel's bot is installed in is read, so a conversation row alone never
 * opens another of the reader's rooms. Null with no bot or no reader, or
 * one deco.chat no longer takes; a notice when the reader or the bot isn't
 * in the room. Either way Studio reads what it stored instead.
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
    thread,
    limit: Math.min(limit, MAX_PAGE),
    ...(before !== undefined ? { before: Number(before) } : {}),
  };
  const botId = (await credentialOf(ctx, target))[KEY.botId];
  if (!botId) return null;
  let read: { page: DecoChatPage; people: DecoChatPeople } | "no-bot" | null;
  try {
    read = await asReader(ctx, target, async (token) => {
      if (!(await botSeated(target, conversationId, token, botId))) {
        return "no-bot" as const;
      }
      const page = await readMessages(token, conversationId, query);
      const unnamed = page.messages.some((m) => !m.agent_name?.trim());
      return {
        page,
        people: unnamed
          ? await peopleOf(target, conversationId, token)
          : NO_PEOPLE,
      };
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
  const { page, people } = read;
  const lines = [...page.messages].sort((a, b) => b.id - a.id);
  const oldest = lines.at(-1);
  return {
    messages: lines.flatMap(
      (m) => messageOf(target, conversationId, m, people) ?? [],
    ),
    nextBefore: page.more && oldest ? String(oldest.id) : null,
  };
}

// ---------------------------------------------------------------------------
// The reader's OAuth.
// ---------------------------------------------------------------------------

/**
 * A link that signs someone in to deco.chat and makes them this channel's
 * reader. The client is registered once per redirect URI; the state names
 * the connection and is kept, with the PKCE verifier and the Studio user
 * who asked for it, for 10 minutes. Only that user's Studio session
 * finishes it, so a link sent to someone else connects nothing.
 */
async function connectReader(ctx: StudioContext, target: ChannelTarget) {
  const userId = ctx.auth.user?.id ?? ctx.auth.apiKey?.userId;
  if (!userId) {
    throw new Error("connect_reader needs a signed-in Studio user.");
  }
  const credential = await credentialOf(ctx, target);
  const redirectUri = readerRedirectUri(ctx.baseUrl);
  const kept = credential[KEY.clientId];
  const clientId =
    kept && credential[KEY.redirectUri] === redirectUri
      ? kept
      : await registerClient(redirectUri);
  const verifier = randomToken(32);
  const nonce = randomToken(24);
  await updateCredential(ctx, target, {
    [KEY.clientId]: clientId,
    [KEY.redirectUri]: redirectUri,
    [KEY.state]: nonce,
    [KEY.stateUser]: userId,
    [KEY.verifier]: verifier,
    [KEY.stateExpiresAt]: String(Date.now() + STATE_TTL_MS),
  });
  return {
    authorize_url: authorizeUrl({
      clientId,
      redirectUri,
      state: `${target.connectionId}.${nonce}`,
      verifier,
    }),
    expires_in_s: STATE_TTL_MS / 1000,
    note: "Open the link in the browser where you are signed in to Studio, then sign in to deco.chat as the person whose rooms this channel reads: Studio reads each room as they see it.",
  };
}

const sameText = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The connection a callback's `state` names, or null for one that isn't a state. */
export function connectionOfState(state: string): string | null {
  const dot = state.indexOf(".");
  return dot > 0 ? state.slice(0, dot) : null;
}

/**
 * The OAuth callback: the code for the reader's tokens, when the state is
 * the one `connect_reader` kept, still fresh, and the request carries the
 * Studio session of the user who asked for it (`userId`). The state is
 * used once, whatever happens. Returns whether the reader is connected.
 */
export async function finishReaderConnect(
  ctx: StudioContext,
  target: ChannelTarget,
  params: { state: string; code: string | null; userId: string | null },
): Promise<boolean> {
  const credential = await credentialOf(ctx, target);
  const kept = credential[KEY.state];
  const keptUser = credential[KEY.stateUser];
  const verifier = credential[KEY.verifier];
  const clientId = credential[KEY.clientId];
  const redirectUri = credential[KEY.redirectUri];
  const nonce = params.state.slice(params.state.indexOf(".") + 1);
  if (!kept || !sameText(kept, nonce)) return false;
  await updateCredential(ctx, target, removing(READER_STATE));
  if (
    !params.code ||
    !keptUser ||
    !params.userId ||
    !sameText(keptUser, params.userId) ||
    !verifier ||
    !clientId ||
    !redirectUri ||
    Number(credential[KEY.stateExpiresAt] ?? 0) < Date.now()
  ) {
    return false;
  }
  try {
    const tokens = await tokenCall(clientId, {
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    await updateCredential(ctx, target, {
      [KEY.accessToken]: tokens.access,
      [KEY.refreshToken]: tokens.refresh,
      [KEY.expiresAt]: String(tokens.expiresAt),
      [KEY.connectedBy]: keptUser,
      [KEY.connectedAt]: new Date().toISOString(),
    });
    return true;
  } catch (error) {
    if (error instanceof ReaderRefused) return false;
    throw error;
  }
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
    "How the channel is set up: the webhook URL to install the bot with in deco.chat (type it as is), whether its id, token and signing secret are saved, whether a reader is connected (with the Studio user id of who connected it, and when), and its reply settings (`save_settings`; null is off).",
    z.object({}).strict(),
    async (ctx, target) => {
      const credential = await credentialOf(ctx, target);
      const settings = chatSettingsOf(
        await chatPolicy(ctx, target, credential),
      );
      return {
        webhook_url: webhookUrl(ctx.baseUrl, target.connectionId),
        bot_saved: !!(
          credential[KEY.botId] &&
          credential[KEY.botToken] &&
          credential[KEY.signingSecret]
        ),
        bot_id: credential[KEY.botId] ?? null,
        reader_connected: !!credential[KEY.accessToken],
        reader_connected_by: credential[KEY.accessToken]
          ? (credential[KEY.connectedBy] ?? null)
          : null,
        reader_connected_at: credential[KEY.accessToken]
          ? (credential[KEY.connectedAt] ?? null)
          : null,
        welcome_message: settings.welcome,
        allowed_email_domains: settings.allowedDomains,
        allowlist_mode: settings.allowlistMode,
      };
    },
  ),
  save_bot: action(
    {
      scope: "channels:manage",
      args: ["bot_id", "token", "signing_secret"],
    },
    "Save the bot deco.chat made when it was installed with this channel's webhook URL: its id, its token and its signing secret (deco.chat shows the last two once). Saving again replaces them (a rotation).",
    z
      .object({
        bot_id: z.string().regex(BOT_ID),
        token: z.string().trim().min(8).max(1000),
        signing_secret: z.string().trim().min(MIN_SIGNING_SECRET).max(1000),
      })
      .strict(),
    async (ctx, target, args) => {
      await updateCredential(ctx, target, {
        [KEY.botId]: args.bot_id,
        [KEY.botToken]: args.token,
        [KEY.signingSecret]: args.signing_secret,
      });
      return {
        saved: true,
        webhook_url: webhookUrl(ctx.baseUrl, target.connectionId),
      };
    },
  ),
  connect_reader: action(
    { scope: "channels:manage", args: [] },
    "A link to sign in to deco.chat (valid 10 minutes) that makes that person this channel's reader: Studio then reads the bot's rooms live, as that person sees them. Without a reader, only the lines sent to the bot are shown.",
    z.object({}).strict(),
    (ctx, target) => connectReader(ctx, target),
  ),
  disconnect_reader: action(
    { scope: "channels:manage", args: ["confirm"] },
    "Forget the reader's deco.chat login: Studio shows only the lines sent to the bot until someone connects again.",
    z.object({ confirm: z.literal(true) }).strict(),
    async (ctx, target) => {
      await updateCredential(ctx, target, {
        ...removing(READER_TOKENS),
        ...removing(READER_STATE),
      });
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
      const credential = await credentialOf(ctx, target);
      const current: ChannelPolicy =
        (await chatPolicy(ctx, target, credential)) ?? {};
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
      await keepLegacySettings(ctx, target, policy);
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
      ...inRoom(
        ["text", "thread", "reply_to", "client_id"],
        ["text", "thread", "reply_to"],
      ),
      file: CHAT_IMAGE,
    },
    `Post a line in the room as the bot (up to ${MAX_TEXT} characters, markdown). \`thread\`: \`main\` or a thread; with \`reply_to\` and no thread, it goes where that line is. \`client_id\` (8 to 64 of A-Z a-z 0-9 _ -) makes a retry post once. To post an image (a screenshot, a chart), save it in the organization's home folder and pass its path as \`image_path\` (\`/app/org/home/<path>\`): a JPEG, PNG or WebP of at most 5 MB, with \`text\` as its caption (then optional). Returns the line's message id. deco.chat takes about 30 lines a minute from a bot.`,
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
      }),
    async (ctx, target, args) => {
      const bot = botOf(await credentialOf(ctx, target));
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
            });
      return {
        ok: true,
        id: posted.id,
        ...(posted.repeat ? { repeat: true } : {}),
      };
    },
  ),
  open_thread: action(
    inRoom(["from_message_id", "title", "why", "text", "client_id"]),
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
      const bot = botOf(await credentialOf(ctx, target));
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
      const bot = botOf(await credentialOf(ctx, target));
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
  // Every action checks the part of the credential it needs.
  ready: async () => {},
  listTools: async () => TOOLS,
  callTool: async ({ ctx, target, tool, args }) => {
    const run = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
    if (!run) throw new Error(`'${tool}' is an unknown action on chat.`);
    return run.run(ctx, target, parse(run.input, tool, args));
  },
  verifyWebhook: async ({ rawBody, headers }, credential) => {
    const secret = credential?.[KEY.signingSecret];
    const timestamp = secret ? decoSignedAt(secret, headers, rawBody) : null;
    if (!timestamp) return { ok: false };
    return { ok: true, deliveryId: signedEventId(rawBody), timestamp };
  },
  handleWebhook: handleDelivery,
  readMessages: readRoom,
  policyIdentity: chatIdentity,
  legacyPolicy: legacyChatPolicy,
  policySaved: keepLegacySettings,
  policyApplied: chatPolicyApplied,
};

/**
 * A new deco.chat channel: a connection with no credential yet. Install the
 * bot in deco.chat with its webhook URL (`setup_status`), then save what
 * deco.chat shows (`save_bot`). Each connection is one bot; its external id
 * is Studio's, since deco.chat names the bot only after the install.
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
