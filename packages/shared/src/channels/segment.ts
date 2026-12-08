/**
 * Segmentation of a channel conversation: does a new message continue a
 * segment of the conversation or start one? A segment is what a
 * `channel_message` trigger maps to one Studio thread, so a group chat that
 * talks for months doesn't become one endless thread.
 *
 * Pure and deterministic: the caller loads the segments it knows about and
 * resolves the replied-to message's segment; this decides. The first rule
 * that matches wins:
 *
 * 1. Platform thread: a message in a Slack/Google Chat thread belongs to that
 *    thread's segment. Where a top-level message starts its own platform
 *    thread (a Slack channel), it anchors a new segment.
 * 2. Pending question: the open segment's run asked this author (or anyone,
 *    in conversation scope) a question, so the message is the answer.
 * 3. Reply chain: a reply to or quote of a message in a segment continues it,
 *    even after the idle gap closed it.
 * 4. Idle gap: the open segment had a message less than `idle_gap_s` ago.
 * 5. Otherwise a new segment, anchored at the message itself.
 */
import { threadOf, threadRootId } from "./threads.ts";

export interface SegmentationConfig {
  /** A platform thread (Slack, Google Chat) is always one segment. */
  native_threads: boolean;
  /** A reply to or quote of a message in a segment continues that segment. */
  follow_replies: boolean;
  /**
   * No message in the open segment for longer than this → a new segment.
   * Null never splits: one segment per conversation (or per author).
   */
  idle_gap_s: number | null;
  /**
   * Whether the open segment is the whole conversation's or each author's.
   * With "author", messages whose author is unknown share one segment.
   */
  scope: "conversation" | "author";
}

export interface SegmentMessage {
  id: string;
  conversation_id: string;
  author_id: string | null;
  /** ISO timestamp. */
  ts: string;
  /** The platform thread, as the hub stores it. */
  thread_id: string | null;
  /** The message this one replies to or quotes. */
  reply_to: string | null;
}

export interface SegmentConversation {
  connection_id: string;
  /** A top-level message starts its own platform thread here (a Slack channel). */
  top_level_threads: boolean;
}

export interface SegmentState {
  key: string;
  /** Whose segment it is, in "author" scope. Null in "conversation" scope. */
  scope_author_id: string | null;
  /** A platform thread's segment: only messages in that thread join it. */
  native_thread: boolean;
  /** ISO timestamp of its latest message. */
  last_message_at: string;
  /** The run is waiting on this person's answer to the agent's question. */
  awaiting_answer_from: string | null;
}

export interface SegmentInput {
  message: SegmentMessage;
  conversation: SegmentConversation;
  /**
   * The conversation's open segments, plus the segment of the message's
   * platform thread when it has one.
   */
  segments: SegmentState[];
  /** The segment the message in `reply_to` belongs to, if any. */
  replied_segment_key: string | null;
}

export type SegmentDecision =
  | {
      kind: "continue";
      key: string;
      why: "native_thread" | "reply" | "pending_question" | "within_gap";
    }
  | {
      kind: "new";
      key: string;
      why: "native_thread" | "gap" | "first";
      /** What the new segment's `scope_author_id` is. */
      scope_author_id: string | null;
    };

/** Stable: the same anchor message always gives the same key. */
export const segmentKey = (
  connectionId: string,
  conversationId: string,
  anchorMessageId: string,
) => `chseg:${connectionId}:${conversationId}:${anchorMessageId}`;

/** An unparseable timestamp sorts first and proves no gap. */
const time = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
};

export function segmentMessage(
  config: SegmentationConfig,
  input: SegmentInput,
): SegmentDecision {
  const { message, conversation, segments } = input;
  const key = (anchor: string) =>
    segmentKey(conversation.connection_id, message.conversation_id, anchor);

  if (config.native_threads) {
    const thread = threadOf(message);
    if (thread) {
      const k = key(threadRootId(thread));
      return segments.some((s) => s.key === k)
        ? { kind: "continue", key: k, why: "native_thread" }
        : { kind: "new", key: k, why: "native_thread", scope_author_id: null };
    }
    if (conversation.top_level_threads) {
      return {
        kind: "new",
        key: key(message.id),
        why: "native_thread",
        scope_author_id: null,
      };
    }
  }

  const scopeAuthor = config.scope === "author" ? message.author_id : null;
  let open: SegmentState | null = null;
  for (const s of segments) {
    if (s.native_thread || s.scope_author_id !== scopeAuthor) continue;
    if (!open || time(s.last_message_at) > time(open.last_message_at)) open = s;
  }

  if (
    open?.awaiting_answer_from &&
    (config.scope === "conversation" ||
      open.awaiting_answer_from === message.author_id)
  ) {
    return { kind: "continue", key: open.key, why: "pending_question" };
  }

  if (config.follow_replies && input.replied_segment_key) {
    return { kind: "continue", key: input.replied_segment_key, why: "reply" };
  }

  if (open) {
    const elapsed = time(message.ts) - time(open.last_message_at);
    if (
      config.idle_gap_s === null ||
      !Number.isFinite(elapsed) ||
      elapsed < config.idle_gap_s * 1000
    ) {
      return { kind: "continue", key: open.key, why: "within_gap" };
    }
  }

  return {
    kind: "new",
    key: key(message.id),
    why: open ? "gap" : "first",
    scope_author_id: scopeAuthor,
  };
}
