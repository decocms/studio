import { describe, expect, test } from "bun:test";
import {
  type SegmentationConfig,
  type SegmentInput,
  type SegmentState,
  segmentKey,
  segmentMessage,
} from "./segment.ts";

const CONN = "chan_1";
const GROUP = "group-1";
const HOUR = 3600;

const config = (
  over: Partial<SegmentationConfig> = {},
): SegmentationConfig => ({
  native_threads: true,
  follow_replies: true,
  idle_gap_s: HOUR,
  scope: "conversation",
  ...over,
});

const key = (anchor: string, conversation = GROUP) =>
  segmentKey(CONN, conversation, anchor);

const segment = (over: Partial<SegmentState> = {}): SegmentState => ({
  key: key("m0"),
  scope_author_id: null,
  native_thread: false,
  last_message_at: "2026-12-01T10:00:00.000Z",
  awaiting_answer_from: null,
  ...over,
});

const input = (
  over: {
    message?: Partial<SegmentInput["message"]>;
    conversation?: Partial<SegmentInput["conversation"]>;
    segments?: SegmentState[];
    replied_segment_key?: string | null;
  } = {},
): SegmentInput => ({
  message: {
    id: "m1",
    conversation_id: GROUP,
    author_id: "alice",
    ts: "2026-12-01T10:30:00.000Z",
    thread_id: null,
    reply_to: null,
    ...over.message,
  },
  conversation: {
    connection_id: CONN,
    top_level_threads: false,
    ...over.conversation,
  },
  segments: over.segments ?? [],
  replied_segment_key: over.replied_segment_key ?? null,
});

describe("segmentKey", () => {
  test("is the same for the same anchor and distinct across conversations", () => {
    expect(segmentKey("c", "g", "m")).toBe("chseg:c:g:m");
    expect(segmentKey("c", "g", "m")).toBe(segmentKey("c", "g", "m"));
    expect(segmentKey("c", "g1", "m")).not.toBe(segmentKey("c", "g2", "m"));
  });
});

describe("segmentMessage", () => {
  test("the first message of a conversation starts a segment anchored at itself", () => {
    expect(segmentMessage(config(), input())).toEqual({
      kind: "new",
      key: key("m1"),
      why: "first",
      scope_author_id: null,
    });
  });

  describe("idle gap", () => {
    test("a message within the gap continues the open segment", () => {
      expect(
        segmentMessage(config(), input({ segments: [segment()] })),
      ).toEqual({ kind: "continue", key: key("m0"), why: "within_gap" });
    });

    test("a message after the gap starts a new segment", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { ts: "2026-12-01T11:00:00.000Z" },
          segments: [segment()],
        }),
      );
      expect(decision).toEqual({
        kind: "new",
        key: key("m1"),
        why: "gap",
        scope_author_id: null,
      });
    });

    test("a null gap never splits", () => {
      const decision = segmentMessage(
        config({ idle_gap_s: null }),
        input({
          message: { ts: "2027-06-01T10:00:00.000Z" },
          segments: [segment()],
        }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key("m0"),
        why: "within_gap",
      });
    });

    test("the most recent open segment is the one that continues", () => {
      const decision = segmentMessage(
        config(),
        input({
          segments: [
            segment({
              key: key("old"),
              last_message_at: "2026-11-30T10:00:00.000Z",
            }),
            segment({
              key: key("recent"),
              last_message_at: "2026-12-01T10:20:00.000Z",
            }),
            segment({
              key: key("older"),
              last_message_at: "2026-11-29T10:00:00.000Z",
            }),
          ],
        }),
      );
      expect(decision).toMatchObject({ kind: "continue", key: key("recent") });
    });

    test("a message older than the segment's latest still continues it", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { ts: "2026-12-01T09:00:00.000Z" },
          segments: [segment()],
        }),
      );
      expect(decision).toMatchObject({ kind: "continue", key: key("m0") });
    });

    test("an unparseable timestamp proves no gap", () => {
      expect(
        segmentMessage(
          config(),
          input({ message: { ts: "not a date" }, segments: [segment()] }),
        ),
      ).toMatchObject({ kind: "continue", key: key("m0") });
      expect(
        segmentMessage(
          config(),
          input({ segments: [segment({ last_message_at: "" })] }),
        ),
      ).toMatchObject({ kind: "continue", key: key("m0") });
    });

    test("a zero gap splits every message", () => {
      const decision = segmentMessage(
        config({ idle_gap_s: 0 }),
        input({ segments: [segment()] }),
      );
      expect(decision).toMatchObject({ kind: "new", why: "gap" });
    });
  });

  describe("scope", () => {
    const alices = segment({ key: key("a0"), scope_author_id: "alice" });
    const bobs = segment({
      key: key("b0"),
      scope_author_id: "bob",
      last_message_at: "2026-12-01T10:25:00.000Z",
    });

    test("in author scope, each author continues their own segment", () => {
      const decision = segmentMessage(
        config({ scope: "author" }),
        input({ segments: [alices, bobs] }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key("a0"),
        why: "within_gap",
      });
    });

    test("in author scope, a new author starts a segment of their own", () => {
      const decision = segmentMessage(
        config({ scope: "author" }),
        input({ message: { author_id: "carol" }, segments: [alices, bobs] }),
      );
      expect(decision).toEqual({
        kind: "new",
        key: key("m1"),
        why: "first",
        scope_author_id: "carol",
      });
    });

    test("in author scope, unknown authors share one segment", () => {
      const unknown = segment({ key: key("u0"), scope_author_id: null });
      const decision = segmentMessage(
        config({ scope: "author" }),
        input({ message: { author_id: null }, segments: [alices, unknown] }),
      );
      expect(decision).toMatchObject({ kind: "continue", key: key("u0") });
    });

    test("in conversation scope, segments of an author scope are not open ones", () => {
      const decision = segmentMessage(config(), input({ segments: [alices] }));
      expect(decision).toMatchObject({ kind: "new", why: "first" });
    });
  });

  describe("pending question", () => {
    const asked = segment({
      last_message_at: "2026-11-01T10:00:00.000Z",
      awaiting_answer_from: "alice",
    });

    test("the asked author's next message answers, however late", () => {
      expect(segmentMessage(config(), input({ segments: [asked] }))).toEqual({
        kind: "continue",
        key: key("m0"),
        why: "pending_question",
      });
    });

    test("in conversation scope, anyone's message answers", () => {
      const decision = segmentMessage(
        config(),
        input({ message: { author_id: "bob" }, segments: [asked] }),
      );
      expect(decision).toMatchObject({ why: "pending_question" });
    });

    test("in author scope, only the asked author answers", () => {
      const theirs = { ...asked, scope_author_id: "bob" };
      const decision = segmentMessage(
        config({ scope: "author" }),
        input({ message: { author_id: "bob" }, segments: [theirs] }),
      );
      expect(decision).toMatchObject({ kind: "new", why: "gap" });
    });

    test("wins over a reply to another segment", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { reply_to: "x" },
          segments: [asked],
          replied_segment_key: key("other"),
        }),
      );
      expect(decision).toMatchObject({
        key: key("m0"),
        why: "pending_question",
      });
    });
  });

  describe("reply chain", () => {
    test("a reply continues the replied message's segment, even past the gap", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { ts: "2026-12-02T10:00:00.000Z", reply_to: "bot-msg" },
          segments: [segment()],
          replied_segment_key: key("yesterday"),
        }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key("yesterday"),
        why: "reply",
      });
    });

    test("is ignored when follow_replies is off", () => {
      const decision = segmentMessage(
        config({ follow_replies: false }),
        input({
          message: { reply_to: "bot-msg" },
          replied_segment_key: key("yesterday"),
        }),
      );
      expect(decision).toMatchObject({ kind: "new", why: "first" });
    });
  });

  describe("platform thread", () => {
    const SPACE = "spaces/S";
    const gchat = (thread: string, n: string) => ({
      id: `${SPACE}/messages/${thread}.${n}`,
      conversation_id: SPACE,
      thread_id: `${SPACE}/threads/${thread}`,
    });

    test("a Google Chat thread's first message anchors its segment", () => {
      const decision = segmentMessage(
        config(),
        input({ message: gchat("t", "t") }),
      );
      expect(decision).toEqual({
        kind: "new",
        key: key(`${SPACE}/messages/t.t`, SPACE),
        why: "native_thread",
        scope_author_id: null,
      });
    });

    test("a reply in the thread continues its segment", () => {
      const thread = segment({
        key: key(`${SPACE}/messages/t.t`, SPACE),
        native_thread: true,
      });
      const decision = segmentMessage(
        config(),
        input({ message: gchat("t", "r1"), segments: [thread] }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key(`${SPACE}/messages/t.t`, SPACE),
        why: "native_thread",
      });
    });

    test("a reply to a thread whose segment is unknown still gets the thread's key", () => {
      const decision = segmentMessage(
        config(),
        input({ message: gchat("t", "r1") }),
      );
      expect(decision).toMatchObject({
        kind: "new",
        key: key(`${SPACE}/messages/t.t`, SPACE),
      });
    });

    test("a top-level Slack channel message anchors its own segment", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { id: "C01/1795460765.489349", conversation_id: "C01" },
          conversation: { top_level_threads: true },
          segments: [segment({ key: key("m0", "C01") })],
        }),
      );
      expect(decision).toEqual({
        kind: "new",
        key: key("C01/1795460765.489349", "C01"),
        why: "native_thread",
        scope_author_id: null,
      });
    });

    test("a Slack reply joins the segment its first message anchored", () => {
      const root = "C01/1795460765.489349";
      const decision = segmentMessage(
        config(),
        input({
          message: {
            id: "C01/1795460800.000100",
            conversation_id: "C01",
            thread_id: root,
          },
          conversation: { top_level_threads: true },
          segments: [segment({ key: key(root, "C01"), native_thread: true })],
        }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key(root, "C01"),
        why: "native_thread",
      });
    });

    test("wins over a pending question and a reply", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { ...gchat("t", "r1"), reply_to: "x" },
          segments: [segment({ awaiting_answer_from: "alice" })],
          replied_segment_key: key("other"),
        }),
      );
      expect(decision).toMatchObject({ why: "native_thread" });
    });

    test("a thread that is the conversation itself falls through to the gap", () => {
      const decision = segmentMessage(
        config(),
        input({
          message: { thread_id: GROUP },
          segments: [segment()],
        }),
      );
      expect(decision).toMatchObject({ kind: "continue", why: "within_gap" });
    });

    test("a thread's segment is never the open segment of messages outside it", () => {
      const decision = segmentMessage(
        config(),
        input({ segments: [segment({ native_thread: true })] }),
      );
      expect(decision).toMatchObject({ kind: "new", why: "first" });
    });

    test("with native_threads off, thread messages follow the gap", () => {
      const decision = segmentMessage(
        config({ native_threads: false }),
        input({
          message: gchat("t", "r1"),
          conversation: { top_level_threads: true },
          segments: [segment({ key: key("m0", SPACE) })],
        }),
      );
      expect(decision).toEqual({
        kind: "continue",
        key: key("m0", SPACE),
        why: "within_gap",
      });
    });
  });
});
