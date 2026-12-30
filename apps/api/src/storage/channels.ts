import { createHash, randomBytes } from "node:crypto";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, type RawBuilder, sql, type Transaction } from "kysely";
import { z } from "zod";
import {
  FEED_CONTEXT_LIMIT,
  type FeedFilter,
  type FeedOrder,
  type FeedPosition,
  cut,
  feedAfter,
  feedFilters,
  feedOrderBy,
  searchable,
} from "./channels-feed";
import {
  ConversationCopiesChanged,
  conversationHolders,
  copyPeople,
  lockConversations,
  settleConversations,
} from "./channels-moves";
import {
  applyLabelRules,
  changeLabelRules,
  hasCode,
  isDeadlock,
  isQueryCanceled,
  replaceParticipants,
  sharingDigest,
  UnconfirmedSharing,
} from "./channel-label-rules";
import { inTransaction, unlinkCredentials } from "./credentials";
import type {
  ChannelLabelRuleKind,
  ChannelVisibility,
  Database,
} from "./types";

/**
 * Channels (migrations 276, 279, 284, 285, 292): connections to outside sources and what
 * their workers push through the ingestion route. Every read and write is
 * scoped by organization; ingestion is scoped by the connection its token
 * belongs to. A share key narrows reads further (`ChannelReadScope`).
 */

// ---------------------------------------------------------------------------
// The ingestion contract. Every id is the id at the source.
// ---------------------------------------------------------------------------

const id = z.string().min(1).max(512);
const text = z.string().max(100_000);
const label = z.string().max(1000);
const stamp = z.iso
  .datetime({ offset: true })
  // Milliseconds, as JS keeps them, so a paging cursor round-trips exactly.
  .transform((value) => new Date(value));
const raw = z.record(z.string(), z.unknown());
export const LabelKeySchema = z.string().trim().min(1).max(64);
export const LabelValueSchema = z.string().trim().min(1).max(200);
const visibility = z.enum(["internal", "external"]);
const MAX_MENTIONS = 100;

/**
 * Where `channels/media/<channel>/<conversation>/<message>/<file>` files live
 * in the org's `home` volume, or a connection's own under its id in place of
 * the channel. Segments are Studio's own encoding, so a `path` can't name
 * anything outside that folder.
 */
const mediaPath = z
  .string()
  .max(1000)
  .regex(
    /^channels\/media\/[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*){3}$/,
  );

/** A person's picture, `channels/avatars/<channel>/<person>`, same encoding. */
const avatarPath = z
  .string()
  .max(1000)
  .regex(
    /^channels\/avatars\/[a-z0-9_-]{1,64}\/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*$/,
  );

/**
 * A file the source keeps for a message, and whether Studio has it:
 * - `copied`: it is in the org's files, at the attachment's `path`;
 * - `pending`: not there yet (`tries` so far, where Studio does the copying);
 * - `at_source`: not copied (the file is over the size limit, or the source
 *   chose to keep it). Only the source has it.
 */
const AttachmentMediaSchema = z.object({
  status: z.enum(["copied", "pending", "at_source"]),
  conversation_id: id,
  message_id: id,
  tries: z.number().int().nonnegative().optional(),
});

const AttachmentSchema = z.object({
  name: label.optional(),
  type: label.optional(),
  size: z.number().int().nonnegative().optional(),
  url: z.string().max(4000).optional(),
  /** The file in the org's `home` volume, once copied. */
  path: mediaPath.optional(),
  media: AttachmentMediaSchema.optional(),
});

/** A path channels store a file at: a message's file or a person's picture. */
export const ChannelFilePathSchema = z.union([mediaPath, avatarPath]);

export type ChannelAttachment = z.infer<typeof AttachmentSchema>;

export const ChannelEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("conversation.upsert"),
    conversation: z.object({
      id,
      kind: label.optional(),
      title: label.optional(),
      parent_id: id.optional(),
      space: label.optional(),
      started_at: stamp.optional(),
      last_message_at: stamp.optional(),
      /**
       * Whether the connected account receives this conversation now. `false`:
       * it left the conversation or is disconnected, so nothing new arrives.
       * Omitted keeps what is stored. Each connection speaks for its own
       * account: its `false` neither takes nor marks a conversation another
       * connection holds.
       */
      receiving: z.boolean().optional(),
      deleted_at: stamp.optional(),
      raw: raw.optional(),
      /**
       * Only for a conversation Studio doesn't have yet (omitted: internal).
       * Once stored, its visibility is Studio's: an event never changes it.
       */
      visibility: visibility.optional(),
      /**
       * The labels the source keeps on it (`account` = `acme`). When given,
       * they replace the ones ingestion set before; labels a person set stay.
       */
      labels: z
        .array(z.object({ key: LabelKeySchema, value: LabelValueSchema }))
        .max(50)
        .optional(),
      /**
       * Everyone who takes part in it, whether or not they wrote: what the
       * connection's label rules match. When given, they replace the ones
       * stored, so someone left out no longer counts. Omitted keeps them. One
       * without a usable email matches no rule and isn't kept.
       *
       * Studio believes them as they come: with a rule for `acme.com`, an
       * event naming anyone at acme.com opens that whole conversation, stored
       * messages included, to other organizations. They never count for a
       * conversation another connection holds or handed over. Send only
       * addresses the source itself verified as taking part.
       */
      participants: z
        .array(z.object({ email: label.nullish() }))
        .max(1000)
        .optional(),
    }),
  }),
  z.object({
    type: z.literal("person.upsert"),
    person: z.object({
      id,
      name: label.optional(),
      email: label.optional(),
      phone: label.optional(),
      /**
       * Their picture in the org's `home` volume, uploaded through a grant
       * of the uploads route. Omitted keeps what is stored.
       */
      avatar_path: avatarPath.optional(),
      raw: raw.optional(),
    }),
  }),
  z.object({
    type: z.literal("message.upsert"),
    message: z.object({
      id,
      conversation_id: id,
      author_id: id.optional(),
      author_name: label.optional(),
      ts: stamp,
      text: text.optional(),
      /**
       * What the source read from its files, such as a voice note's words.
       * Empty: there is nothing to read. An automation that answers a voice
       * note waits for one or the other (`automations/channel-files.ts`).
       */
      derived_text: text.optional(),
      kind: label.optional(),
      reply_to: id.optional(),
      thread_id: id.optional(),
      attachments: z.array(AttachmentSchema).max(100).optional(),
      offset_ms: z.number().int().optional(),
      duration_ms: z.number().int().nonnegative().optional(),
      edited_at: stamp.optional(),
      raw: raw.optional(),
      /**
       * Addressed to the sending connection's own account (the bot): a DM to
       * it, a mention of it, or a reply to one of its messages. The worker
       * decides. Omitted keeps what is stored, so a copy that doesn't know
       * (the hub's) never clears it, and another connection's `false` never
       * clears this one's `true`.
       */
      addressed: z.boolean().optional(),
      /**
       * The source ids the message mentions, trimmed, without blanks or
       * repeats. Omitted keeps what is stored.
       */
      mentions: z
        .array(z.string().trim().max(512))
        .max(MAX_MENTIONS)
        .transform((ids) => [...new Set(ids.filter((m) => m.length > 0))])
        .optional(),
      /**
       * Brings a deleted message back. Opt-in: a source whose copies can
       * arrive after its delete (the hub's, a worker's retry) would otherwise
       * undo it. Only a source that re-reads the current state before each
       * send (Jira) sets it.
       */
      restore: z.boolean().optional(),
      /**
       * The Studio thread the source's own agent has for this conversation
       * (a worker's founder DM). Not stored: a message trigger
       * that continues a thread (`thread_id`) continues this one instead,
       * under the same check (`ChannelSegmentsStorage.place`).
       */
      agent_thread_id: id.optional(),
      /**
       * The source's agent stopped answering here and hands this message
       * over: an account's direct chat with the number is answered from
       * this copy only, even when the message is already stored (a copy
       * without it, the hub's, starts nothing there).
       */
      handed_over: z.literal(true).optional(),
      /**
       * When the source read the message in this state, for a copy that
       * carries all of it. A copy read before the stored one changes nothing,
       * so a source's connections share one clock. Without it, a copy applies.
       */
      observed_at: stamp.optional(),
    }),
  }),
  z.object({
    type: z.literal("message.delete"),
    message: z.object({
      id,
      conversation_id: id,
      deleted_at: stamp.optional(),
    }),
  }),
]);

export type ChannelEvent = z.infer<typeof ChannelEventSchema>;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface ChannelConnection {
  id: string;
  source: string;
  external_id: string;
  name: string | null;
  kind: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_event_at: string | null;
  /**
   * Added with a key instead of a worker: it has no ingestion token, no hub
   * link and no setup actions, and its conversations can't be labeled.
   */
  virtual: boolean;
}

/**
 * A virtual connection's own secrets, never returned by a tool: the share key
 * as the vault encrypted it, and the connection it reads in the organization
 * that issued the key.
 */
export interface ChannelVirtualConnection {
  id: string;
  source: string;
  encryptedKey: string;
  originId: string;
}

type PolicyEntryKind = "email_domain" | "email" | "phone";

/**
 * A connection's policy as storage keeps it (`connection_policies` and
 * `connection_policy_entries`); its rules are `tools/channels/policy.ts`'s.
 */
export interface ConnectionPolicyRecord {
  allow?: {
    email_domains?: string[];
    phones?: string[];
    scope?: "room" | "author";
  };
  addressed_only?: boolean;
  block?: { emails?: string[]; email_domains?: string[]; phones?: string[] };
  welcome_message?: string;
}

/** A message addressed to a connection's bot, neither deleted nor withheld. */
export interface AddressedMessage {
  /** The connection holding its conversation, where its rows are stored. */
  connectionId: string;
  /**
   * The connection whose account it was addressed to: the one that said so,
   * which after a move need not be the holder.
   */
  addressedConnectionId: string;
  conversationId: string;
  externalId: string;
  ts: Date;
  /** First stored by this batch, not an upsert of a stored message. */
  inserted: boolean;
}

/**
 * A message this batch stored for the first time, neither deleted nor
 * withheld: what starts a message-trigger automation. An upsert of a
 * stored message (an edit, a retried batch, the hub's later copy) is not one.
 */
export interface InsertedMessage {
  /** The connection holding its conversation, where its rows are stored. */
  connectionId: string;
  conversationId: string;
  externalId: string;
  ts: Date;
  threadId: string | null;
  authorId: string | null;
  authorName: string | null;
  kind: string | null;
  /** Its text, or the text derived from it (a transcription) without one. */
  text: string | null;
  /** The message it replies to or quotes. */
  replyTo: string | null;
  /** The source ids it mentions. */
  mentions: string[];
  /** The connection whose account it is addressed to; null when it isn't. */
  addressedConnectionId: string | null;
  /** The thread the source's agent kept for the conversation (`agent_thread_id`). */
  agentThreadId?: string | null;
  /** Handed over by the source's agent (`handed_over`). */
  handedOver?: boolean;
  /** It has attachments. */
  hasFiles?: boolean;
  /** Deleted or withheld: offered to none. Reported only for a hand-over,
   *  so one taken before still answers taken. */
  gone?: boolean;
}

export interface IngestResult {
  addressed: AddressedMessage[];
  inserted: InsertedMessage[];
}

/** A message with attachments, and which of their files are in Studio. */
export interface MessageWithFiles {
  id: string;
  /** What its author typed. */
  text: string | null;
  /** What its source read from its files; null while it has sent nothing. */
  derivedText: string | null;
  /** Its source told Studio of it as it happened (`observed_at`), not
   *  through a later copy. */
  live: boolean;
  attachments: ChannelAttachment[];
  /** The size of each attachment's file that is stored, by its `path`. */
  stored: Record<string, number>;
}

/** What a connection's token resolves to: the connection and its organization. */
export interface TokenConnection {
  id: string;
  organizationId: string;
  source: string;
  externalId: string;
  name: string | null;
  kind: string | null;
  organization: {
    id: string;
    slug: string;
    name: string;
    metadata: string | null;
  };
}

export interface ChannelLabel {
  key_id: string;
  key: string;
  value_id: string;
  value: string;
}

/**
 * A label on a conversation, with who keeps it there: a person (`manual`), the
 * source through ingestion (`ingest`) or a label rule (`rule`); the last two
 * put it back when removed.
 */
export interface ChannelConversationLabel extends ChannelLabel {
  source: "manual" | "ingest" | "rule";
  /** A label rule gives it, alone or besides a person or the source. */
  by_rule: boolean;
}

/** A connection's label rule, with the label it gives. */
export interface ChannelLabelRule {
  id: string;
  kind: ChannelLabelRuleKind;
  value: string;
  label: ChannelLabel;
}

/** Rules one connection may have: each is matched on every batch it sends. */
export const MAX_LABEL_RULES = 100;

/** Conversations named in a preview or in the latest shares. */
const LISTED_SHARES = 50;

/** One time a label rule opened a conversation, as it was then. */
export interface ChannelLabelRuleShare {
  conversation_id: string;
  /** Null when the conversation is no longer under this connection. */
  title: string | null;
  rule_id: string;
  value: string;
  label: string;
  shared_at: string;
}

/** The stored conversations a rule change would open, for a person to agree to. */
export interface ChannelSharingPreview {
  count: number;
  /** The first ones; `count` says how many there are. */
  conversations: { id: string; title: string | null }[];
  /** Stands for exactly these conversations. */
  confirm: string;
}

export interface ChannelLabelKey {
  id: string;
  key: string;
  values: { id: string; value: string }[];
}

export interface ChannelConversation {
  connection_id: string;
  id: string;
  kind: string;
  title: string | null;
  parent_id: string | null;
  space: string | null;
  started_at: string | null;
  last_message_at: string | null;
  /** When the connected account stopped receiving it; null while it does. */
  not_receiving_since: string | null;
  visibility: ChannelVisibility;
  /** Only a label rule made it external: shared through its `by_rule` labels alone. */
  external_by_rule: boolean;
  /** A person set the visibility, so no label rule changes it. */
  visibility_by_person: boolean;
  labels: ChannelConversationLabel[];
  /** Its dispatcher's switch; false for a share key, which can't change it. */
  dispatcher_enabled: boolean;
}

/** Someone who wrote in a conversation, as `conversationParticipants` finds them. */
export interface ChannelParticipant {
  /** The author id at the source. */
  id: string;
  /** The person's name, else the name on their messages. */
  name: string | null;
  email: string | null;
  phone: string | null;
  /** Their picture in the org's `home` volume, as last stored. */
  avatarPath: string | null;
  /** Their messages among the ones looked at. */
  messages: number;
  /** Their newest message among those. */
  lastMessageId: string;
}

/**
 * How many of a conversation's newest messages are looked at to find who is
 * in it: enough for both sides of a 1:1, and an index range per conversation.
 */
const PARTICIPANT_SAMPLE = 300;

/**
 * What a share key may read: external conversations carrying one of these
 * label values. `null` = no narrowing (the org's own members and keys).
 */
export interface ChannelReadScope {
  labelValueIds: string[];
}

/** A label to set, as the source names it. */
export interface ChannelLabelInput {
  key: string;
  value: string;
}

export interface ChannelMessage {
  connection_id: string;
  conversation_id: string;
  id: string;
  author_id: string | null;
  author_name: string | null;
  ts: string;
  text: string | null;
  derived_text: string | null;
  kind: string | null;
  reply_to: string | null;
  thread_id: string | null;
  attachments: unknown;
  offset_ms: number | null;
  duration_ms: number | null;
  edited_at: string | null;
  deleted_at: string | null;
  /** Sensitive at the source (`raw.withheld`): its content was never kept. */
  withheld: boolean;
  /**
   * Where the author's picture was last stored in the org's `home` volume.
   * The file may be gone since, and not every reader may have it.
   */
  author_avatar_path: string | null;
  /** An issue's card (`kind: "issue"`, a native Jira source); null otherwise. */
  issue: ChannelIssue | null;
}

/** What an issue's root message shows on its card, read from its `raw`. */
export interface ChannelIssue {
  key: string;
  url: string | null;
  status: string | null;
  /** Jira's status category key: `new`, `indeterminate` or `done`. */
  status_category: string | null;
  assignee: { id: string; name: string | null } | null;
  issue_type: string | null;
  priority: string | null;
}

const IssueRaw = z.object({
  key: z.string(),
  url: z.string().nullish(),
  status: z.string().nullish(),
  statusCategory: z.string().nullish(),
  assignee: z
    .object({ accountId: z.string(), displayName: z.string().nullish() })
    .nullish(),
  issuetype: z.string().nullish(),
  priority: z.string().nullish(),
});

function issueOf(kind: string | null, raw: unknown): ChannelIssue | null {
  if (kind !== "issue") return null;
  const parsed = IssueRaw.safeParse(raw);
  if (!parsed.success) return null;
  const r = parsed.data;
  return {
    key: r.key,
    // The card links it: only a web address, never another scheme.
    url: r.url && /^https?:\/\//i.test(r.url) ? r.url : null,
    status: r.status ?? null,
    status_category: r.statusCategory ?? null,
    assignee: r.assignee
      ? { id: r.assignee.accountId, name: r.assignee.displayName ?? null }
      : null,
    issue_type: r.issuetype ?? null,
    priority: r.priority ?? null,
  };
}

/** A message in the feed, with the conversation and source it was said in. */
export interface ChannelFeedMessage extends ChannelMessage {
  conversation_title: string | null;
  conversation_kind: string;
  source: string;
}

/** What a reply hangs from: its thread's first message, or the one replied to. */
export interface ChannelThreadContext {
  relation: "thread" | "reply";
  id: string;
  ts: string;
  author_name: string | null;
  /** Null when withheld at the source or deleted. */
  text: string | null;
  truncated: boolean;
  withheld: boolean;
}

export const CHANNEL_TOKEN_PREFIX = "chit_";

/**
 * Sources Studio reads and acts on itself, with no worker and no hub: their
 * connections are created by Studio code from a credential the org saved,
 * and never take an ingestion token.
 */
export const NATIVE_SOURCES = ["jira", "chat"] as const;

export type NativeSource = (typeof NATIVE_SOURCES)[number];

export const isNativeSource = (source: string): source is NativeSource =>
  (NATIVE_SOURCES as readonly string[]).includes(source);

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

function newToken(): { token: string; hash: string } {
  const token = `${CHANNEL_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  return { token, hash: hashToken(token) };
}

/** Keyset cursors are opaque to callers. */
const encodeCursor = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString()),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ConversationCursor = z.object({
  at: z.string().nullable(),
  c: z.string(),
  e: z.string(),
});

/** The cursor that continues a conversation list after `last`. */
export const conversationCursorAfter = (last: {
  connection_id: string;
  id: string;
  last_message_at: string | null;
}): string =>
  encodeCursor({ at: last.last_message_at, c: last.connection_id, e: last.id });
const MessageCursor = z.object({ ts: z.string(), e: z.string() });

const json = (value: unknown) =>
  value === undefined ? null : JSON.stringify(value);

/** Last occurrence wins: one INSERT … ON CONFLICT can't touch a key twice. */
function lastByKey<T>(items: T[], key: (item: T) => string): T[] {
  const map = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    map.delete(k);
    map.set(k, item);
  }
  return [...map.values()];
}

/** In an upsert: the incoming value, or the stored one when none came. */
const keep = (table: string, column: string) =>
  sql<never>`coalesce(excluded.${sql.ref(column)}, ${sql.ref(`${table}.${column}`)})`;

/**
 * A message marked `raw: { withheld: true }` (sensitive at the source) clears
 * its content: an omitted field can't, since omitted keeps what was stored.
 */
const WITHHELD_RAW = sql`'{"withheld": true}'::jsonb`;

/** Message `m` has attachments. */
const HAS_FILES = sql<boolean>`coalesce(m.attachments @> '[{}]'::jsonb, false)`;

/**
 * Who a message is addressed to, as its senders say. Each connection speaks
 * for its own account: its `true` claims the message, its `false` clears only
 * its own claim, and a claim stays while another connection holds it. Its
 * mentions are taken from the claimer, or anyone while none claims, and
 * dropped with the content of a withheld message.
 */
const addressedBy = (connectionId: string) => {
  const keepStored = sql`excluded.addressed IS NULL OR (messages.addressed_connection_id IS NOT NULL
    AND messages.addressed_connection_id <> ${connectionId})`;
  return {
    // A copy that says nothing (the hub's) can be stored, and offered,
    // before the worker's copy that says the message is addressed: that
    // first claim offers it again. Only over a message nobody had said
    // anything of (a `false` turned `true`, an edit adding a mention, is not
    // offered again), and only from a copy no later than the stored one, so
    // a late copy can't make an old message young for the age gate. A
    // trigger the first offer already started (a shared 1:1 chat counts a
    // message nobody claimed as addressed) takes it once: claimTriggerFire.
    //
    // So is a message this connection claimed, by the first copy that says
    // what it replies to: the WhatsApp worker's hand-over leaves that out,
    // and stored first it would hide a tap on a permission request
    // (`permission-requests/grant-tap.ts`).
    offered_at: sql<never>`CASE WHEN excluded.ts <= messages.ts + interval '1 minute' AND (
        (NOT (${keepStored}) AND excluded.addressed IS TRUE AND messages.addressed IS NULL)
        OR (messages.addressed_connection_id = ${connectionId} AND excluded.addressed IS NOT FALSE
          AND messages.reply_to IS NULL AND excluded.reply_to IS NOT NULL))
      THEN NULL ELSE messages.offered_at END`,
    addressed: sql<never>`CASE WHEN ${keepStored} THEN messages.addressed ELSE excluded.addressed END`,
    addressed_connection_id: sql<never>`CASE WHEN ${keepStored}
      THEN messages.addressed_connection_id ELSE excluded.addressed_connection_id END`,
    mentions: sql<never>`CASE
      WHEN coalesce(excluded.raw, messages.raw) @> ${WITHHELD_RAW} THEN NULL
      WHEN excluded.mentions IS NULL OR (messages.addressed_connection_id IS NOT NULL
        AND messages.addressed_connection_id <> ${connectionId}) THEN messages.mentions
      ELSE excluded.mentions END`,
  };
};

const keepUnlessWithheld = (column: string) =>
  sql<never>`case when excluded.raw @> '{"withheld": true}'::jsonb then null else ${keep("messages", column)} end`;

/**
 * A message's incoming attachments over the stored ones. A copy of the
 * message that doesn't know where its files are (the hub's) must not undo
 * what a worker stored: an attachment that names neither `path` nor `media`
 * takes both from the stored one at its position, when that is the same file
 * (same `name` and `type`). So does one that comes `pending` with no `path`
 * over a stored one with `media`: a source re-sending the file it sent
 * before (Jira's re-read) doesn't know whether Studio copied it, left it at
 * the source, or how many tries it took. Anything else replaces the stored
 * list as given, and a withheld or deleted message keeps nothing.
 */
const mergedAttachments = sql<never>`case
  when excluded.raw @> '{"withheld": true}'::jsonb then null
  when excluded.attachments is null then messages.attachments
  when messages.deleted_at is not null
    or jsonb_typeof(excluded.attachments) <> 'array'
    or jsonb_typeof(messages.attachments) is distinct from 'array'
    then excluded.attachments
  else coalesce((
    select jsonb_agg(
      case
        when jsonb_typeof(incoming.value) = 'object'
          and jsonb_typeof(stored.value) = 'object'
          and not incoming.value ? 'path'
          and incoming.value ->> 'name' is not distinct from stored.value ->> 'name'
          and incoming.value ->> 'type' is not distinct from stored.value ->> 'type'
          and (
            (stored.value ? 'path' and not incoming.value ? 'media')
            or (incoming.value #>> '{media,status}' = 'pending'
              and stored.value ? 'media')
          )
        then incoming.value
          || case when stored.value ? 'path'
            then jsonb_build_object('path', stored.value -> 'path')
            else '{}'::jsonb end
          || case when stored.value ? 'media'
            then jsonb_build_object('media', stored.value -> 'media')
            else '{}'::jsonb end
        else incoming.value
      end
      order by incoming.position)
    from jsonb_array_elements(excluded.attachments)
      with ordinality as incoming(value, position)
    left join jsonb_array_elements(messages.attachments)
      with ordinality as stored(value, position)
      on stored.position = incoming.position
  ), excluded.attachments)
end`;

/** Conversation `c` carries one of these label values. */
function hasLabel(
  c: string,
  valueIds: string[],
  only = sql<boolean>`true`,
): RawBuilder<boolean> {
  if (valueIds.length === 0) return sql<boolean>`false`;
  return sql<boolean>`exists (
    select 1 from channels.conversation_labels l
    where l.connection_id = ${sql.ref(`${c}.connection_id`)}
      and l.conversation_id = ${sql.ref(`${c}.external_id`)}
      and l.label_value_id in (${sql.join(valueIds)})
      and ${only})`;
}

/**
 * Label `l` shares its external conversation `c`: any does, unless only a
 * label rule made it external; then just the labels a rule gives.
 */
const sharesThrough = sql<boolean>`(c.visibility_source is distinct from 'rule'
  or l.rule_state is not null)`;

/**
 * What conversation `c` must satisfy to be read: inside the share key's
 * scope (external, one of its labels) and, when asked, one of `labelValueIds`.
 */
function conversationFilters(
  c: string,
  scope: ChannelReadScope | null,
  labelValueIds?: string[],
): RawBuilder<boolean>[] {
  const filters: RawBuilder<boolean>[] = [];
  if (scope) {
    filters.push(sql<boolean>`${sql.ref(`${c}.visibility`)} = 'external'`);
    filters.push(sql<boolean>`${sql.ref(`${c}.deleted_at`)} is null`);
    filters.push(hasLabel(c, scope.labelValueIds, sharesThrough));
  }
  if (labelValueIds?.length) filters.push(hasLabel(c, labelValueIds));
  return filters;
}

/** Message `m` belongs to a conversation that passes `filters` (alias `c`). */
function messageFilter(
  m: string,
  filters: RawBuilder<boolean>[],
): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from channels.conversations c
    where c.connection_id = ${sql.ref(`${m}.connection_id`)}
      and c.external_id = ${sql.ref(`${m}.conversation_id`)}
      and ${sql.join(filters, sql` and `)})`;
}

const pairKey = (l: ChannelLabelInput) => `${l.key}\u0000${l.value}`;

export interface ChannelConnectionDetail {
  connection: ChannelConnection;
  counts: { conversations: number; messages: number; people: number };
  last_event_at: string | null;
  sync: {
    linked_at: string | null;
    source_cursor_at: string | null;
    last_error: string | null;
  };
}

/** A connection as a deployment admin sees it when linking it to the hub. */
export interface ChannelAdminConnection {
  id: string;
  source: string;
  external_id: string;
  name: string | null;
  last_event_at: string | null;
  linked_at: string | null;
  linked_by: string | null;
  synced_at: string | null;
  last_error: string | null;
}

/**
 * One conversation's labels as the source has them now. Its visibility is
 * not here: Studio owns that.
 */
export interface ChannelConversationRules {
  id: string;
  labels: ChannelLabelInput[];
}

/**
 * What Studio knows of a person's picture (`people.raw.avatar`): the file's
 * path in the org's `home` volume while one is stored (or, for a picture a
 * worker uploads itself, where it goes), and when to look again.
 */
export interface ChannelAvatarState {
  path?: string;
  next_check_at: string;
}

const AvatarStateSchema = z.object({
  path: z.string().optional(),
  next_check_at: z.string(),
});

/** A connection as the hub forwarder sees it: where it is in the hub. */
export interface ChannelSourceSync {
  id: string;
  organizationId: string;
  source: string;
  externalId: string;
  cursor: { at: string; id: string } | null;
}

/**
 * What a tick fires of the follow-ups due: every one-off one, and one
 * recurring one. The recurring ones share an hour (every morning at 9:00),
 * and past about ten sandboxes working at once theirs lose the network
 * mid-run, so the run ends with nothing sent. The rest stay due for the next
 * ticks; the minute picks which, so one that keeps failing doesn't hold the
 * others back.
 * ponytail: N mornings take N minutes; fire more per tick once the sandbox
 * provider takes more at a time.
 */
export function paceFollowUps<T extends Pick<DueFollowUp, "cron">>(
  due: T[],
  tick: Date,
): T[] {
  const recurring = due.filter((f) => f.cron);
  const turn = Math.floor(tick.getTime() / 60_000) % (recurring.length || 1);
  return [...due.filter((f) => !f.cron), ...recurring.slice(turn, turn + 1)];
}

/** A follow-up whose time has come (`dueFollowUps`). */
export interface DueFollowUp {
  id: string;
  organizationId: string;
  automationId: string;
  /** Who scheduled it: the turn reads the conversation as them. */
  createdBy: string;
  connectionId: string;
  conversationId: string;
  /** ISO time it was due. */
  fireAt: string;
  /** A recurring one's schedule (cron, UTC); null: once. */
  cron: string | null;
}

export class ChannelsStorage {
  constructor(private readonly db: Kysely<Database>) {}

  /** A new connection and its token; the plaintext is never stored. */
  async createConnection(input: {
    organizationId: string;
    source: string;
    externalId: string;
    name?: string;
    kind?: string;
    createdBy?: string | null;
  }): Promise<{ connection: ChannelConnection; token: string } | null> {
    const { token, hash } = newToken();
    const row = await this.db
      .insertInto("channels.connections")
      .values({
        id: generatePrefixedId("chan"),
        organization_id: input.organizationId,
        source: input.source,
        external_id: input.externalId,
        name: input.name ?? null,
        kind: input.kind ?? null,
        token_hash: hash,
        created_by: input.createdBy ?? null,
      })
      .onConflict((oc) =>
        oc.columns(["organization_id", "source", "external_id"]).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    return row ? { connection: connectionOf(row), token } : null;
  }

  /**
   * A connection that reads another organization's connection through a share
   * key (`encryptedKey`, already encrypted). It gets a token hash nobody holds
   * the token of, so nothing can be ingested into it. Null when this key is
   * already connected to that origin here.
   */
  async createVirtualConnection(input: {
    organizationId: string;
    source: string;
    externalId: string;
    name?: string;
    createdBy?: string | null;
    encryptedKey: string;
    originId: string;
  }): Promise<ChannelConnection | null> {
    const row = await this.db
      .insertInto("channels.connections")
      .values({
        id: generatePrefixedId("chan"),
        organization_id: input.organizationId,
        source: input.source,
        external_id: input.externalId,
        name: input.name ?? null,
        kind: null,
        token_hash: newToken().hash,
        created_by: input.createdBy ?? null,
        virtual_key: input.encryptedKey,
        virtual_origin_id: input.originId,
      })
      .onConflict((oc) =>
        oc.columns(["organization_id", "source", "external_id"]).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    return row ? connectionOf(row) : null;
  }

  /**
   * The org's connection to a native source's account, created linked: the
   * credential behind it is the org's own, so no deployment admin vouches
   * for it. Its token hash is one nobody holds the token of. Its account's
   * kind is `bot`, a shared account (`personalAccount`): nobody's own login,
   * so no action is kept to whoever saved the credential. Returns the
   * existing connection when the org already has one to that account.
   * `createdBy` is who saved the credential, kept only while they exist.
   */
  async createNativeConnection(
    organizationId: string,
    input: {
      source: NativeSource;
      externalId: string;
      name: string;
      kind: string;
      createdBy: string | null;
    },
  ): Promise<ChannelConnection> {
    const inserted = await this.db
      .insertInto("channels.connections")
      .values({
        id: generatePrefixedId("chan"),
        organization_id: organizationId,
        source: input.source,
        external_id: input.externalId,
        name: input.name,
        kind: input.kind,
        token_hash: newToken().hash,
        created_by: sql<
          string | null
        >`(select id from "user" where id = ${input.createdBy})`,
        // Same statement time as created_at: linked from the start.
        created_at: sql`now()`,
        source_linked_at: sql`now()`,
        source_linked_by: input.createdBy,
        source_kind: "bot",
      })
      .onConflict((oc) =>
        oc.columns(["organization_id", "source", "external_id"]).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (inserted) return connectionOf(inserted);
    const row = await this.db
      .selectFrom("channels.connections")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("source", "=", input.source)
      .where("external_id", "=", input.externalId)
      .executeTakeFirstOrThrow();
    return connectionOf(row);
  }

  /**
   * A connection's conversations and what the source keeps on each (`raw`),
   * for a native source to read back where an item goes.
   */
  async listConversationRaws(
    organizationId: string,
    connectionId: string,
    opts: { deleted?: boolean } = {},
  ): Promise<
    { id: string; raw: Record<string, unknown> | null; deleted: boolean }[]
  > {
    let q = this.db
      .selectFrom("channels.conversations")
      .select(["external_id", "raw", "deleted_at"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId);
    if (!opts.deleted) q = q.where("deleted_at", "is", null);
    const rows = await q.orderBy("external_id").execute();
    return rows.map((r) => ({
      id: r.external_id,
      raw: (r.raw as Record<string, unknown> | null) ?? null,
      deleted: r.deleted_at !== null,
    }));
  }

  /**
   * Soft-deletes a connection's conversations (`deleted`), keeping their
   * messages, or brings them back. Returns the ids that changed.
   */
  async setConversationsDeleted(
    organizationId: string,
    connectionId: string,
    conversationIds: string[],
    deleted: boolean,
  ): Promise<string[]> {
    if (conversationIds.length === 0) return [];
    const rows = await this.db
      .updateTable("channels.conversations")
      .set({ deleted_at: deleted ? sql`now()` : null, updated_at: sql`now()` })
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "in", conversationIds)
      .where("deleted_at", deleted ? "is" : "is not", null)
      .returning("external_id")
      .execute();
    return rows.map((r) => r.external_id);
  }

  /**
   * Merges `patch` into a conversation's `raw.cursor`, where a native source
   * keeps how far it has read. `at` only moves forward.
   */
  async mergeConversationCursor(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    patch: Record<string, unknown> & { at?: string },
  ): Promise<void> {
    const cursor = sql`coalesce(conversations.raw -> 'cursor', '{}'::jsonb)`;
    const at =
      patch.at === undefined
        ? sql`'{}'::jsonb`
        : sql`jsonb_build_object('at', greatest(${cursor} ->> 'at', ${patch.at}::text))`;
    await this.db
      .updateTable("channels.conversations")
      .set({
        raw: sql`coalesce(conversations.raw, '{}'::jsonb) || jsonb_build_object('cursor', ${cursor} || ${JSON.stringify(patch)}::jsonb || ${at})`,
      })
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", conversationId)
      .execute();
  }

  /**
   * A connection's messages not deleted, in `conversationIds`, by thread or
   * by id: what a native source deletes when an item leaves.
   */
  async findMessages(
    organizationId: string,
    connectionId: string,
    conversationIds: string[],
    by: { threadId: string } | { threadIds: string[] } | { id: string },
  ): Promise<
    { conversationId: string; id: string; threadId: string | null }[]
  > {
    if (conversationIds.length === 0) return [];
    if ("threadIds" in by && by.threadIds.length === 0) return [];
    let q = this.db
      .selectFrom("channels.messages")
      .select(["conversation_id", "external_id", "thread_id"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "in", conversationIds)
      .where("deleted_at", "is", null);
    q =
      "threadId" in by
        ? q.where("thread_id", "=", by.threadId)
        : "threadIds" in by
          ? q.where("thread_id", "in", by.threadIds)
          : q.where("external_id", "=", by.id);
    const rows = await q
      .orderBy("conversation_id")
      .orderBy("external_id")
      .execute();
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      id: r.external_id,
      threadId: r.thread_id,
    }));
  }

  /**
   * When each of `ids` in a connection's conversation was last written,
   * deleted ones included: what a native source compares a read with, so an
   * older read doesn't land over a newer one.
   */
  async messageWrittenAt(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    ids: string[],
  ): Promise<Map<string, Date>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("channels.messages")
      .select(["external_id", "updated_at"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("external_id", "in", ids)
      .execute();
    return new Map(
      rows.map((r) => [r.external_id, new Date(r.updated_at as Date | string)]),
    );
  }

  /**
   * A conversation's thread roots not deleted (a message whose id is its
   * thread's) with an id starting with `prefix`, last written before
   * `writtenBefore`.
   */
  async listThreadRoots(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    prefix: string,
    writtenBefore: Date,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("channels.messages")
      .select("external_id")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("deleted_at", "is", null)
      .whereRef("thread_id", "=", "external_id")
      .where(sql<boolean>`starts_with(external_id, ${prefix})`)
      .where("updated_at", "<", writtenBefore)
      .orderBy("external_id")
      .execute();
    return rows.map((r) => r.external_id);
  }

  /**
   * Messages of a conversation, not deleted, with an attachment whose file
   * is still `pending`: what Studio copies for a native source.
   */
  async listPendingMediaMessages(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("channels.messages")
      .select("external_id")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("deleted_at", "is", null)
      .where(
        sql<boolean>`jsonb_typeof(attachments) = 'array' and attachments @> '[{"media": {"status": "pending"}}]'::jsonb`,
      )
      .orderBy("external_id")
      .limit(limit)
      .execute();
    return rows.map((r) => r.external_id);
  }

  /** The stored attachments of messages of one conversation, not deleted. */
  async listMessageAttachments(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    ids: string[],
  ): Promise<{ id: string; attachments: ChannelAttachment[] }[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .selectFrom("channels.messages")
      .select(["external_id", "attachments"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("external_id", "in", ids)
      .where("deleted_at", "is", null)
      .orderBy("external_id")
      .execute();
    return rows.map((r) => ({
      id: r.external_id,
      attachments: Array.isArray(r.attachments)
        ? (r.attachments as ChannelAttachment[])
        : [],
    }));
  }

  /**
   * Those of `ids` with attachments, neither deleted nor withheld. A virtual
   * connection's are its origin's: whether the caller may tell them to
   * anyone is not checked here (`eventReadSource`).
   */
  async messagesWithFiles(
    connectionId: string,
    conversationId: string,
    ids: string[],
  ): Promise<MessageWithFiles[]> {
    if (ids.length === 0) return [];
    const { rows } = await sql<{
      external_id: string;
      text: string | null;
      derived_text: string | null;
      live: boolean;
      attachments: ChannelAttachment[];
      stored: Record<string, number> | null;
    }>`
      SELECT m.external_id, m.text, m.derived_text,
        m.observed_at IS NOT NULL AS live, m.attachments,
        (SELECT jsonb_object_agg(e.path, e.size) FROM org_fs_entry e
          WHERE e.organization_id = m.organization_id AND e.volume = 'home'
            AND e.kind = 'file' AND e.deleted_at IS NULL
            AND e.path IN (SELECT a.value ->> 'path'
              FROM jsonb_array_elements(m.attachments) a)) AS stored
      FROM channels.connections c
      JOIN channels.messages m
        ON m.connection_id = coalesce(c.virtual_origin_id, c.id)
      WHERE c.id = ${connectionId} AND m.conversation_id = ${conversationId}
        AND m.external_id = any(${ids}::text[])
        AND m.deleted_at IS NULL
        AND NOT coalesce(m.raw @> ${WITHHELD_RAW}, false)
        AND ${HAS_FILES}
    `.execute(this.db);
    return rows.map((r) => ({
      id: r.external_id,
      text: r.text,
      derivedText: r.derived_text,
      live: r.live,
      attachments: r.attachments,
      stored: r.stored ?? {},
    }));
  }

  /** The messages said after `since` that those of `ids` reply to. */
  async repliedTo(
    connectionId: string,
    conversationId: string,
    ids: string[],
    since: Date,
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const { rows } = await sql<{ external_id: string }>`
      SELECT q.external_id
      FROM channels.connections c
      JOIN channels.messages m
        ON m.connection_id = coalesce(c.virtual_origin_id, c.id)
      JOIN channels.messages q
        ON q.connection_id = m.connection_id
        AND q.conversation_id = m.conversation_id
        AND q.external_id = m.reply_to
      WHERE c.id = ${connectionId} AND m.conversation_id = ${conversationId}
        AND m.external_id = any(${ids}::text[]) AND q.ts > ${since}
    `.execute(this.db);
    return rows.map((r) => r.external_id);
  }

  /**
   * The folders that hold copies of these messages' files in the
   * organizations their channel is shared with (`sharedMediaDir`). `dirs`:
   * `<conversation>/<message>`, as their paths name them. The connection that
   * tells of a message may not be the one holding its conversation, so the
   * shares of all its organization's connections to that source count.
   */
  async sharedMediaDirs(
    connectionId: string,
    dirs: string[],
  ): Promise<{ organizationId: string; path: string }[]> {
    if (dirs.length === 0) return [];
    const { rows } = await sql<{ organization_id: string; path: string }>`
      SELECT e.organization_id, e.path
      FROM channels.connections c
      JOIN channels.connections o
        ON o.organization_id = c.organization_id AND o.source = c.source
      JOIN channels.connections v ON v.virtual_origin_id = o.id
      CROSS JOIN unnest(${dirs}::text[]) AS d(dir)
      JOIN org_fs_entry e
        ON e.organization_id = v.organization_id AND e.volume = 'home'
        AND e.path = 'channels/shared/' || v.id || '/' || d.dir
        AND e.kind = 'dir' AND e.deleted_at IS NULL
      WHERE c.id = ${connectionId}
    `.execute(this.db);
    return rows.map((r) => ({
      organizationId: r.organization_id,
      path: r.path,
    }));
  }

  /**
   * Replaces the attachments of a message not deleted, as Studio settled
   * their files. False when the message is gone.
   */
  async setMessageAttachments(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    id: string,
    attachments: ChannelAttachment[],
  ): Promise<boolean> {
    const res = await this.db
      .updateTable("channels.messages")
      .set({
        attachments: JSON.stringify(
          z.array(AttachmentSchema).parse(attachments),
        ),
        updated_at: sql`now()`,
      })
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("external_id", "=", id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0;
  }

  /**
   * What a native source kept on one message not deleted (`raw`): what an
   * action reads back of an item, such as a Jira issue's key.
   */
  async messageRaw(
    organizationId: string,
    connectionId: string,
    conversationId: string,
    messageId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.db
      .selectFrom("channels.messages")
      .select("raw")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", conversationId)
      .where("external_id", "=", messageId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return (row?.raw as Record<string, unknown> | null | undefined) ?? null;
  }

  /** An org's virtual connections (one, when `connectionId` is given). */
  async listVirtualConnections(
    organizationId: string,
    connectionId?: string,
  ): Promise<ChannelVirtualConnection[]> {
    let q = this.db
      .selectFrom("channels.connections")
      .select(["id", "source", "virtual_key", "virtual_origin_id"])
      .where("organization_id", "=", organizationId)
      .where("virtual_origin_id", "is not", null);
    if (connectionId) q = q.where("id", "=", connectionId);
    const rows = await q.orderBy("id").execute();
    return rows.flatMap((r) =>
      r.virtual_key && r.virtual_origin_id
        ? [
            {
              id: r.id,
              source: r.source,
              encryptedKey: r.virtual_key,
              originId: r.virtual_origin_id,
            },
          ]
        : [],
    );
  }

  /** The virtual connections, in any organization, over these connections. */
  async virtualConnectionsOver(
    originIds: string[],
  ): Promise<(ChannelVirtualConnection & { organizationId: string })[]> {
    if (originIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("channels.connections")
      .select([
        "id",
        "organization_id",
        "source",
        "virtual_key",
        "virtual_origin_id",
      ])
      .where("virtual_origin_id", "in", originIds)
      .orderBy("id")
      .execute();
    return rows.flatMap((r) =>
      r.virtual_key && r.virtual_origin_id
        ? [
            {
              id: r.id,
              organizationId: r.organization_id,
              source: r.source,
              encryptedKey: r.virtual_key,
              originId: r.virtual_origin_id,
            },
          ]
        : [],
    );
  }

  /**
   * The label values on these conversations of the org, keyed by
   * `<connection>\0<conversation>`, for those a share key could read
   * (external, not deleted, labeled).
   */
  async externalConversationLabels(
    organizationId: string,
    conversations: { connectionId: string; conversationId: string }[],
  ): Promise<Map<string, Set<string>>> {
    const found = new Map<string, Set<string>>();
    if (conversations.length === 0) return found;
    const pairs = sql.join(
      conversations.map(
        (c) => sql`(${c.connectionId}::text, ${c.conversationId}::text)`,
      ),
    );
    const { rows } = await sql<{
      connection_id: string;
      conversation_id: string;
      label_value_id: string;
    }>`
      SELECT l.connection_id, l.conversation_id, l.label_value_id
      FROM channels.conversation_labels l
      JOIN channels.conversations c
        ON c.connection_id = l.connection_id
        AND c.external_id = l.conversation_id
      WHERE c.organization_id = ${organizationId}
        AND c.visibility = 'external'
        AND ${sharesThrough}
        AND c.deleted_at IS NULL
        AND (l.connection_id, l.conversation_id) IN (${pairs})
    `.execute(this.db);
    for (const row of rows) {
      const key = `${row.connection_id}\u0000${row.conversation_id}`;
      const labels = found.get(key) ?? new Set<string>();
      labels.add(row.label_value_id);
      found.set(key, labels);
    }
    return found;
  }

  /**
   * Of these conversations, those that are an account's direct chat with
   * the number (labeled `channel-account`, `shareDmChannel`), each with the
   * organization the account is mapped to now (null: none).
   */
  async channelAccountChats(
    organizationId: string,
    conversations: { connectionId: string; conversationId: string }[],
  ): Promise<Map<string, string | null>> {
    const found = new Map<string, string | null>();
    if (conversations.length === 0) return found;
    const pairs = sql.join(
      conversations.map(
        (c) => sql`(${c.connectionId}::text, ${c.conversationId}::text)`,
      ),
    );
    const { rows } = await sql<{
      connection_id: string;
      conversation_id: string;
      mapped_to: string | null;
    }>`
      SELECT l.connection_id, l.conversation_id,
        ca.organization_id AS mapped_to
      FROM channels.conversation_labels l
      JOIN channels.label_values lv ON lv.id = l.label_value_id
      JOIN channels.label_keys k ON k.id = lv.key_id
        AND k.key = 'channel-account'
      LEFT JOIN channel_accounts ca
        ON ca.channel || ':' || ca.account_id = lv.value
      WHERE l.organization_id = ${organizationId}
        AND (l.connection_id, l.conversation_id) IN (${pairs})
    `.execute(this.db);
    for (const row of rows) {
      found.set(
        `${row.connection_id}\u0000${row.conversation_id}`,
        row.mapped_to,
      );
    }
    return found;
  }

  /**
   * The stored metadata of the API keys with these hashes, as Better Auth
   * keeps it. Read without verifying, so no use is recorded: only to rule
   * keys out before opening them.
   */
  async apiKeyMetadataByHash(hashes: string[]): Promise<Map<string, unknown>> {
    if (hashes.length === 0) return new Map();
    const { rows } = await sql<{ key: string; metadata: unknown }>`
      SELECT key, metadata FROM apikey WHERE key IN (${sql.join(hashes)})
    `.execute(this.db);
    return new Map(rows.map((r) => [r.key, r.metadata]));
  }

  /**
   * A new token for a connection; the old one stops working at once. A
   * virtual or native connection has none to rotate.
   */
  async rotateToken(
    organizationId: string,
    connectionId: string,
  ): Promise<string | null> {
    const { token, hash } = newToken();
    const res = await this.db
      .updateTable("channels.connections")
      .set({ token_hash: hash, updated_at: new Date() })
      .where("organization_id", "=", organizationId)
      .where("id", "=", connectionId)
      .where("virtual_origin_id", "is", null)
      .where("source", "not in", NATIVE_SOURCES)
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0 ? token : null;
  }

  /**
   * `rotateToken` for the channels service, which names the account and not
   * the connection: only one linked to that account in the hub.
   */
  async rotateLinkedToken(
    organizationId: string,
    source: string,
    externalId: string,
  ): Promise<string | null> {
    const { token, hash } = newToken();
    const res = await this.db
      .updateTable("channels.connections")
      .set({ token_hash: hash, updated_at: new Date() })
      .where("organization_id", "=", organizationId)
      .where("source", "=", source)
      .where("external_id", "=", externalId)
      .where("source_linked_at", "is not", null)
      .where("virtual_origin_id", "is", null)
      .where("source", "not in", NATIVE_SOURCES)
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0 ? token : null;
  }

  /** Under a share key, only connections with a conversation it may read. */
  async listConnections(
    organizationId: string,
    scope: ChannelReadScope | null = null,
  ): Promise<ChannelConnection[]> {
    let q = this.db
      .selectFrom("channels.connections as k")
      .selectAll("k")
      .where("k.organization_id", "=", organizationId);
    if (scope) {
      q = q.where(
        sql<boolean>`exists (select 1 from channels.conversations c
          where c.connection_id = k.id and ${sql.join(conversationFilters("c", scope), sql` and `)})`,
      );
    }
    const rows = await q.orderBy("k.created_at", "desc").execute();
    return rows.map(connectionOf);
  }

  /**
   * What an action through an org's connection runs on: the worker (`source`),
   * the account there (`externalId`), and whether a deployment admin linked
   * the two (`linked`). Only the link says the account is this org's: the
   * org's member wrote `external_id`, and holds the token that feeds
   * `last_event_at`. `kind` and `ownerEmail` are the account's as the hub
   * has them (null until the forwarder first copies them).
   */
  async actionTarget(
    organizationId: string,
    connectionId: string,
  ): Promise<{
    source: string;
    externalId: string;
    linked: boolean;
    kind: string | null;
    ownerEmail: string | null;
  } | null> {
    const row = await this.db
      .selectFrom("channels.connections")
      .select([
        "source",
        "external_id",
        "source_linked_at",
        "source_kind",
        "source_owner_email",
      ])
      .where("organization_id", "=", organizationId)
      .where("id", "=", connectionId)
      .executeTakeFirst();
    return row
      ? {
          source: row.source,
          externalId: row.external_id,
          linked: row.source_linked_at !== null,
          kind: row.source_kind,
          ownerEmail: row.source_owner_email,
        }
      : null;
  }

  /**
   * A connection found by its id alone, with its organization: for code
   * that runs outside any organization and is given the id by deployment
   * configuration, never by a caller.
   */
  async connectionById(connectionId: string): Promise<{
    id: string;
    organizationId: string;
    source: string;
    linked: boolean;
    virtual: boolean;
  } | null> {
    const row = await this.db
      .selectFrom("channels.connections")
      .select([
        "id",
        "organization_id",
        "source",
        "source_linked_at",
        "virtual_origin_id",
      ])
      .where("id", "=", connectionId)
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          organizationId: row.organization_id,
          source: row.source,
          linked: row.source_linked_at !== null,
          virtual: row.virtual_origin_id !== null,
        }
      : null;
  }

  /**
   * A connection's policy as stored (`connection_policies` and its entries;
   * null when it was never set), with what reading it needs: its
   * organization, source and account. Null when there is no such
   * connection.
   */
  async connectionPolicy(connectionId: string): Promise<{
    organizationId: string;
    source: string;
    externalId: string;
    name: string | null;
    virtual: boolean;
    policy: ConnectionPolicyRecord | null;
  } | null> {
    const row = await this.db
      .selectFrom("channels.connections as c")
      .leftJoin("channels.connection_policies as p", "p.connection_id", "c.id")
      .select([
        "c.organization_id",
        "c.source",
        "c.external_id",
        "c.name",
        "c.virtual_origin_id",
        "p.connection_id as policy_connection_id",
        "p.allow_scope",
        "p.addressed_only",
        "p.welcome_message",
      ])
      .where("c.id", "=", connectionId)
      .executeTakeFirst();
    if (!row) return null;
    let policy: ConnectionPolicyRecord | null = null;
    if (row.policy_connection_id !== null) {
      const entries = await this.db
        .selectFrom("channels.connection_policy_entries")
        .select(["list", "kind", "value"])
        .where("connection_id", "=", connectionId)
        .orderBy("id")
        .execute();
      const values = (list: "allow" | "block", kind: PolicyEntryKind) => {
        const found = entries
          .filter((e) => e.list === list && e.kind === kind)
          .map((e) => e.value);
        return found.length > 0 ? found : undefined;
      };
      const allow = {
        email_domains: values("allow", "email_domain"),
        phones: values("allow", "phone"),
        scope: row.allow_scope ?? undefined,
      };
      const block = {
        emails: values("block", "email"),
        email_domains: values("block", "email_domain"),
        phones: values("block", "phone"),
      };
      policy = {
        ...(allow.email_domains || allow.phones || allow.scope
          ? { allow }
          : {}),
        ...(row.addressed_only ? { addressed_only: true } : {}),
        ...(block.emails || block.email_domains || block.phones
          ? { block }
          : {}),
        ...(row.welcome_message
          ? { welcome_message: row.welcome_message }
          : {}),
      };
    }
    return {
      organizationId: row.organization_id,
      source: row.source,
      externalId: row.external_id,
      name: row.name,
      virtual: row.virtual_origin_id !== null,
      policy,
    };
  }

  /**
   * Replaces a connection's policy, its row and every entry, in one
   * transaction; the values are stored as given (the caller normalizes
   * them). False when the org has no such connection.
   */
  async setConnectionPolicy(
    organizationId: string,
    connectionId: string,
    policy: ConnectionPolicyRecord,
  ): Promise<boolean> {
    const entries: {
      list: "allow" | "block";
      kind: PolicyEntryKind;
      value: string;
    }[] = [
      ...(policy.allow?.email_domains ?? []).map((value) => ({
        list: "allow" as const,
        kind: "email_domain" as const,
        value,
      })),
      ...(policy.allow?.phones ?? []).map((value) => ({
        list: "allow" as const,
        kind: "phone" as const,
        value,
      })),
      ...(policy.block?.emails ?? []).map((value) => ({
        list: "block" as const,
        kind: "email" as const,
        value,
      })),
      ...(policy.block?.email_domains ?? []).map((value) => ({
        list: "block" as const,
        kind: "email_domain" as const,
        value,
      })),
      ...(policy.block?.phones ?? []).map((value) => ({
        list: "block" as const,
        kind: "phone" as const,
        value,
      })),
    ];
    return this.db.transaction().execute(async (trx) => {
      const connection = await trx
        .selectFrom("channels.connections")
        .select("id")
        .where("organization_id", "=", organizationId)
        .where("id", "=", connectionId)
        .forUpdate()
        .executeTakeFirst();
      if (!connection) return false;
      const fields = {
        allow_scope: policy.allow?.scope ?? null,
        addressed_only: policy.addressed_only === true,
        welcome_message: policy.welcome_message ?? null,
      };
      await trx
        .insertInto("channels.connection_policies")
        .values({ connection_id: connectionId, ...fields })
        .onConflict((oc) =>
          oc
            .column("connection_id")
            .doUpdateSet({ ...fields, updated_at: sql`now()` }),
        )
        .execute();
      await trx
        .deleteFrom("channels.connection_policy_entries")
        .where("connection_id", "=", connectionId)
        .execute();
      if (entries.length > 0) {
        await trx
          .insertInto("channels.connection_policy_entries")
          .values(entries.map((e) => ({ connection_id: connectionId, ...e })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
      return true;
    });
  }

  /** The kinds of these conversations of a connection, by their id. */
  async conversationKinds(
    organizationId: string,
    connectionId: string,
    conversationIds: string[],
  ): Promise<Map<string, string>> {
    if (conversationIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("channels.conversations")
      .select(["external_id", "kind"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "in", [...new Set(conversationIds)])
      .execute();
    return new Map(
      rows.flatMap((r) => (r.kind ? [[r.external_id, r.kind] as const] : [])),
    );
  }

  /**
   * Of these messages' conversations, the ones holding a message other than
   * these: a conversation outside it is one the connection hears from for
   * the first time.
   */
  async conversationsWithOtherMessages(
    organizationId: string,
    connectionId: string,
    messages: { conversationId: string; externalId: string }[],
  ): Promise<Set<string>> {
    if (messages.length === 0) return new Set();
    const rows = await this.db
      .selectFrom("channels.messages")
      .select("conversation_id")
      .distinct()
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "in", [
        ...new Set(messages.map((m) => m.conversationId)),
      ])
      .where(
        "external_id",
        "not in",
        messages.map((m) => m.externalId),
      )
      .execute();
    return new Set(rows.map((r) => r.conversation_id));
  }

  /**
   * A conversation the source hasn't sent yet, stored empty so it can be
   * labeled now. The source's first event for it fills it in (an upsert
   * keeps visibility and labels). One already stored is left as it is.
   */
  async ensureConversation(
    organizationId: string,
    connectionId: string,
    conversation: { id: string; kind: string; title?: string | null },
  ): Promise<void> {
    await this.db
      .insertInto("channels.conversations")
      .values({
        connection_id: connectionId,
        organization_id: organizationId,
        external_id: conversation.id,
        kind: conversation.kind,
        title: conversation.title ?? null,
      })
      .onConflict((oc) =>
        oc.columns(["connection_id", "external_id"]).doNothing(),
      )
      .execute();
  }

  /**
   * The org's member whose verified email is `email`: who a connection's
   * account belongs to, in Studio's terms. An unverified email names nobody,
   * so no one can claim an account by signing up with its owner's address.
   */
  async memberByEmail(
    organizationId: string,
    email: string,
  ): Promise<{ id: string; name: string | null; email: string } | null> {
    const row = await this.db
      .selectFrom("member")
      .innerJoin("user", "user.id", "member.userId")
      .select(["user.id", "user.name", "user.email"])
      .where("member.organizationId", "=", organizationId)
      .where(
        sql<boolean>`lower("user"."email") = ${email.trim().toLowerCase()}`,
      )
      // Postgres keeps it as a boolean, whatever the table type says.
      .where(sql<boolean>`"user"."emailVerified" is true`)
      .executeTakeFirst();
    return row
      ? { id: row.id, name: row.name || null, email: row.email }
      : null;
  }

  /**
   * Whether the org's connection holds this conversation and, when
   * `messageId` is given, the conversation holds that message. Under a share
   * key, only a conversation the key reads.
   */
  async holdsConversation(
    organizationId: string,
    target: {
      connectionId: string;
      conversationId: string;
      messageId?: string;
    },
    scope: ChannelReadScope | null,
  ): Promise<boolean> {
    let q = this.db
      .selectFrom("channels.conversations as c")
      .select("c.external_id")
      .where("c.organization_id", "=", organizationId)
      .where("c.connection_id", "=", target.connectionId)
      .where("c.external_id", "=", target.conversationId)
      .where("c.deleted_at", "is", null);
    for (const filter of conversationFilters("c", scope)) q = q.where(filter);
    if (target.messageId !== undefined) {
      q = q.where(
        sql<boolean>`exists (select 1 from channels.messages m
          where m.organization_id = c.organization_id
            and m.connection_id = c.connection_id
            and m.conversation_id = c.external_id
            and m.external_id = ${target.messageId})`,
      );
    }
    return (await q.executeTakeFirst()) !== undefined;
  }

  /**
   * The org's connections that hold one of these conversations and can act
   * (a deployment admin linked them; none added with a key), each
   * conversation named with its connection's source, since an id is only
   * unique inside one connection. Under a share key, only where the key
   * reads the conversation.
   */
  async connectionsHolding(
    organizationId: string,
    conversations: { source: string; conversationId: string }[],
    scope: ChannelReadScope | null,
  ): Promise<string[]> {
    if (conversations.length === 0) return [];
    let q = this.db
      .selectFrom("channels.conversations as c")
      .innerJoin("channels.connections as k", "k.id", "c.connection_id")
      .select("k.id")
      .distinct()
      .where("c.organization_id", "=", organizationId)
      .where("k.organization_id", "=", organizationId)
      .where("k.source_linked_at", "is not", null)
      .where("k.virtual_origin_id", "is", null)
      .where("c.deleted_at", "is", null)
      .where((eb) =>
        eb.or(
          conversations.map(({ source, conversationId }) =>
            eb.and([
              eb("k.source", "=", source),
              eb("c.external_id", "=", conversationId),
            ]),
          ),
        ),
      );
    for (const filter of conversationFilters("c", scope)) q = q.where(filter);
    const rows = await q.orderBy("k.id").execute();
    return rows.map((r) => r.id);
  }

  /**
   * Whether a message a share key reads holds this stored file: one of its
   * attachments, or its author's picture. The message is named by its key, so
   * the check never scans a connection.
   */
  async holdsFile(
    organizationId: string,
    target: {
      connectionId: string;
      conversationId: string;
      messageId: string;
      path: string;
    },
    scope: ChannelReadScope,
  ): Promise<boolean> {
    const attached = JSON.stringify([{ path: target.path }]);
    const row = await this.db
      .selectFrom("channels.messages as m")
      .select("m.external_id")
      .where("m.organization_id", "=", organizationId)
      .where("m.connection_id", "=", target.connectionId)
      .where("m.conversation_id", "=", target.conversationId)
      .where("m.external_id", "=", target.messageId)
      .where(messageFilter("m", conversationFilters("c", scope)))
      .where(
        sql<boolean>`((jsonb_typeof(m.attachments) = 'array'
            and m.attachments @> ${attached}::jsonb)
          or exists (select 1 from channels.people p
            where p.connection_id = m.connection_id
              and p.organization_id = m.organization_id
              and p.external_id = m.author_id
              and p.raw #>> '{avatar,path}' = ${target.path}))`,
      )
      .executeTakeFirst();
    return row !== undefined;
  }

  /** When a share key's conversations of a connection last had a message. */
  async lastActivity(
    organizationId: string,
    connectionId: string,
    scope: ChannelReadScope,
  ): Promise<string | null> {
    let q = this.db
      .selectFrom("channels.conversations as c")
      .select(sql<Date | null>`max(c.last_message_at)`.as("at"))
      .where("c.organization_id", "=", organizationId)
      .where("c.connection_id", "=", connectionId);
    for (const filter of conversationFilters("c", scope)) q = q.where(filter);
    return isoOrNull((await q.executeTakeFirst())?.at ?? null);
  }

  /**
   * A connection with what it holds and where its hub sync stands. Under a
   * share key the counts cover only what it may read (people = the authors
   * of those messages), and the sync state stays hidden.
   */
  async getConnection(
    organizationId: string,
    connectionId: string,
    scope: ChannelReadScope | null = null,
  ): Promise<ChannelConnectionDetail | null> {
    const counts = scope
      ? (() => {
          const conv = sql.join(conversationFilters("c", scope), sql` and `);
          const inScope = messageFilter("m", conversationFilters("c", scope));
          return [
            sql<number>`(SELECT count(*)::int FROM channels.conversations c WHERE c.connection_id = k.id AND ${conv})`.as(
              "conversation_count",
            ),
            sql<number>`(SELECT count(*)::int FROM channels.messages m WHERE m.connection_id = k.id AND ${inScope})`.as(
              "message_count",
            ),
            sql<number>`(SELECT count(DISTINCT m.author_id)::int FROM channels.messages m WHERE m.connection_id = k.id AND ${inScope})`.as(
              "person_count",
            ),
          ];
        })()
      : [
          sql<number>`(SELECT count(*)::int FROM channels.conversations WHERE connection_id = k.id)`.as(
            "conversation_count",
          ),
          sql<number>`(SELECT count(*)::int FROM channels.messages WHERE connection_id = k.id)`.as(
            "message_count",
          ),
          sql<number>`(SELECT count(*)::int FROM channels.people WHERE connection_id = k.id)`.as(
            "person_count",
          ),
        ];
    let q = this.db
      .selectFrom("channels.connections as k")
      .selectAll("k")
      .select(counts)
      .where("k.organization_id", "=", organizationId)
      .where("k.id", "=", connectionId);
    if (scope) {
      q = q.where(
        sql<boolean>`exists (select 1 from channels.conversations c
          where c.connection_id = k.id and ${sql.join(conversationFilters("c", scope), sql` and `)})`,
      );
    }
    const row = await q.executeTakeFirst();
    if (!row) return null;
    return {
      connection: connectionOf(row),
      counts: {
        conversations: row.conversation_count,
        messages: row.message_count,
        people: row.person_count,
      },
      last_event_at: isoOrNull(row.last_event_at),
      sync: scope
        ? { linked_at: null, source_cursor_at: null, last_error: null }
        : {
            linked_at: isoOrNull(row.source_linked_at),
            source_cursor_at: isoOrNull(row.source_cursor_at),
            last_error: row.source_error,
          },
    };
  }

  /**
   * The connections the hub forwarder copies into: only those a deployment
   * admin linked to the hub (never an org's own claim on an account id). A
   * native connection is linked too, but has nothing in the hub.
   */
  async listSourceSyncs(): Promise<ChannelSourceSync[]> {
    const rows = await this.db
      .selectFrom("channels.connections")
      .where("channels.connections.source_linked_at", "is not", null)
      .where("channels.connections.virtual_origin_id", "is", null)
      .where("channels.connections.source", "not in", NATIVE_SOURCES)
      .select([
        "channels.connections.id",
        "channels.connections.organization_id",
        "channels.connections.source",
        "channels.connections.external_id",
        // Microseconds kept: one hub transaction stamps all its rows with the
        // same mirrored_at, and a millisecond cursor would re-read them forever.
        sql<
          string | null
        >`to_char(channels.connections.source_cursor_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          "source_cursor_at",
        ),
        "channels.connections.source_cursor_id",
      ])
      .orderBy("channels.connections.id")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      source: r.source,
      externalId: r.external_id,
      cursor:
        r.source_cursor_at && r.source_cursor_id
          ? { at: r.source_cursor_at, id: r.source_cursor_id }
          : null,
    }));
  }

  /** A clean sync: the cursor moves (when given) and the last error clears. */
  async recordSourceSync(
    connectionId: string,
    cursor: { at: string; id: string | null } | null,
  ): Promise<void> {
    await this.db
      .updateTable("channels.connections")
      .set({
        ...(cursor
          ? { source_cursor_at: cursor.at, source_cursor_id: cursor.id }
          : {}),
        source_error: null,
        source_synced_at: new Date(),
      })
      .where("id", "=", connectionId)
      .execute();
  }

  /**
   * The account's kind and who connected it, as the hub has them. Written
   * only when they changed, so a tick that finds them the same writes nothing.
   */
  async recordSourceAccount(
    connectionId: string,
    account: { kind: string | null; ownerEmail: string | null },
  ): Promise<void> {
    await this.db
      .updateTable("channels.connections")
      .set({
        source_kind: account.kind,
        source_owner_email: account.ownerEmail,
      })
      .where("id", "=", connectionId)
      .where(
        sql<boolean>`(source_kind, source_owner_email) is distinct from (${account.kind}::text, ${account.ownerEmail}::text)`,
      )
      .execute();
  }

  async recordSourceError(connectionId: string, error: string): Promise<void> {
    await this.db
      .updateTable("channels.connections")
      .set({ source_error: error.slice(0, 1000) })
      .where("id", "=", connectionId)
      .execute();
  }

  /**
   * People of a connection whose picture is due a look: never looked at
   * first (the most recently seen ahead), then the longest overdue.
   */
  async listAvatarsDue(
    connectionId: string,
    limit: number,
    now: Date,
  ): Promise<{ externalId: string; avatar: ChannelAvatarState | null }[]> {
    const nextCheck = sql<string | null>`raw #>> '{avatar,next_check_at}'`;
    const rows = await this.db
      .selectFrom("channels.people")
      .select(["external_id", sql<unknown>`raw -> 'avatar'`.as("avatar")])
      .where("connection_id", "=", connectionId)
      .where(
        sql<boolean>`coalesce(${nextCheck}, '') <= ${now.toISOString()} collate "C"`,
      )
      .orderBy(sql`${nextCheck} collate "C" nulls first`)
      .orderBy("updated_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      externalId: r.external_id,
      avatar: AvatarStateSchema.safeParse(r.avatar).data ?? null,
    }));
  }

  /**
   * Where a native source said each person's picture is (`raw.avatarUrl`,
   * which ingestion writes), by person id.
   */
  async listPersonAvatarUrls(
    connectionId: string,
    ids: string[],
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("channels.people")
      .select([
        "external_id",
        sql<string | null>`raw ->> 'avatarUrl'`.as("url"),
      ])
      .where("connection_id", "=", connectionId)
      .where("external_id", "in", ids)
      .execute();
    return new Map(
      rows.flatMap((r) => (r.url ? [[r.external_id, r.url] as const] : [])),
    );
  }

  /**
   * The pictures a worker uploaded for people of a connection, by person id:
   * the same note `recordAvatar` keeps, in one statement.
   */
  async recordAvatarPaths(
    connectionId: string,
    paths: Map<string, string>,
    nextCheckAt: Date,
  ): Promise<void> {
    if (paths.size === 0) return;
    await sql`
      UPDATE channels.people AS p
      SET raw = coalesce(p.raw, '{}'::jsonb) || jsonb_build_object('avatar',
        jsonb_build_object('path', a.path, 'next_check_at', ${nextCheckAt.toISOString()}::text))
      FROM (VALUES ${sql.join(
        [...paths].map(([id, path]) => sql`(${id}, ${path})`),
      )}) AS a(external_id, path)
      WHERE p.connection_id = ${connectionId}
        AND p.external_id = a.external_id
    `.execute(this.db);
  }

  async recordAvatar(
    connectionId: string,
    externalId: string,
    avatar: ChannelAvatarState,
  ): Promise<void> {
    await this.db
      .updateTable("channels.people")
      .set({
        raw: sql<string>`coalesce(raw, '{}'::jsonb) || jsonb_build_object('avatar', ${JSON.stringify(avatar)}::jsonb)`,
      })
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", externalId)
      .execute();
  }

  /** An org's connections with their hub link, for the deployment admin. */
  async listAdminConnections(
    organizationId: string,
  ): Promise<ChannelAdminConnection[]> {
    const rows = await this.db
      .selectFrom("channels.connections")
      .select([
        "id",
        "source",
        "external_id",
        "name",
        "last_event_at",
        "source_linked_at",
        "source_linked_by",
        "source_synced_at",
        "source_error",
      ])
      .where("organization_id", "=", organizationId)
      // A virtual or native connection has nothing in the hub to link.
      .where("virtual_origin_id", "is", null)
      .where("source", "not in", NATIVE_SOURCES)
      .orderBy("created_at", "desc")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      source: r.source,
      external_id: r.external_id,
      name: r.name,
      last_event_at: isoOrNull(r.last_event_at),
      linked_at: isoOrNull(r.source_linked_at),
      linked_by: r.source_linked_by,
      synced_at: isoOrNull(r.source_synced_at),
      last_error: r.source_error,
    }));
  }

  /**
   * Link a connection to its account in the hub (`linkedBy` = who decided),
   * or unlink it (`null`). Unlinking stops the copy; what was copied stays.
   * An account belongs to one organization: linking it while another
   * organization's connection to the same account is linked answers `taken`.
   * A native connection is linked when created and stays so (`native`).
   */
  async setSourceLink(
    organizationId: string,
    connectionId: string,
    linkedBy: string | null,
  ): Promise<"done" | "not_found" | "taken" | "native"> {
    let q = this.db
      .updateTable("channels.connections as k")
      .set({
        source_linked_at: linkedBy ? new Date() : null,
        source_linked_by: linkedBy,
        updated_at: new Date(),
      })
      .where("k.organization_id", "=", organizationId)
      .where("k.id", "=", connectionId)
      // A virtual or native connection has nothing in the hub to link.
      .where("k.virtual_origin_id", "is", null)
      .where("k.source", "not in", NATIVE_SOURCES);
    if (linkedBy) {
      q = q.where(
        sql<boolean>`not exists (select 1 from channels.connections o
          where o.source = k.source and o.external_id = k.external_id
            and o.organization_id <> k.organization_id
            and o.source_linked_at is not null)`,
      );
    }
    const res = await q.executeTakeFirst();
    if (Number(res.numUpdatedRows) > 0) return "done";
    const exists = await this.db
      .selectFrom("channels.connections")
      .select("source")
      .where("organization_id", "=", organizationId)
      .where("id", "=", connectionId)
      .where("virtual_origin_id", "is", null)
      .executeTakeFirst();
    if (!exists) return "not_found";
    return isNativeSource(exists.source) ? "native" : "taken";
  }

  /** Deletes the connection, its own credentials and, by cascade, the rest. */
  async deleteConnection(
    organizationId: string,
    connectionId: string,
  ): Promise<boolean> {
    return inTransaction(this.db, async (trx) => {
      await unlinkCredentials(trx, { organizationId, connectionId });
      const res = await trx
        .deleteFrom("channels.connections")
        .where("organization_id", "=", organizationId)
        .where("id", "=", connectionId)
        .executeTakeFirst();
      return Number(res.numDeletedRows) > 0;
    });
  }

  /** The connection a token was issued for, with its organization, or null. */
  async connectionForToken(token: string): Promise<TokenConnection | null> {
    const row = await this.db
      .selectFrom("channels.connections as c")
      .innerJoin("organization as o", "o.id", "c.organization_id")
      .select([
        "c.id",
        "c.organization_id",
        "c.source",
        "c.external_id",
        "c.name",
        "c.kind",
        "o.slug as organization_slug",
        "o.name as organization_name",
        "o.metadata as organization_metadata",
      ])
      .where("c.token_hash", "=", hashToken(token))
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          organizationId: row.organization_id,
          source: row.source,
          externalId: row.external_id,
          name: row.name,
          kind: row.kind,
          organization: {
            id: row.organization_id,
            slug: row.organization_slug,
            name: row.organization_name,
            metadata: row.organization_metadata,
          },
        }
      : null;
  }

  /**
   * Messages stored but never offered (`offered_at`): their offer failed, or
   * the run stopped before it. Dated since `since`, last stored before
   * `before` (an offer may still be under way), not deleted nor withheld;
   * oldest first, at most `limit` and at most `perOrganization` of one
   * organization (one whose offers keep failing doesn't crowd out the
   * others), with their organization and source. Read by organization
   * (`messages_org_ts`).
   */
  async unofferedMessages(
    since: Date,
    before: Date,
    limit: number,
    perOrganization: number,
  ): Promise<(InsertedMessage & { organizationId: string; source: string })[]> {
    const { rows } = await sql<{
      organization_id: string;
      source: string;
      connection_id: string;
      conversation_id: string;
      external_id: string;
      ts: Date;
      thread_id: string | null;
      author_id: string | null;
      author_name: string | null;
      kind: string | null;
      text: string | null;
      reply_to: string | null;
      mentions: unknown;
      addressed: boolean | null;
      addressed_connection_id: string | null;
      has_files: boolean;
    }>`
      SELECT c.source, m.organization_id, m.connection_id, m.conversation_id,
        m.external_id, m.ts, m.thread_id, m.author_id, m.author_name, m.kind,
        coalesce(m.text, m.derived_text) AS text, m.reply_to, m.mentions,
        m.addressed, m.addressed_connection_id, ${HAS_FILES} AS has_files
      FROM (SELECT DISTINCT organization_id FROM channels.connections) o
      CROSS JOIN LATERAL (
        SELECT * FROM channels.messages m
        WHERE m.organization_id = o.organization_id AND m.ts >= ${since}
          AND m.offered_at IS NULL AND m.updated_at < ${before}
          AND m.deleted_at IS NULL
          AND NOT coalesce(m.raw @> ${WITHHELD_RAW}, false)
        ORDER BY m.ts, m.external_id
        LIMIT ${perOrganization}
      ) m
      JOIN channels.connections c ON c.id = m.connection_id
      ORDER BY m.ts, m.external_id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map((m) => ({
      organizationId: m.organization_id,
      source: m.source,
      connectionId: m.connection_id,
      conversationId: m.conversation_id,
      externalId: m.external_id,
      ts: new Date(m.ts),
      threadId: m.thread_id,
      authorId: m.author_id,
      authorName: m.author_name,
      kind: m.kind,
      text: m.text,
      replyTo: m.reply_to,
      mentions: Array.isArray(m.mentions)
        ? m.mentions.filter((x): x is string => typeof x === "string")
        : [],
      addressedConnectionId: m.addressed ? m.addressed_connection_id : null,
      hasFiles: m.has_files,
    }));
  }

  /** Record the messages as offered to the triggers: a later batch with
   *  them doesn't offer them again (`ingest`). */
  async markOffered(
    messages: {
      connectionId: string;
      conversationId: string;
      externalId: string;
    }[],
  ): Promise<void> {
    if (messages.length === 0) return;
    await this.db
      .updateTable("channels.messages")
      .set({ offered_at: sql<Date>`now()` })
      .where("offered_at", "is", null)
      .where((eb) =>
        eb.or(
          messages.map((m) =>
            eb.and([
              eb("connection_id", "=", m.connectionId),
              eb("conversation_id", "=", m.conversationId),
              eb("external_id", "=", m.externalId),
            ]),
          ),
        ),
      )
      .execute();
  }

  /**
   * Apply a batch of events in one transaction, one statement per kind of
   * row. Upserts are idempotent: an omitted (or null) field keeps what was
   * stored. A message whose conversation hasn't arrived gets a stub.
   *
   * A conversation another connection of the organization holds for the same
   * source moves here, or the batch is applied to it where it is: the rule
   * is in `channels-moves.ts`. Either way no event is dropped.
   *
   * Returns the batch's messages addressed to a connection's bot as stored
   * after it, upserts of ones already stored as addressed included
   * (`inserted: false`); never a deleted or withheld one. `inserted` holds
   * the ones never offered to the triggers (`offered_at`, set by
   * `markOffered`): stored now, or stored by a batch whose offer didn't
   * finish; one a first claim of being addressed offers again
   * (`addressedBy`); and every hand-over, whose offer answers it again.
   */
  async ingest(
    organizationId: string,
    connectionId: string,
    events: ChannelEvent[],
  ): Promise<IngestResult> {
    let moves = true;
    for (let attempt = 1; ; attempt++) {
      const state = { moving: false };
      try {
        return await this.applyBatch(organizationId, connectionId, events, {
          moves,
          onMoving: () => {
            state.moving = true;
          },
        });
      } catch (err) {
        if (attempt >= INGEST_ATTEMPTS) throw err;
        if (state.moving && isQueryCanceled(err)) {
          // The move ran out of time and rolled back whole: apply the batch
          // to the conversations where they are.
          moves = false;
        } else if (
          !(err instanceof ConversationCopiesChanged) &&
          !isDeadlock(err)
        ) {
          throw err;
        }
      }
    }
  }

  private async applyBatch(
    organizationId: string,
    connectionId: string,
    events: ChannelEvent[],
    opts: { moves: boolean; onMoving: () => void },
  ): Promise<IngestResult> {
    const conversations = lastByKey(
      events.flatMap((e) =>
        e.type === "conversation.upsert" ? [e.conversation] : [],
      ),
      (c) => c.id,
    );
    // The last event that says it, even when a later one leaves it out.
    const receiving = new Map(
      events.flatMap((e) =>
        e.type === "conversation.upsert" &&
        e.conversation.receiving !== undefined
          ? [[e.conversation.id, e.conversation.receiving] as const]
          : [],
      ),
    );
    // In id order, so concurrent batches take the rows in the same order.
    const people = lastByKey(
      events.flatMap((e) => (e.type === "person.upsert" ? [e.person] : [])),
      (p) => p.id,
    ).sort((a, b) => (a.id < b.id ? -1 : 1));
    const messages = lastByKey(
      events.flatMap((e) => (e.type === "message.upsert" ? [e.message] : [])),
      (m) => `${m.conversation_id}\u0000${m.id}`,
    );
    const deletes = lastByKey(
      events.flatMap((e) => (e.type === "message.delete" ? [e.message] : [])),
      (m) => `${m.conversation_id}\u0000${m.id}`,
    );
    const restored = messages.filter((m) => m.restore);
    const latest = new Map<string, Date>();
    for (const m of messages) {
      const prev = latest.get(m.conversation_id);
      if (!prev || m.ts > prev) latest.set(m.conversation_id, m.ts);
    }
    const now = new Date();
    const claims = new Set([
      ...conversations.map((c) => c.id),
      ...messages.map((m) => m.conversation_id),
    ]);
    const referenced = [
      ...new Set([...claims, ...deletes.map((d) => d.conversation_id)]),
    ];
    // An account that doesn't receive a conversation doesn't take it from the
    // connection that holds it.
    for (const [id, receives] of receiving) {
      if (!receives) claims.delete(id);
    }
    const kinds = new Map(
      conversations.flatMap((c) => (c.kind ? [[c.id, c.kind] as const] : [])),
    );

    return await this.db.transaction().execute(async (trx) => {
      const settled = await settleConversations(trx, {
        organizationId,
        connectionId,
        referenced,
        claims,
        kinds,
        now,
        ...opts,
      });
      /** A conversation's rows go under the connection that holds it. */
      const at = (conversationId: string) => ({
        connection_id: settled.homeOf(conversationId),
        organization_id: organizationId,
      });
      /** The batch's rows grouped by that connection. */
      const byHome = <T>(items: T[], idOf: (item: T) => string) => {
        const groups = new Map<string, T[]>();
        for (const item of items) {
          const home = settled.homeOf(idOf(item));
          groups.set(home, [...(groups.get(home) ?? []), item]);
        }
        return groups;
      };

      if (conversations.length) {
        const received = [...receiving.keys()].filter((id) =>
          receiving.get(id),
        );
        await trx
          .insertInto("channels.conversations")
          .values(
            conversations.map((c) => ({
              ...at(c.id),
              external_id: c.id,
              kind: c.kind ?? "unknown",
              title: c.title ?? null,
              parent_id: c.parent_id ?? null,
              space: c.space ?? null,
              started_at: c.started_at ?? null,
              last_message_at: c.last_message_at ?? null,
              not_receiving_since:
                receiving.get(c.id) === false &&
                settled.homeOf(c.id) === connectionId
                  ? now
                  : null,
              deleted_at: c.deleted_at ?? null,
              raw: json(c.raw),
              visibility: c.visibility,
              updated_at: now,
            })),
          )
          .onConflict((oc) =>
            oc.columns(["connection_id", "external_id"]).doUpdateSet({
              kind: sql<string>`case when excluded.kind = 'unknown' then conversations.kind else excluded.kind end`,
              title: keep("conversations", "title"),
              parent_id: keep("conversations", "parent_id"),
              space: keep("conversations", "space"),
              started_at: keep("conversations", "started_at"),
              last_message_at: sql<Date>`greatest(conversations.last_message_at, excluded.last_message_at)`,
              not_receiving_since: sql<never>`case when excluded.external_id = any(${received}::text[]) then null
                else coalesce(conversations.not_receiving_since, excluded.not_receiving_since) end`,
              deleted_at: keep("conversations", "deleted_at"),
              raw: keep("conversations", "raw"),
              updated_at: now,
            }),
          )
          .execute();

        // `visibility` is left out of the update above on purpose: a
        // source names it for a new conversation, and from then on it can't
        // set it. What it says of who takes part can still open the
        // conversation, through a label rule (`applyLabelRules`).
        for (const [home, held] of byHome(conversations, (c) => c.id)) {
          const labelled = new Map(
            held.flatMap((c) => (c.labels ? [[c.id, c.labels] as const] : [])),
          );
          await replaceIngestLabels(trx, organizationId, home, labelled);
        }
      }

      if (people.length) {
        await trx
          .insertInto("channels.people")
          .values(
            people.map((p) => ({
              connection_id: connectionId,
              organization_id: organizationId,
              external_id: p.id,
              name: p.name ?? null,
              email: p.email ?? null,
              phone: p.phone ?? null,
              raw: json(p.raw),
              updated_at: now,
            })),
          )
          .onConflict((oc) =>
            oc.columns(["connection_id", "external_id"]).doUpdateSet({
              name: keep("people", "name"),
              email: keep("people", "email"),
              phone: keep("people", "phone"),
              // `avatar` is Studio's own note (see `recordAvatar`): a new raw
              // neither drops it nor writes it.
              raw: sql<never>`case when excluded.raw is null then people.raw
                else (excluded.raw - 'avatar') || jsonb_strip_nulls(
                  jsonb_build_object('avatar', people.raw -> 'avatar')) end`,
              updated_at: now,
            }),
          )
          .execute();
      }

      let addressed: AddressedMessage[] = [];
      let inserted: InsertedMessage[] = [];
      if (messages.length) {
        const stored = await trx
          .insertInto("channels.messages")
          .values(
            messages.map((m) => ({
              ...at(m.conversation_id),
              conversation_id: m.conversation_id,
              external_id: m.id,
              author_id: m.author_id ?? null,
              author_name: m.author_name ?? null,
              ts: m.ts,
              text: m.text ?? null,
              derived_text: m.derived_text ?? null,
              kind: m.kind ?? null,
              reply_to: m.reply_to ?? null,
              thread_id: m.thread_id ?? null,
              attachments: json(m.attachments),
              offset_ms: m.offset_ms ?? null,
              duration_ms: m.duration_ms ?? null,
              edited_at: m.edited_at ?? null,
              raw: json(m.raw),
              updated_at: now,
              addressed: m.addressed ?? null,
              addressed_connection_id: m.addressed ? connectionId : null,
              mentions: m.raw?.withheld === true ? null : json(m.mentions),
              observed_at: m.observed_at ?? null,
            })),
          )
          .onConflict((oc) =>
            oc
              .columns(["connection_id", "conversation_id", "external_id"])
              .doUpdateSet({
                author_id: keep("messages", "author_id"),
                author_name: keep("messages", "author_name"),
                ts: sql<Date>`excluded.ts`,
                text: keepUnlessWithheld("text"),
                derived_text: keepUnlessWithheld("derived_text"),
                kind: keep("messages", "kind"),
                reply_to: keep("messages", "reply_to"),
                thread_id: keep("messages", "thread_id"),
                attachments: mergedAttachments,
                offset_ms: keep("messages", "offset_ms"),
                duration_ms: keep("messages", "duration_ms"),
                edited_at: keep("messages", "edited_at"),
                raw: keep("messages", "raw"),
                observed_at: keep("messages", "observed_at"),
                updated_at: now,
                ...addressedBy(connectionId),
                ...(restored.length
                  ? {
                      deleted_at: sql<never>`case when (excluded.conversation_id, excluded.external_id) in (${sql.join(
                        restored.map(
                          (m) => sql`(${m.conversation_id}, ${m.id})`,
                        ),
                      )}) then null else messages.deleted_at end`,
                    }
                  : {}),
              })
              // Read before the stored copy and stored late: changes nothing.
              .where(
                sql<boolean>`(excluded.observed_at < messages.observed_at) is not true`,
              ),
          )
          .returning([
            "connection_id",
            "conversation_id",
            "external_id",
            "ts",
            "addressed",
            "addressed_connection_id",
            "deleted_at",
            sql<boolean>`coalesce(raw @> ${WITHHELD_RAW}, false)`.as(
              "withheld",
            ),
            sql<boolean>`xmax = 0`.as("inserted"),
            "offered_at",
            sql<boolean>`coalesce(attachments @> '[{}]'::jsonb, false)`.as(
              "has_files",
            ),
          ])
          .execute();
        // Deleted, withheld, or deleted further down this batch: nothing to
        // answer.
        const deleted = new Set(
          deletes.map((d) => `${d.conversation_id}\u0000${d.id}`),
        );
        addressed = stored.flatMap((m) =>
          m.addressed &&
          m.addressed_connection_id &&
          !m.deleted_at &&
          !m.withheld &&
          !deleted.has(`${m.conversation_id}\u0000${m.external_id}`)
            ? [
                {
                  connectionId: m.connection_id,
                  addressedConnectionId: m.addressed_connection_id,
                  conversationId: m.conversation_id,
                  externalId: m.external_id,
                  ts: m.ts,
                  inserted: m.inserted,
                },
              ]
            : [],
        );
        const sent = new Map(
          messages.map((m) => [`${m.conversation_id}\u0000${m.id}`, m]),
        );
        inserted = stored.flatMap((m) => {
          const key = `${m.conversation_id}\u0000${m.external_id}`;
          const event = sent.get(key);
          const gone = !!m.deleted_at || m.withheld || deleted.has(key);
          if (
            !event ||
            (m.offered_at !== null && !event.handed_over) ||
            (gone && !event.handed_over)
          ) {
            return [];
          }
          return [
            {
              connectionId: m.connection_id,
              conversationId: m.conversation_id,
              externalId: m.external_id,
              ts: m.ts,
              threadId: event.thread_id ?? null,
              authorId: event.author_id ?? null,
              authorName: event.author_name ?? null,
              kind: event.kind ?? null,
              text: event.text ?? event.derived_text ?? null,
              replyTo: event.reply_to ?? null,
              mentions: event.mentions ?? [],
              addressedConnectionId: m.addressed
                ? m.addressed_connection_id
                : null,
              agentThreadId: event.agent_thread_id ?? null,
              handedOver: event.handed_over === true,
              hasFiles: m.has_files,
              ...(gone ? { gone } : {}),
            },
          ];
        });

        // A stub for a conversation not seen yet, and activity that only
        // ever moves forward.
        await trx
          .insertInto("channels.conversations")
          .values(
            [...latest].map(([conversationId, ts]) => ({
              ...at(conversationId),
              external_id: conversationId,
              last_message_at: ts,
              updated_at: now,
            })),
          )
          .onConflict((oc) =>
            oc.columns(["connection_id", "external_id"]).doUpdateSet({
              last_message_at: sql<Date>`greatest(conversations.last_message_at, excluded.last_message_at)`,
            }),
          )
          .execute();
      }

      // Messages applied to a conversation another connection holds: their
      // authors, and the batch's people, resolve under that connection too.
      for (const [home, held] of byHome(messages, (m) => m.conversation_id)) {
        if (home === connectionId) continue;
        const ids = new Set([
          ...people.map((p) => p.id),
          ...held.flatMap((m) => (m.author_id ? [m.author_id] : [])),
        ]);
        if (ids.size === 0) continue;
        await copyPeople(trx, {
          organizationId,
          from: [connectionId],
          to: home,
          source: sql`SELECT ${connectionId}::text, v.id FROM (VALUES ${sql.join(
            [...ids].sort().map((id) => sql`(${id})`),
          )}) AS v(id)`,
          prefer: "copied",
          now,
        });
      }

      const said = new Map(
        events.flatMap((e) =>
          e.type === "conversation.upsert" && e.conversation.participants
            ? [[e.conversation.id, e.conversation.participants] as const]
            : [],
        ),
      );
      // Only of the conversations this connection holds: what it says of one
      // that stayed with another must not reach that one's rules.
      await replaceParticipants(
        trx,
        connectionId,
        new Map(
          [...said]
            .filter(([id]) => settled.homeOf(id) === connectionId)
            .map(([id, people]) => [
              id,
              people.flatMap((p) => (p.email ? [p.email] : [])),
            ]),
        ),
      );
      for (const [home, held] of byHome(referenced, (id) => id)) {
        await applyLabelRules(trx, organizationId, home, held);
      }

      if (deletes.length) {
        // Only messages already stored: a delete for one never seen is
        // dropped. Applied to every copy of the conversation still held.
        await sql`
          UPDATE channels.messages AS m
          SET deleted_at = d.deleted_at, updated_at = ${now}
          FROM (VALUES ${sql.join(
            deletes.flatMap((d) =>
              settled
                .holdersOf(d.conversation_id)
                .map(
                  (holder) =>
                    sql`(${holder}, ${d.conversation_id}, ${d.id}, ${d.deleted_at ?? now}::timestamptz)`,
                ),
            ),
          )}) AS d(connection_id, conversation_id, external_id, deleted_at)
          WHERE m.connection_id = d.connection_id
            AND m.conversation_id = d.conversation_id
            AND m.external_id = d.external_id
        `.execute(trx);
      }

      await trx
        .updateTable("channels.connections")
        .set({ last_event_at: now })
        .where("id", "=", connectionId)
        .where("organization_id", "=", organizationId)
        .execute();
      return { addressed, inserted };
    });
  }

  /** Conversations by newest activity; never-active ones last. */
  async listConversations(
    organizationId: string,
    opts: {
      connectionId?: string;
      /** With `connectionId`, that one conversation. */
      conversationId?: string;
      query?: string;
      labelValueIds?: string[];
      visibility?: ChannelVisibility;
      limit: number;
      cursor?: string;
      /**
       * With `connectionId`: the id that one connection is listed under, in
       * the rows and in the cursor's order (a virtual connection's own id).
       */
      as?: string;
      /**
       * Break ties between conversations by their ids' bytes instead of the
       * database's collation, so pages from several places (an org's own and
       * its virtual connections') merge in one order outside the database.
       */
      byteOrder?: boolean;
    },
    scope: ChannelReadScope | null = null,
  ): Promise<{
    conversations: ChannelConversation[];
    nextCursor: string | null;
  }> {
    const after = opts.cursor
      ? decodeCursor(opts.cursor, ConversationCursor)
      : null;
    let q = this.db
      .selectFrom("channels.conversations as c")
      .selectAll("c")
      .where("c.organization_id", "=", organizationId)
      .where("c.deleted_at", "is", null);
    for (const filter of conversationFilters("c", scope, opts.labelValueIds)) {
      q = q.where(filter);
    }
    if (opts.connectionId) {
      q = q.where("c.connection_id", "=", opts.connectionId);
    }
    if (opts.conversationId) {
      q = q.where("c.external_id", "=", opts.conversationId);
    }
    if (opts.visibility) {
      q = q.where("c.visibility", "=", opts.visibility);
    }
    if (opts.query) {
      q = q.where("c.title", "ilike", `%${escapeLike(opts.query)}%`);
    }
    if (after) {
      const listed = opts.as
        ? sql<string>`${opts.as}::text`
        : sql<string>`c.connection_id`;
      const tail = opts.byteOrder
        ? sql<boolean>`(${listed} collate "C", c.external_id collate "C")
            < (${after.c}::text collate "C", ${after.e}::text collate "C")`
        : sql<boolean>`(${listed}, c.external_id) < (${after.c}, ${after.e})`;
      q = q.where(
        after.at === null
          ? sql<boolean>`c.last_message_at is null and ${tail}`
          : sql<boolean>`(c.last_message_at < ${after.at}::timestamptz
              or c.last_message_at is null
              or (c.last_message_at = ${after.at}::timestamptz and ${tail}))`,
      );
    }
    const rows = await q
      .orderBy(sql`c.last_message_at desc nulls last`)
      .orderBy(
        opts.byteOrder
          ? sql`c.connection_id collate "C" desc`
          : sql`c.connection_id desc`,
      )
      .orderBy(
        opts.byteOrder
          ? sql`c.external_id collate "C" desc`
          : sql`c.external_id desc`,
      )
      .limit(opts.limit + 1)
      .execute();
    const page = rows.slice(0, opts.limit);
    const labels = await this.labelsOf(organizationId, page, scope);
    const last = page.at(-1);
    return {
      conversations: page.map((r) => ({
        connection_id: opts.as ?? r.connection_id,
        id: r.external_id,
        kind: r.kind,
        title: r.title,
        parent_id: r.parent_id,
        space: r.space,
        started_at: isoOrNull(r.started_at),
        last_message_at: isoOrNull(r.last_message_at),
        not_receiving_since: isoOrNull(r.not_receiving_since),
        visibility: r.visibility,
        external_by_rule: !scope && r.visibility_source === "rule",
        visibility_by_person: !scope && r.visibility_source === "manual",
        labels: labels.get(`${r.connection_id}\u0000${r.external_id}`) ?? [],
        dispatcher_enabled: scope ? false : r.dispatcher_enabled,
      })),
      nextCursor:
        rows.length > opts.limit && last
          ? encodeCursor({
              at: isoOrNull(last.last_message_at),
              c: opts.as ?? last.connection_id,
              e: last.external_id,
            })
          : null,
    };
  }

  /**
   * Who wrote in each of these conversations, by `connectionId\0conversationId`:
   * each author among its newest `PARTICIPANT_SAMPLE` messages, with their
   * person row when the source sent one. The caller has already checked that
   * it may read these conversations.
   */
  async conversationParticipants(
    organizationId: string,
    conversations: { connectionId: string; conversationId: string }[],
  ): Promise<Map<string, ChannelParticipant[]>> {
    const byConversation = new Map<string, ChannelParticipant[]>();
    if (conversations.length === 0) return byConversation;
    const { rows } = await sql<{
      connection_id: string;
      conversation_id: string;
      author_id: string;
      n: number;
      last_id: string;
      name: string | null;
      email: string | null;
      phone: string | null;
      avatar_path: string | null;
    }>`
      SELECT v.connection_id, v.conversation_id, a.author_id, a.n, a.last_id,
        coalesce(p.name, a.author_name) AS name, p.email, p.phone,
        p.raw #>> '{avatar,path}' AS avatar_path
      FROM (VALUES ${sql.join(
        conversations.map(
          (c) => sql`(${c.connectionId}::text, ${c.conversationId}::text)`,
        ),
      )}) AS v(connection_id, conversation_id)
      CROSS JOIN LATERAL (
        SELECT s.author_id, count(*)::int AS n, max(s.author_name) AS author_name,
          (array_agg(s.external_id ORDER BY s.ts DESC, s.external_id DESC))[1] AS last_id
        FROM (
          SELECT m.author_id, m.author_name, m.external_id, m.ts
          FROM channels.messages m
          WHERE m.organization_id = ${organizationId}
            AND m.connection_id = v.connection_id
            AND m.conversation_id = v.conversation_id
          ORDER BY m.ts DESC, m.external_id DESC
          LIMIT ${PARTICIPANT_SAMPLE}
        ) s
        WHERE s.author_id IS NOT NULL
        GROUP BY s.author_id
      ) a
      LEFT JOIN channels.people p
        ON p.connection_id = v.connection_id
        AND p.external_id = a.author_id
        AND p.organization_id = ${organizationId}
    `.execute(this.db);
    for (const r of rows) {
      const key = `${r.connection_id}\u0000${r.conversation_id}`;
      const list = byConversation.get(key) ?? [];
      list.push({
        id: r.author_id,
        name: r.name,
        email: r.email,
        phone: r.phone,
        avatarPath: r.avatar_path,
        messages: r.n,
        lastMessageId: r.last_id,
      });
      byConversation.set(key, list);
    }
    return byConversation;
  }

  /** What the source sent of one author, under the connection holding their
   *  messages. */
  async personRow(
    organizationId: string,
    connectionId: string,
    id: string,
  ): Promise<{ email: string | null; phone: string | null } | undefined> {
    return this.db
      .selectFrom("channels.people")
      .select(["email", "phone"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", id)
      .executeTakeFirst();
  }

  /**
   * The author ids a WhatsApp number's own messages carry. Its phone isn't
   * stored, but only the number writes in the 1:1 conversations
   * (`<phone>@s.whatsapp.net`) of two or more other people. Phones compare by
   * their last 8 digits (a Brazilian ninth digit comes and goes). Among the
   * newest 50 messages of its latest 100 such conversations.
   */
  async ownNumberAuthors(
    organizationId: string,
    connectionId: string,
  ): Promise<Set<string>> {
    const { rows } = await sql<{ author_id: string }>`
      SELECT m.author_id
      FROM (
        SELECT external_id FROM channels.conversations
        WHERE organization_id = ${organizationId}
          AND connection_id = ${connectionId}
          AND external_id LIKE '%@s.whatsapp.net'
        ORDER BY last_message_at DESC NULLS LAST LIMIT 100
      ) c
      CROSS JOIN LATERAL (
        SELECT author_id FROM channels.messages
        WHERE connection_id = ${connectionId} AND conversation_id = c.external_id
        ORDER BY ts DESC, external_id DESC LIMIT 50
      ) m
      JOIN channels.people p
        ON p.connection_id = ${connectionId} AND p.external_id = m.author_id
      WHERE right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 8)
        <> right(split_part(c.external_id, '@', 1), 8)
      GROUP BY m.author_id
      HAVING count(DISTINCT c.external_id) > 1
    `.execute(this.db);
    return new Set(rows.map((r) => r.author_id));
  }

  /** The account each of these connections ingests as, by connection id. */
  async connectionAccounts(
    organizationId: string,
    connectionIds: string[],
  ): Promise<Map<string, { externalId: string; name: string | null }>> {
    if (connectionIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("channels.connections")
      .select(["id", "external_id", "name"])
      .where("organization_id", "=", organizationId)
      .where("id", "in", connectionIds)
      .execute();
    return new Map(
      rows.map((r) => [r.id, { externalId: r.external_id, name: r.name }]),
    );
  }

  /** The labels on these conversations; under a share key, only its own. */
  private async labelsOf(
    organizationId: string,
    conversations: { connection_id: string; external_id: string }[],
    scope: ChannelReadScope | null,
  ): Promise<Map<string, ChannelConversationLabel[]>> {
    const byConversation = new Map<string, ChannelConversationLabel[]>();
    if (conversations.length === 0) return byConversation;
    if (scope && scope.labelValueIds.length === 0) return byConversation;
    let q = this.db
      .selectFrom("channels.conversation_labels as l")
      .innerJoin("channels.label_values as v", "v.id", "l.label_value_id")
      .innerJoin("channels.label_keys as k", "k.id", "v.key_id")
      .select([
        "l.connection_id",
        "l.conversation_id",
        "k.id as key_id",
        "k.key",
        "v.id as value_id",
        "v.value",
        "l.source",
        "l.rule_state",
      ])
      .where("l.organization_id", "=", organizationId)
      .where(
        sql<boolean>`(l.connection_id, l.conversation_id) in (${sql.join(
          conversations.map((c) => sql`(${c.connection_id}, ${c.external_id})`),
        )})`,
      );
    if (scope) q = q.where("v.id", "in", scope.labelValueIds);
    const rows = await q.orderBy("k.key").orderBy("v.value").execute();
    for (const r of rows) {
      const key = `${r.connection_id}\u0000${r.conversation_id}`;
      const list = byConversation.get(key) ?? [];
      list.push({
        key_id: r.key_id,
        key: r.key,
        value_id: r.value_id,
        value: r.value,
        // How the owner shares is theirs to know, not a share key's.
        source: r.rule_state === "made" && !scope ? "rule" : r.source,
        by_rule: !scope && r.rule_state !== null,
      });
      byConversation.set(key, list);
    }
    return byConversation;
  }

  /**
   * Messages with their author's person row, when the source sent one. A
   * source may send the name only on the person, and joining at read keeps it
   * current after a rename. The join is on `people_pk`, so at most one row.
   */
  private messagesWithAuthor() {
    return this.db
      .selectFrom("channels.messages as m")
      .leftJoin("channels.people as p", (join) =>
        join
          .onRef("p.connection_id", "=", "m.connection_id")
          .onRef("p.external_id", "=", "m.author_id")
          .onRef("p.organization_id", "=", "m.organization_id"),
      )
      .selectAll("m")
      .select([
        "p.name as person_name",
        sql<string | null>`p.raw #>> '{avatar,path}'`.as("person_avatar_path"),
      ]);
  }

  /**
   * A conversation's messages, newest first; deleted ones included, marked.
   * With `threadId`, only that thread: the messages that carry it, and its
   * first message by id (on Slack the first message is stored before it has
   * replies, so it may carry no `thread_id`; its id is the thread's).
   */
  async listMessages(
    organizationId: string,
    opts: {
      connectionId: string;
      conversationId: string;
      limit: number;
      before?: string;
      threadId?: string;
    },
    scope: ChannelReadScope | null = null,
  ): Promise<{ messages: ChannelMessage[]; nextBefore: string | null }> {
    const before = opts.before
      ? decodeCursor(opts.before, MessageCursor)
      : null;
    let q = this.messagesWithAuthor()
      .where("m.organization_id", "=", organizationId)
      .where("m.connection_id", "=", opts.connectionId)
      .where("m.conversation_id", "=", opts.conversationId);
    const filters = conversationFilters("c", scope);
    if (filters.length) q = q.where(messageFilter("m", filters));
    const threadId = opts.threadId;
    if (threadId) {
      q = q.where((eb) =>
        eb.or([
          eb("m.thread_id", "=", threadId),
          eb("m.external_id", "=", threadId),
        ]),
      );
    }
    if (before) {
      q = q.where(
        sql<boolean>`(m.ts, m.external_id) < (${before.ts}::timestamptz, ${before.e})`,
      );
    }
    const rows = await q
      .orderBy("m.ts", "desc")
      .orderBy("m.external_id", "desc")
      .limit(opts.limit + 1)
      .execute();
    const page = rows.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      messages: page.map(messageOf),
      nextBefore:
        rows.length > opts.limit && last
          ? encodeCursor({ ts: iso(last.ts), e: last.external_id })
          : null,
    };
  }

  /** Full-text search over text and derived text, newest first. */
  async searchMessages(
    organizationId: string,
    opts: {
      query: string;
      connectionId?: string;
      labelValueIds?: string[];
      limit: number;
    },
    scope: ChannelReadScope | null = null,
  ): Promise<ChannelMessage[]> {
    let q = this.messagesWithAuthor()
      .where("m.organization_id", "=", organizationId)
      .where("m.deleted_at", "is", null)
      .where(
        sql<boolean>`${searchable} @@ websearch_to_tsquery('portuguese', ${opts.query})`,
      );
    const filters = conversationFilters("c", scope, opts.labelValueIds);
    if (filters.length) q = q.where(messageFilter("m", filters));
    if (opts.connectionId) {
      q = q.where("m.connection_id", "=", opts.connectionId);
    }
    const rows = await q
      .orderBy("m.ts", "desc")
      .orderBy("m.external_id", "desc")
      .limit(opts.limit)
      .execute();
    return rows.map(messageOf);
  }

  /**
   * Messages across the conversations the caller reads, in time order, one
   * page past `after`. The same conversation filters as every other read
   * (a share key's scope, the label filter), and only conversations the
   * list shows (not deleted). `as` lists one connection (named in
   * `connectionIds`) under another id: a virtual connection's.
   */
  async feedMessages(
    organizationId: string,
    opts: FeedFilter & {
      labelValueIds?: string[];
      order: FeedOrder;
      after?: FeedPosition | null;
      limit: number;
      as?: string;
    },
    scope: ChannelReadScope | null = null,
  ): Promise<{ messages: ChannelFeedMessage[]; more: boolean }> {
    let q = this.db
      .selectFrom("channels.messages as m")
      .innerJoin("channels.conversations as c", (join) =>
        join
          .onRef("c.connection_id", "=", "m.connection_id")
          .onRef("c.external_id", "=", "m.conversation_id"),
      )
      .innerJoin("channels.connections as cn", "cn.id", "m.connection_id")
      .leftJoin("channels.people as p", (join) =>
        join
          .onRef("p.connection_id", "=", "m.connection_id")
          .onRef("p.external_id", "=", "m.author_id")
          .onRef("p.organization_id", "=", "m.organization_id"),
      )
      // Not `raw`: a source's whole payload, of which the feed needs one flag.
      .select([
        "m.connection_id",
        "m.conversation_id",
        "m.external_id",
        "m.author_id",
        "m.author_name",
        "m.ts",
        "m.text",
        "m.derived_text",
        "m.kind",
        "m.reply_to",
        "m.thread_id",
        "m.attachments",
        "m.offset_ms",
        "m.duration_ms",
        "m.edited_at",
        "m.deleted_at",
        "p.name as person_name",
        sql<string | null>`p.raw #>> '{avatar,path}'`.as("person_avatar_path"),
        sql<boolean>`coalesce(m.raw @> '{"withheld": true}'::jsonb, false)`.as(
          "withheld",
        ),
        "c.title as conversation_title",
        "c.kind as conversation_kind",
        "cn.source as connection_source",
      ])
      .where("m.organization_id", "=", organizationId)
      .where("c.organization_id", "=", organizationId)
      .where("c.deleted_at", "is", null);
    for (const filter of conversationFilters("c", scope, opts.labelValueIds)) {
      q = q.where(filter);
    }
    for (const filter of feedFilters(opts)) q = q.where(filter);
    if (opts.after) q = q.where(feedAfter(opts.after, opts.order, opts.as));
    const rows = await q
      .orderBy(feedOrderBy(opts.order, opts.as))
      .limit(opts.limit + 1)
      .execute();
    return {
      messages: rows.slice(0, opts.limit).map((r) => ({
        ...messageOf({ ...r, raw: { withheld: r.withheld } }),
        connection_id: opts.as ?? r.connection_id,
        conversation_title: r.conversation_title,
        conversation_kind: r.conversation_kind,
        source: r.connection_source,
      })),
      more: rows.length > opts.limit,
    };
  }

  /**
   * For each reply among `messages`, the message it hangs from, in its own
   * conversation: the thread's first message when it is in a thread (a
   * thread named after a message is that message's), else the message it
   * replies to. Keyed by connection, conversation and message id.
   */
  async threadContext(
    organizationId: string,
    messages: {
      connection_id: string;
      conversation_id: string;
      id: string;
      ts: string;
      thread_id: string | null;
      reply_to: string | null;
    }[],
  ): Promise<Map<string, ChannelThreadContext>> {
    const found = new Map<string, ChannelThreadContext>();
    const replies = messages.filter(
      (m) => m.thread_id !== null || m.reply_to !== null,
    );
    if (replies.length === 0) return found;
    const { rows } = await sql<{
      connection_id: string;
      conversation_id: string;
      id: string;
      root_id: string;
      root_ts: Date;
      root_author: string | null;
      root_text: string | null;
      root_withheld: boolean;
      in_thread: boolean;
    }>`
      select
        x.connection_id,
        x.conversation_id,
        x.id,
        r.external_id as root_id,
        r.ts as root_ts,
        coalesce(r.author_name, rp.name) as root_author,
        case when r.deleted_at is null
          and not coalesce(r.raw @> '{"withheld": true}'::jsonb, false)
          then left(coalesce(r.text, r.derived_text), ${FEED_CONTEXT_LIMIT + 1}::int)
        end as root_text,
        coalesce(r.raw @> '{"withheld": true}'::jsonb, false) as root_withheld,
        k.in_thread
      from (values ${sql.join(
        replies.map(
          (m) =>
            sql`(${m.connection_id}::text, ${m.conversation_id}::text, ${m.id}::text, ${m.ts}::timestamptz, ${m.thread_id}::text, ${m.reply_to}::text)`,
        ),
      )}) as x(connection_id, conversation_id, id, ts, thread_id, reply_to)
      -- Each candidate is one index lookup: the thread's first message
      -- before this one, the message the thread is named after, the
      -- message replied to. A thread wins over a reply.
      cross join lateral (
        select c.external_id, c.in_thread from (
          (select t.external_id, t.ts, true as in_thread
            from channels.messages t
            where t.connection_id = x.connection_id
              and t.conversation_id = x.conversation_id
              and t.thread_id = x.thread_id
              and (t.ts, t.external_id) < (x.ts, x.id)
            order by t.ts, t.external_id
            limit 1)
          union all
          (select t.external_id, t.ts, true
            from channels.messages t
            where t.connection_id = x.connection_id
              and t.conversation_id = x.conversation_id
              and t.external_id = x.thread_id
              and t.external_id <> x.id)
          union all
          (select t.external_id, t.ts, false
            from channels.messages t
            where t.connection_id = x.connection_id
              and t.conversation_id = x.conversation_id
              and t.external_id = x.reply_to
              and t.external_id <> x.id)
        ) c
        order by c.in_thread desc, c.ts, c.external_id
        limit 1
      ) k
      join channels.messages r
        on r.connection_id = x.connection_id
        and r.conversation_id = x.conversation_id
        and r.external_id = k.external_id
      left join channels.people rp
        on rp.connection_id = r.connection_id
        and rp.external_id = r.author_id
        and rp.organization_id = r.organization_id
      where r.organization_id = ${organizationId}
    `.execute(this.db);
    for (const r of rows) {
      const text = cut(r.root_text, FEED_CONTEXT_LIMIT);
      found.set(`${r.connection_id}\u0000${r.conversation_id}\u0000${r.id}`, {
        relation: r.in_thread ? "thread" : "reply",
        id: r.root_id,
        ts: iso(r.root_ts),
        author_name: r.root_author,
        text: text.text,
        truncated: text.cut,
        withheld: r.root_withheld,
      });
    }
    return found;
  }

  // -------------------------------------------------------------------------
  // Labels: the org's own vocabulary for who else may read a conversation.
  // -------------------------------------------------------------------------

  /** The org's label keys with their values; under a share key, only its own. */
  async listLabels(
    organizationId: string,
    scope: ChannelReadScope | null = null,
  ): Promise<ChannelLabelKey[]> {
    if (scope && scope.labelValueIds.length === 0) return [];
    let q = this.db
      .selectFrom("channels.label_keys as k")
      .leftJoin("channels.label_values as v", "v.key_id", "k.id")
      .select(["k.id as key_id", "k.key", "v.id as value_id", "v.value"])
      .where("k.organization_id", "=", organizationId);
    if (scope) q = q.where("v.id", "in", scope.labelValueIds);
    const rows = await q.orderBy("k.key").orderBy("v.value").execute();
    const keys = new Map<string, ChannelLabelKey>();
    for (const r of rows) {
      const key = keys.get(r.key_id) ?? {
        id: r.key_id,
        key: r.key,
        values: [],
      };
      if (r.value_id && r.value !== null) {
        key.values.push({ id: r.value_id, value: r.value });
      }
      keys.set(r.key_id, key);
    }
    return [...keys.values()];
  }

  /** A key, and a value under it when given; existing ones are returned. */
  async createLabel(
    organizationId: string,
    input: { key: string; value?: string },
  ): Promise<{
    key: { id: string; key: string };
    value: { id: string; value: string } | null;
  }> {
    return this.db.transaction().execute(async (trx) => {
      if (input.value !== undefined) {
        const label = (
          await ensureLabels(trx, organizationId, [
            { key: input.key, value: input.value },
          ])
        ).get(pairKey({ key: input.key, value: input.value }));
        if (!label) throw new Error("The label could not be saved.");
        return {
          key: { id: label.key_id, key: label.key },
          value: { id: label.value_id, value: label.value },
        };
      }
      await trx
        .insertInto("channels.label_keys")
        .values({
          id: generatePrefixedId("chlk"),
          organization_id: organizationId,
          key: input.key,
        })
        .onConflict((oc) => oc.columns(["organization_id", "key"]).doNothing())
        .execute();
      const key = await trx
        .selectFrom("channels.label_keys")
        .select(["id", "key"])
        .where("organization_id", "=", organizationId)
        .where("key", "=", input.key)
        .executeTakeFirstOrThrow();
      return { key, value: null };
    });
  }

  /**
   * Delete a label value, or a key with all its values. Conversations lose
   * it, and a share key naming it stops reading through it.
   */
  async deleteLabel(
    organizationId: string,
    target: { valueId: string } | { keyId: string },
  ): Promise<boolean> {
    const ruled = await this.db
      .selectFrom("channels.label_rules as r")
      .innerJoin("channels.label_values as v", "v.id", "r.label_value_id")
      .select("r.connection_id")
      .distinct()
      .where("r.organization_id", "=", organizationId)
      .where(
        "valueId" in target ? "v.id" : "v.key_id",
        "=",
        "valueId" in target ? target.valueId : target.keyId,
      )
      .execute();
    return changeLabelRules(
      this.db,
      organizationId,
      ruled.map((r) => r.connection_id),
      async (trx) => {
        const res =
          "valueId" in target
            ? await trx
                .deleteFrom("channels.label_values")
                .where("organization_id", "=", organizationId)
                .where("id", "=", target.valueId)
                .executeTakeFirst()
            : await trx
                .deleteFrom("channels.label_keys")
                .where("organization_id", "=", organizationId)
                .where("id", "=", target.keyId)
                .executeTakeFirst();
        return Number(res.numDeletedRows) > 0;
      },
    );
  }

  /** A connection's label rules, by value. */
  async listLabelRules(
    organizationId: string,
    connectionId: string,
  ): Promise<ChannelLabelRule[]> {
    const rows = await this.db
      .selectFrom("channels.label_rules as r")
      .innerJoin("channels.label_values as v", "v.id", "r.label_value_id")
      .innerJoin("channels.label_keys as k", "k.id", "v.key_id")
      .select([
        "r.id",
        "r.kind",
        "r.value as matches",
        "k.id as key_id",
        "k.key",
        "v.id as value_id",
        "v.value",
      ])
      .where("r.organization_id", "=", organizationId)
      .where("r.connection_id", "=", connectionId)
      .orderBy("r.value")
      .orderBy("k.key")
      .orderBy("v.value")
      .execute();
    return rows.map(({ id, kind, matches, ...label }) => ({
      id,
      kind,
      value: matches,
      label,
    }));
  }

  /** The latest times this connection's rules opened a conversation. */
  async listLabelRuleShares(
    organizationId: string,
    connectionId: string,
  ): Promise<ChannelLabelRuleShare[]> {
    const rows = await this.db
      .selectFrom("channels.label_rule_shares as s")
      .leftJoin("channels.conversations as c", (join) =>
        join
          .onRef("c.connection_id", "=", "s.connection_id")
          .onRef("c.external_id", "=", "s.conversation_id"),
      )
      .select([
        "s.conversation_id",
        "c.title",
        "s.rule_id",
        "s.rule_value as value",
        "s.label",
        "s.shared_at",
      ])
      .where("s.organization_id", "=", organizationId)
      .where("s.connection_id", "=", connectionId)
      .orderBy("s.id", "desc")
      .limit(LISTED_SHARES)
      .execute();
    return rows.map((r) => ({ ...r, shared_at: iso(r.shared_at) }));
  }

  /**
   * Create a label rule, or change the one `id` names, and apply it to every
   * stored conversation; `value` is stored as given (`labelRuleValue`
   * normalizes it). `toShare` when it would open conversations `confirmed`
   * doesn't stand for: nothing is saved. Null when the connection (or a
   * virtual one), the label value or the rule isn't the org's; `duplicate`
   * when another rule already says the same, `full` past MAX_LABEL_RULES.
   */
  async saveLabelRule(
    organizationId: string,
    connectionId: string,
    rule: {
      id?: string;
      kind: ChannelLabelRuleKind;
      value: string;
      labelValueId: string;
    },
    confirmed?: string,
  ): Promise<
    | { id: string }
    | { toShare: ChannelSharingPreview }
    | "duplicate"
    | "full"
    | null
  > {
    const fields = {
      kind: rule.kind,
      value: rule.value,
      label_value_id: rule.labelValueId,
    };
    try {
      return await changeLabelRules(
        this.db,
        organizationId,
        [connectionId],
        async (trx) => {
          const known = await trx
            .selectFrom("channels.connections as c")
            .innerJoin(
              "channels.label_values as v",
              "v.organization_id",
              "c.organization_id",
            )
            .select("c.id")
            .where("c.organization_id", "=", organizationId)
            .where("c.id", "=", connectionId)
            .where("c.virtual_origin_id", "is", null)
            .where("v.id", "=", rule.labelValueId)
            .executeTakeFirst();
          if (!known) return null;
          if (rule.id) {
            const changed = await trx
              .updateTable("channels.label_rules")
              .set({ ...fields, updated_at: sql`now()` })
              .where("organization_id", "=", organizationId)
              .where("connection_id", "=", connectionId)
              .where("id", "=", rule.id)
              .returning("id")
              .executeTakeFirst();
            return changed ?? null;
          }
          const { n } = await trx
            .selectFrom("channels.label_rules")
            .select(sql<number>`count(*)::int`.as("n"))
            .where("connection_id", "=", connectionId)
            .executeTakeFirstOrThrow();
          if (n >= MAX_LABEL_RULES) return "full" as const;
          return trx
            .insertInto("channels.label_rules")
            .values({
              id: generatePrefixedId("chlr"),
              organization_id: organizationId,
              connection_id: connectionId,
              ...fields,
            })
            .returning("id")
            .executeTakeFirstOrThrow();
        },
        confirmed,
      );
    } catch (err) {
      if (err instanceof UnconfirmedSharing) {
        const ids = [
          ...new Set(err.opened.map((o) => o.conversation_id)),
        ].sort();
        const conversations = await this.db
          .selectFrom("channels.conversations")
          .select(["external_id as id", "title"])
          .where("organization_id", "=", organizationId)
          .where("connection_id", "=", connectionId)
          .where("external_id", "in", ids.slice(0, LISTED_SHARES))
          .orderBy("external_id")
          .execute();
        const confirm = sharingDigest(err.opened);
        return { toShare: { count: ids.length, conversations, confirm } };
      }
      if (isUniqueViolation(err)) return "duplicate";
      // The connection or the label went away since the check.
      if (isForeignKeyViolation(err)) return null;
      throw err;
    }
  }

  /** Delete a label rule; what only it granted goes with it. */
  async deleteLabelRule(
    organizationId: string,
    connectionId: string,
    ruleId: string,
  ): Promise<boolean> {
    return changeLabelRules(
      this.db,
      organizationId,
      [connectionId],
      async (trx) => {
        const res = await trx
          .deleteFrom("channels.label_rules")
          .where("organization_id", "=", organizationId)
          .where("connection_id", "=", connectionId)
          .where("id", "=", ruleId)
          .executeTakeFirst();
        return Number(res.numDeletedRows) > 0;
      },
    );
  }

  /** Which of these label value ids are the org's. */
  async labelValuesOf(
    organizationId: string,
    valueIds: string[],
  ): Promise<string[]> {
    if (valueIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("channels.label_values")
      .select("id")
      .where("organization_id", "=", organizationId)
      .where("id", "in", valueIds)
      .execute();
    return rows.map((r) => r.id);
  }

  /**
   * A person labels a conversation and sets its visibility. Returns null when
   * the conversation or a value isn't the org's.
   */
  async labelConversation(
    organizationId: string,
    input: {
      connectionId: string;
      conversationId: string;
      add: string[];
      remove: string[];
      visibility?: ChannelVisibility;
    },
  ): Promise<Pick<
    ChannelConversation,
    "visibility" | "external_by_rule" | "visibility_by_person" | "labels"
  > | null> {
    const conversation = await this.db
      .selectFrom("channels.conversations")
      .select(["connection_id", "external_id"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", input.connectionId)
      .where("external_id", "=", input.conversationId)
      .executeTakeFirst();
    if (!conversation) return null;
    const known = new Set(await this.labelValuesOf(organizationId, input.add));
    if (input.add.some((id) => !known.has(id))) return null;

    try {
      // Gone since the check above: it moved to another connection.
      if (!(await this.writeConversationLabels(organizationId, input))) {
        return null;
      }
    } catch (err) {
      // The conversation or a value went away since the checks above.
      if (isForeignKeyViolation(err)) return null;
      throw err;
    }

    const row = await this.db
      .selectFrom("channels.conversations")
      .select(["visibility", "visibility_source"])
      .where("connection_id", "=", input.connectionId)
      .where("external_id", "=", input.conversationId)
      .executeTakeFirst();
    if (!row) return null;
    const labels = await this.labelsOf(organizationId, [conversation], null);
    return {
      visibility: row.visibility,
      external_by_rule: row.visibility_source === "rule",
      visibility_by_person: row.visibility_source === "manual",
      labels:
        labels.get(`${input.connectionId}\u0000${input.conversationId}`) ?? [],
    };
  }

  /**
   * Turn a conversation's dispatcher on or off. Turned on from off, it is
   * dispatched through the conversation's newest message, so what was said
   * before is never answered; turned off, or on again while on, its position
   * stays. False when the organization holds no such conversation under that
   * connection (or it just moved).
   */
  async setConversationDispatcher(
    organizationId: string,
    input: { connectionId: string; conversationId: string; enabled: boolean },
  ): Promise<boolean> {
    const newest = (column: "ts" | "external_id") => sql<never>`CASE
      WHEN conversations.dispatcher_enabled OR NOT ${input.enabled}
        THEN ${sql.ref(column === "ts" ? "conversations.dispatched_through_ts" : "conversations.dispatched_through_id")}
      ELSE (SELECT ${sql.ref(`m.${column}`)} FROM channels.messages m
        WHERE m.connection_id = conversations.connection_id
          AND m.conversation_id = conversations.external_id
        ORDER BY m.ts DESC, m.external_id DESC LIMIT 1) END`;
    const res = await this.db
      .updateTable("channels.conversations")
      .set({
        dispatcher_enabled: input.enabled,
        dispatched_through_ts: newest("ts"),
        dispatched_through_id: newest("external_id"),
      })
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", input.connectionId)
      .where("external_id", "=", input.conversationId)
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0;
  }

  private async writeConversationLabels(
    organizationId: string,
    input: {
      connectionId: string;
      conversationId: string;
      add: string[];
      remove: string[];
      visibility?: ChannelVisibility;
    },
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const held = await lockConversations(trx, input.connectionId, [
        input.conversationId,
      ]);
      if (!held.has(input.conversationId)) return false;
      if (input.remove.length) {
        // One a rule gives too stays, now by the rule alone.
        await trx
          .updateTable("channels.conversation_labels")
          .set({ source: "ingest", rule_state: "made" })
          .where("connection_id", "=", input.connectionId)
          .where("conversation_id", "=", input.conversationId)
          .where("label_value_id", "in", input.remove)
          .where("rule_state", "=", "matched")
          .execute();
        await trx
          .deleteFrom("channels.conversation_labels")
          .where("connection_id", "=", input.connectionId)
          .where("conversation_id", "=", input.conversationId)
          .where("label_value_id", "in", input.remove)
          .where("rule_state", "is", null)
          .execute();
      }
      if (input.add.length) {
        await trx
          .insertInto("channels.conversation_labels")
          .values(
            [...new Set(input.add)].map((id) => ({
              connection_id: input.connectionId,
              conversation_id: input.conversationId,
              label_value_id: id,
              organization_id: organizationId,
              source: "manual" as const,
            })),
          )
          // One the source already keeps stays the source's, so a revocation
          // from the source still removes it. One only a rule made becomes the
          // person's, and outlives the rule.
          .onConflict((oc) =>
            oc
              .columns(["connection_id", "conversation_id", "label_value_id"])
              .doUpdateSet({ source: "manual", rule_state: "matched" })
              .where(sql<boolean>`conversation_labels.rule_state = 'made'`),
          )
          .execute();
      }
      if (input.visibility) {
        await setVisibility(trx, input.connectionId, [
          { id: input.conversationId, visibility: input.visibility },
        ]);
      }
      await applyLabelRules(trx, organizationId, input.connectionId, [
        input.conversationId,
      ]);
      return true;
    });
  }

  /**
   * Bring stored conversations' ingestion labels in step with the source,
   * touching only the ones that differ. Visibility is never touched: it is
   * Studio's. Conversations not stored yet are skipped: they arrive with
   * their labels. Returns how many changed.
   *
   * A conversation that another connection of the organization still holds
   * for the same source (its move was put off) gets its rules there.
   */
  async applyConversationRules(
    organizationId: string,
    connectionId: string,
    rules: ChannelConversationRules[],
  ): Promise<number> {
    if (rules.length === 0) return 0;
    const holders = await conversationHolders(
      this.db,
      organizationId,
      connectionId,
      rules.map((r) => r.id),
    );
    const byHolder = new Map<string, ChannelConversationRules[]>();
    for (const rule of rules) {
      for (const holder of holders.get(rule.id) ?? []) {
        byHolder.set(holder, [...(byHolder.get(holder) ?? []), rule]);
      }
    }
    let changed = 0;
    for (const [holder, held] of byHolder) {
      changed += await this.applyRulesAt(organizationId, holder, held);
    }
    return changed;
  }

  private async applyRulesAt(
    organizationId: string,
    connectionId: string,
    rules: ChannelConversationRules[],
  ): Promise<number> {
    const ids = rules.map((r) => r.id);
    const stored = await this.db
      .selectFrom("channels.conversations")
      .select("external_id")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "in", ids)
      .execute();
    const storedIds = new Set(stored.map((c) => c.external_id));
    const current = await this.db
      .selectFrom("channels.conversation_labels as l")
      .innerJoin("channels.label_values as v", "v.id", "l.label_value_id")
      .innerJoin("channels.label_keys as k", "k.id", "v.key_id")
      .select(["l.conversation_id", "l.source", "k.key", "v.value"])
      .where("l.connection_id", "=", connectionId)
      .where(sql<boolean>`l.rule_state is distinct from 'made'`)
      .where("l.conversation_id", "in", ids)
      .execute();
    // Every label a conversation has, and the ones ingestion owns: a label a
    // person set counts as present, but only ingestion's can be stale.
    const allOf = new Map<string, Set<string>>();
    const ingestOf = new Map<string, Set<string>>();
    for (const r of current) {
      const add = (map: Map<string, Set<string>>) => {
        const set = map.get(r.conversation_id) ?? new Set<string>();
        set.add(pairKey(r));
        map.set(r.conversation_id, set);
      };
      add(allOf);
      if (r.source === "ingest") add(ingestOf);
    }

    const relabel = new Map<string, ChannelLabelInput[]>();
    for (const rule of rules) {
      if (!storedIds.has(rule.id)) continue;
      const want = new Set(rule.labels.map(pairKey));
      const all = allOf.get(rule.id) ?? new Set<string>();
      const ingested = ingestOf.get(rule.id) ?? new Set<string>();
      if (
        [...want].some((k) => !all.has(k)) ||
        [...ingested].some((k) => !want.has(k))
      ) {
        relabel.set(rule.id, rule.labels);
      }
    }
    if (relabel.size === 0) return 0;
    return this.db.transaction().execute(async (trx) => {
      // Only the ones still here: one may have moved since it was read.
      const held = await lockConversations(trx, connectionId, [
        ...relabel.keys(),
      ]);
      await replaceIngestLabels(
        trx,
        organizationId,
        connectionId,
        new Map([...relabel].filter(([id]) => held.has(id))),
      );
      await applyLabelRules(trx, organizationId, connectionId, [...held]);
      return held.size;
    });
  }

  // -------------------------------------------------------------------------
  // Follow-ups (`CHANNELS_FOLLOW_UP_SCHEDULE`)
  // -------------------------------------------------------------------------

  /** Stores a follow-up, or says which cap the conversation is at: `pending`
   *  not fired yet, or `recent` scheduled since `recentSince`, fired or not,
   *  so runs that each schedule the next one come to an end. */
  async createFollowUp(input: {
    organizationId: string;
    automationId: string;
    connectionId: string;
    conversationId: string;
    fireAt: Date;
    cron: string | null;
    maxPending: number;
    maxRecent: number;
    recentSince: Date;
  }): Promise<{ id: string } | { full: "pending" | "recent" }> {
    // ponytail: count then insert, so concurrent calls can pass a cap by one
    // each; a lock per conversation if that ever matters.
    const { pending, recent } = await this.db
      .selectFrom("channel_follow_ups")
      .select([
        sql<number>`count(*) FILTER (WHERE fired_at IS NULL)::int`.as(
          "pending",
        ),
        sql<number>`count(*) FILTER (WHERE created_at >= ${input.recentSince})::int`.as(
          "recent",
        ),
      ])
      .where("organization_id", "=", input.organizationId)
      .where("connection_id", "=", input.connectionId)
      .where("conversation_id", "=", input.conversationId)
      .executeTakeFirstOrThrow();
    if (pending >= input.maxPending) return { full: "pending" };
    if (recent >= input.maxRecent) return { full: "recent" };
    const id = generatePrefixedId("chfu");
    await this.db
      .insertInto("channel_follow_ups")
      .values({
        id,
        organization_id: input.organizationId,
        automation_id: input.automationId,
        connection_id: input.connectionId,
        conversation_id: input.conversationId,
        fire_at: input.fireAt,
        cron: input.cron,
      })
      .execute();
    return { id };
  }

  /** What a tick at `now` fires of the follow-ups due and not run yet
   *  (`paceFollowUps`): the one-off ones, oldest first, and one recurring
   *  one's next run. */
  async dueFollowUps(now: Date, limit: number): Promise<DueFollowUp[]> {
    const rows = await this.db
      .selectFrom("channel_follow_ups as f")
      .innerJoin("automations as a", "a.id", "f.automation_id")
      .select([
        "f.id",
        "f.organization_id",
        "f.automation_id",
        "a.created_by",
        "f.connection_id",
        "f.conversation_id",
        "f.fire_at",
        "f.cron",
      ])
      .where("f.fired_at", "is", null)
      .where("f.fire_at", "<=", now)
      .orderBy(sql`f.cron is not null`)
      .orderBy("f.fire_at")
      .limit(limit)
      .execute();
    return paceFollowUps(
      rows.map((r) => ({
        id: r.id,
        organizationId: r.organization_id,
        automationId: r.automation_id,
        createdBy: r.created_by,
        connectionId: r.connection_id,
        conversationId: r.conversation_id,
        fireAt: new Date(r.fire_at).toISOString(),
        cron: r.cron,
      })),
      now,
    );
  }

  /** Deletes the automations of follow-ups fired before `before`, and so
   *  the follow-ups: what is left would run the old promise again. */
  async dropFiredFollowUps(before: Date, limit: number): Promise<number> {
    const result = await this.db
      .deleteFrom("automations")
      .where("id", "in", (eb) =>
        eb
          .selectFrom("channel_follow_ups")
          .select("automation_id")
          .where("fired_at", "<", before)
          .limit(limit),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0n);
  }

  /** A recurring follow-up's next run, once: a tick that read it at `from`
   *  moves it. */
  async rescheduleFollowUp(id: string, from: Date, next: Date): Promise<void> {
    await this.db
      .updateTable("channel_follow_ups")
      .set({ fire_at: next })
      .where("id", "=", id)
      .where("fire_at", "=", from)
      .execute();
  }

  async markFollowUpFired(id: string): Promise<void> {
    await this.db
      .updateTable("channel_follow_ups")
      .set({ fired_at: new Date() })
      .where("id", "=", id)
      .where("fired_at", "is", null)
      .execute();
  }
}

type Db = Kysely<Database> | Transaction<Database>;

/** How often a batch is applied before its failure is the caller's. */
const INGEST_ATTEMPTS = 3;

const isForeignKeyViolation = (err: unknown) => hasCode(err, "23503");
const isUniqueViolation = (err: unknown) => hasCode(err, "23505");

/**
 * A person sets visibility: no label rule changes it from then on.
 * Conversations not stored are skipped.
 */
async function setVisibility(
  db: Db,
  connectionId: string,
  rows: { id: string; visibility: ChannelVisibility }[],
): Promise<void> {
  if (rows.length === 0) return;
  await sql`
    UPDATE channels.conversations AS c
    SET visibility = v.visibility, visibility_source = 'manual'
    FROM (VALUES ${sql.join(rows.map((r) => sql`(${r.id}, ${r.visibility})`))})
      AS v(external_id, visibility)
    WHERE c.connection_id = ${connectionId}
      AND c.external_id = v.external_id
      AND (c.visibility, c.visibility_source)
        IS DISTINCT FROM (v.visibility, 'manual')
  `.execute(db);
}

/**
 * The ids of these labels in an org, creating keys and values it lacks.
 * Keyed by `pairKey`.
 */
async function ensureLabels(
  db: Db,
  organizationId: string,
  labels: ChannelLabelInput[],
): Promise<Map<string, ChannelLabel>> {
  const found = new Map<string, ChannelLabel>();
  if (labels.length === 0) return found;
  // Sorted, so concurrent ingests take the unique-index locks in one order.
  const keys = [...new Set(labels.map((l) => l.key))].sort();
  await db
    .insertInto("channels.label_keys")
    .values(
      keys.map((key) => ({
        id: generatePrefixedId("chlk"),
        organization_id: organizationId,
        key,
      })),
    )
    .onConflict((oc) => oc.columns(["organization_id", "key"]).doNothing())
    .execute();
  const keyRows = await db
    .selectFrom("channels.label_keys")
    .select(["id", "key"])
    .where("organization_id", "=", organizationId)
    .where("key", "in", keys)
    .execute();
  const keyId = new Map(keyRows.map((k) => [k.key, k.id]));
  const pairs = lastByKey(labels, pairKey)
    .sort((a, b) => pairKey(a).localeCompare(pairKey(b)))
    .flatMap((l) => {
      const id = keyId.get(l.key);
      return id ? [{ ...l, keyId: id }] : [];
    });
  if (pairs.length === 0) return found;
  await db
    .insertInto("channels.label_values")
    .values(
      pairs.map((p) => ({
        id: generatePrefixedId("chlv"),
        key_id: p.keyId,
        organization_id: organizationId,
        value: p.value,
      })),
    )
    .onConflict((oc) => oc.columns(["key_id", "value"]).doNothing())
    .execute();
  const valueRows = await db
    .selectFrom("channels.label_values as v")
    .innerJoin("channels.label_keys as k", "k.id", "v.key_id")
    .select(["v.id as value_id", "v.value", "k.id as key_id", "k.key"])
    .where("v.organization_id", "=", organizationId)
    .where(
      sql<boolean>`(v.key_id, v.value) in (${sql.join(
        pairs.map((p) => sql`(${p.keyId}, ${p.value})`),
      )})`,
    )
    .execute();
  for (const r of valueRows) found.set(pairKey(r), r);
  return found;
}

/**
 * Replace the labels ingestion set on these conversations (all stored, in
 * the same transaction). Labels a person set are never touched; one that the
 * source also sends stays the person's, and one a label rule gives stays the
 * rule's.
 */
async function replaceIngestLabels(
  db: Db,
  organizationId: string,
  connectionId: string,
  labelled: Map<string, ChannelLabelInput[]>,
): Promise<void> {
  if (labelled.size === 0) return;
  const ids = await ensureLabels(
    db,
    organizationId,
    [...labelled.values()].flat(),
  );
  await db
    .updateTable("channels.conversation_labels")
    .set({ rule_state: "made" })
    .where("connection_id", "=", connectionId)
    .where("source", "=", "ingest")
    .where("rule_state", "=", "matched")
    .where("conversation_id", "in", [...labelled.keys()])
    .execute();
  await db
    .deleteFrom("channels.conversation_labels")
    .where("connection_id", "=", connectionId)
    .where("source", "=", "ingest")
    .where("rule_state", "is", null)
    .where("conversation_id", "in", [...labelled.keys()])
    .execute();
  const rows = [...labelled].flatMap(([conversationId, labels]) =>
    lastByKey(labels, pairKey).flatMap((l) => {
      const label = ids.get(pairKey(l));
      return label
        ? [
            {
              connection_id: connectionId,
              conversation_id: conversationId,
              label_value_id: label.value_id,
              organization_id: organizationId,
              source: "ingest" as const,
            },
          ]
        : [];
    }),
  );
  if (rows.length === 0) return;
  await db
    .insertInto("channels.conversation_labels")
    .values(rows)
    .onConflict((oc) =>
      oc
        .columns(["connection_id", "conversation_id", "label_value_id"])
        .doUpdateSet({ rule_state: "matched" })
        .where(sql<boolean>`conversation_labels.rule_state = 'made'`),
    )
    .execute();
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);
const iso = (d: Date | string) => new Date(d).toISOString();
const isoOrNull = (d: Date | string | null) => (d ? iso(d) : null);

function connectionOf(row: {
  id: string;
  source: string;
  external_id: string;
  name: string | null;
  kind: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  last_event_at: Date | null;
  virtual_origin_id: string | null;
}): ChannelConnection {
  return {
    id: row.id,
    source: row.source,
    external_id: row.external_id,
    name: row.name,
    kind: row.kind,
    created_by: row.created_by,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    last_event_at: isoOrNull(row.last_event_at),
    virtual: row.virtual_origin_id !== null,
  };
}

function messageOf(row: {
  connection_id: string;
  conversation_id: string;
  external_id: string;
  author_id: string | null;
  author_name: string | null;
  person_name: string | null;
  person_avatar_path: string | null;
  ts: Date;
  text: string | null;
  derived_text: string | null;
  kind: string | null;
  reply_to: string | null;
  thread_id: string | null;
  attachments: unknown;
  offset_ms: number | null;
  duration_ms: number | null;
  edited_at: Date | null;
  deleted_at: Date | null;
  raw: unknown;
}): ChannelMessage {
  return {
    connection_id: row.connection_id,
    conversation_id: row.conversation_id,
    id: row.external_id,
    author_id: row.author_id,
    author_name: row.author_name ?? row.person_name,
    ts: iso(row.ts),
    text: row.text,
    derived_text: row.derived_text,
    kind: row.kind,
    reply_to: row.reply_to,
    thread_id: row.thread_id,
    attachments: row.attachments,
    offset_ms: row.offset_ms,
    duration_ms: row.duration_ms,
    edited_at: isoOrNull(row.edited_at),
    deleted_at: isoOrNull(row.deleted_at),
    withheld:
      typeof row.raw === "object" &&
      row.raw !== null &&
      (row.raw as { withheld?: unknown }).withheld === true,
    author_avatar_path: row.person_avatar_path,
    issue: issueOf(row.kind, row.raw),
  };
}
