/**
 * A message trigger's config (`automation_triggers.params`) and
 * its filter. A message the filter accepts joins a segment of its
 * conversation (`../channels/segment.ts`); each segment is one Studio thread,
 * and a debounced turn carries the segment's new messages there.
 */
import { z } from "zod";

const Id = z.string().min(1).max(512);
const Ids = (max: number) => z.array(Id).min(1).max(max);

/** A file of the org's `home` volume, by its plain path. Not one in a
 *  member's own folder (`users/<id>/`): a conversation's thread is read by
 *  others. The turn checks the path it resolves to again. */
const InstructionFile = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) => !/^\/*users(\/|$)|(^|\/)\.\.?(\/|$)|[\\%]/.test(path),
    "Not a plain path, or a file in a member's personal folder",
  );

const SegmentationConfigSchema = z
  .object({
    /** A platform thread (Slack, Google Chat) is always one segment. */
    native_threads: z.boolean().default(true),
    /** A reply to a message of a segment continues it. */
    follow_replies: z.boolean().default(true),
    /**
     * No message in the open segment for this long starts a new one. Null
     * never splits: one segment per conversation, what the workers do today.
     */
    idle_gap_s: z
      .number()
      .int()
      .min(60)
      .max(30 * 24 * 3600)
      .nullable()
      .default(45 * 60),
    scope: z.enum(["conversation", "author"]).default("conversation"),
  })
  .strict();

const DebounceConfigSchema = z
  .object({
    /** Wait after the segment's last message before delivering. */
    quiet_ms: z.number().int().min(0).max(60_000).default(2_500),
    /** Deliver after this long even while messages keep coming. */
    max_wait_ms: z.number().int().min(0).max(120_000).default(10_000),
  })
  .strict();
export type DebounceConfig = z.infer<typeof DebounceConfigSchema>;

export const ChannelMessageTriggerConfigSchema = z
  .object({
    /** Channel connections; omitted = every connection of the org. */
    connection_ids: Ids(50).optional(),
    /** Conversations, as CHANNELS_CONVERSATION_LIST returns them. */
    conversation_ids: Ids(200).optional(),
    /** Conversations with any of these label values. */
    label_value_ids: Ids(50).optional(),
    /**
     * Which messages are for the connection's account:
     * - "addressed": a DM to it, a mention of it, or a reply to it;
     * - "mention_or_reply": only a mention or a reply (no plain DM);
     * - "any": every message (monitoring a group).
     */
    addressed: z
      .enum(["addressed", "mention_or_reply", "any"])
      .default("addressed"),
    author: z
      .object({
        /** Author ids at the source. */
        ids: Ids(100).optional(),
      })
      .strict()
      .optional(),
    text: z
      .object({
        /** Any of these, case-insensitive. */
        contains: z.array(z.string().min(1).max(200)).min(1).max(50),
      })
      .strict()
      .optional(),
    /** text, voice, image… (`channels.messages.kind`). */
    message_kinds: z.array(z.string().min(1).max(64)).min(1).max(20).optional(),
    /** A message older than this when it arrives (backfill, a late copy)
     *  starts nothing. */
    max_age_s: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 3600)
      .default(300),
    segmentation: SegmentationConfigSchema.default(() =>
      SegmentationConfigSchema.parse({}),
    ),
    debounce: DebounceConfigSchema.default(() =>
      DebounceConfigSchema.parse({}),
    ),
    /**
     * How a turn reaches the segment's thread: "queue" waits for the run
     * working there; "live_or_queue" joins a working sandbox run when it can.
     */
    delivery: z.enum(["queue", "live_or_queue"]).default("queue"),
    /**
     * A Studio thread a new segment continues instead of opening its own:
     * a chat that already holds the conversation's history. Taken only when
     * it is in the org, with the automation's agent, and started by the
     * automation's creator (whom its runs act as).
     */
    thread_id: Id.optional(),
    /**
     * Files of the org's `home` volume holding the automation's
     * instructions (a prompt, a skill's SKILL.md). Studio puts their current
     * text in a turn whenever they changed since the segment's thread last
     * got them, so a long conversation never answers from an old copy. A
     * file over 100 kB is left out, and so is one past 200 kB in all.
     */
    instruction_files: z.array(InstructionFile).min(1).max(10).optional(),
    /** Messages one conversation may start per minute, per automation. */
    per_conversation_per_minute: z.number().int().min(1).max(600).default(6),
  })
  .strict();

export type ChannelMessageTriggerConfig = z.infer<
  typeof ChannelMessageTriggerConfigSchema
>;

/**
 * The params of a `channel_trigger` on a conversational event (a message,
 * a Jira comment): the config above without `connection_ids`, since the
 * trigger's `connection_id` names its one connection, and `conversation`.
 *
 * `conversation` on: each event joins a segment of its conversation, one
 * Studio chat per segment, under the config above (debounce, caps,
 * `max_age_s`…). Off: each event the filter accepts starts one plain run
 * (segmentation, debounce, delivery, `thread_id`, `instruction_files` and
 * the per-minute rate don't apply). AUTOMATION_TRIGGER_ADD stores it as
 * written, on when left out; a trigger that stores neither starts nothing.
 */
export const ChannelMessageEventParamsSchema =
  ChannelMessageTriggerConfigSchema.omit({ connection_ids: true })
    .extend({ conversation: z.boolean().optional() })
    .strict();

/** A message as the filter sees it. */
export interface ChannelMessageFacts {
  /** The connection holding its conversation. */
  connectionId: string;
  conversationId: string;
  authorId: string | null;
  kind: string | null;
  text: string | null;
  replyTo: string | null;
  mentions: string[];
  /** The connection whose account it is addressed to; null when it isn't. */
  addressedConnectionId: string | null;
  /** The label values of its conversation. */
  labelValueIds: ReadonlySet<string>;
}

/** Whether the trigger's filter accepts the message. */
export function channelMessageMatches(
  config: ChannelMessageTriggerConfig,
  message: ChannelMessageFacts,
): boolean {
  const { connection_ids: connections } = config;
  if (connections && !connections.includes(message.connectionId)) {
    return false;
  }
  if (
    config.conversation_ids &&
    !config.conversation_ids.includes(message.conversationId)
  ) {
    return false;
  }
  if (
    config.label_value_ids &&
    !config.label_value_ids.some((id) => message.labelValueIds.has(id))
  ) {
    return false;
  }
  if (config.addressed !== "any") {
    const to = message.addressedConnectionId;
    if (!to || (connections && !connections.includes(to))) return false;
    if (
      config.addressed === "mention_or_reply" &&
      message.mentions.length === 0 &&
      !message.replyTo
    ) {
      return false;
    }
  }
  if (
    config.author?.ids &&
    (!message.authorId || !config.author.ids.includes(message.authorId))
  ) {
    return false;
  }
  if (config.text) {
    const text = message.text?.toLowerCase();
    if (
      !text ||
      !config.text.contains.some((s) => text.includes(s.toLowerCase()))
    ) {
      return false;
    }
  }
  if (
    config.message_kinds &&
    (!message.kind || !config.message_kinds.includes(message.kind))
  ) {
    return false;
  }
  return true;
}
