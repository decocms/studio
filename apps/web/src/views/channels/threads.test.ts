import { describe, expect, test } from "bun:test";
import { en } from "@/i18n/en/index.ts";
import { interpolate } from "@/i18n/interpolate.ts";
import type { TFunction } from "@/i18n/use-t.ts";
import {
  groupThreads,
  mergeThreadRows,
  type StreamItem,
  threadedChat,
  threadStartedAt,
} from "./threads.ts";
import type { MessageRow } from "./to-chat.ts";

const t: TFunction = (key, vars) => interpolate(en[key], vars);

const SPACE = "spaces/space-1";

const row = (over: Partial<MessageRow>): MessageRow => ({
  connection_id: "chan_1",
  conversation_id: SPACE,
  id: "m1",
  author_id: null,
  author_name: null,
  ts: "2026-11-27T12:00:00.000Z",
  text: null,
  derived_text: null,
  kind: null,
  reply_to: null,
  thread_id: null,
  attachments: null,
  offset_ms: null,
  duration_ms: null,
  edited_at: null,
  deleted_at: null,
  withheld: false,
  author_avatar_path: null,
  author_avatar_url: null,
  issue: null,
  ...over,
});

/** A Google Chat message: thread `t`, message `t.<n>` (the first is `t.t`). */
const gchat = (
  thread: string,
  n: string,
  ts: string,
  over: Partial<MessageRow> = {},
) =>
  row({
    id: `${SPACE}/messages/${thread}.${n}`,
    thread_id: `${SPACE}/threads/${thread}`,
    ts,
    text: `${thread}.${n}`,
    ...over,
  });

/** Rows newest first, as the tool returns them. */
const newestFirst = (rows: MessageRow[]) =>
  [...rows].sort((a, b) => (a.ts < b.ts ? 1 : -1));

const shape = (stream: StreamItem[]) =>
  stream.map((it) =>
    it.type === "stub"
      ? `stub ${it.thread.id.split("/").at(-1)} (${it.thread.replies.length})`
      : it.thread
        ? `${it.row.text} (${it.thread.replies.length})`
        : (it.row.text ?? ""),
  );

describe("threadStartedAt", () => {
  test("reads a Slack thread's timestamp", () => {
    expect(threadStartedAt("C01/1795460765.489349")).toBe(
      new Date(1795460765 * 1000).toISOString(),
    );
  });

  test("knows nothing of a Google Chat or Discord thread", () => {
    expect(threadStartedAt("spaces/S/threads/abc")).toBeNull();
    expect(threadStartedAt("1570163067646382112")).toBeNull();
  });
});

describe("groupThreads", () => {
  test("folds replies under their first message, which keeps its place", () => {
    const rows = newestFirst([
      gchat("a", "a", "2026-11-23T10:00:00.000Z"),
      gchat("b", "b", "2026-11-24T10:00:00.000Z"),
      gchat("a", "r1", "2026-11-25T10:00:00.000Z"),
      gchat("c", "c", "2026-11-26T10:00:00.000Z"),
      gchat("a", "r2", "2026-11-27T10:00:00.000Z"),
    ]);
    const { stream, threads } = groupThreads(rows);
    expect(shape(stream)).toEqual(["a.a (2)", "b.b", "c.c"]);
    const a = threads.get(`${SPACE}/threads/a`);
    expect(a?.replies.map((m) => m.text)).toEqual(["a.r1", "a.r2"]);
    expect(a?.lastTs).toBe("2026-11-27T10:00:00.000Z");
    expect(a?.root?.text).toBe("a.a");
  });

  test("a thread of one message is a plain message", () => {
    const rows = newestFirst([
      gchat("a", "a", "2026-11-23T10:00:00.000Z"),
      gchat("b", "b", "2026-11-24T10:00:00.000Z"),
    ]);
    const { stream, threads } = groupThreads(rows);
    expect(shape(stream)).toEqual(["a.a", "b.b"]);
    expect(threads.size).toBe(0);
  });

  test("replies whose first message isn't loaded show as one stub, at the latest reply", () => {
    const rows = newestFirst([
      gchat("old", "r1", "2026-11-24T10:00:00.000Z"),
      gchat("b", "b", "2026-11-25T10:00:00.000Z"),
      gchat("old", "r2", "2026-11-26T10:00:00.000Z"),
      gchat("c", "c", "2026-11-27T10:00:00.000Z"),
    ]);
    const { stream } = groupThreads(rows);
    expect(shape(stream)).toEqual(["b.b", "stub old (2)", "c.c"]);
  });

  test("a single reply to an old thread is a stub too", () => {
    const { stream } = groupThreads([
      gchat("old", "r1", "2026-11-27T10:00:00.000Z"),
    ]);
    expect(shape(stream)).toEqual(["stub old (1)"]);
  });

  test("messages without a thread (WhatsApp) stay as they are, in order", () => {
    const rows = newestFirst([
      row({ id: "w1", text: "one", ts: "2026-11-25T10:00:00.000Z" }),
      row({
        id: "w2",
        text: "two",
        reply_to: "w1",
        ts: "2026-11-26T10:00:00.000Z",
      }),
    ]);
    expect(shape(groupThreads(rows).stream)).toEqual(["one", "two"]);
  });

  test("a Slack first message without a thread_id still takes its replies", () => {
    const rows = newestFirst([
      row({ id: "C1/100.1", text: "root", ts: "2026-11-25T10:00:00.000Z" }),
      row({
        id: "C1/100.2",
        text: "reply",
        thread_id: "C1/100.1",
        ts: "2026-11-26T10:00:00.000Z",
      }),
    ]);
    expect(shape(groupThreads(rows).stream)).toEqual(["root (1)"]);
  });

  test("a conversation that is itself the thread (Discord) isn't folded", () => {
    const rows = newestFirst(
      ["1", "2", "3"].map((n) =>
        row({
          id: `90${n}`,
          conversation_id: "900",
          thread_id: "900",
          text: n,
          ts: `2026-11-2${n}T10:00:00.000Z`,
        }),
      ),
    );
    expect(shape(groupThreads(rows).stream)).toEqual(["1", "2", "3"]);
  });
});

describe("threadedChat", () => {
  test("puts the count, the last reply and the repliers on the first message", () => {
    const rows = newestFirst([
      gchat("a", "a", "2026-11-23T10:00:00.000Z", { author_id: "u1" }),
      gchat("a", "r1", "2026-11-24T10:00:00.000Z", {
        author_id: "u2",
        author_name: "Bea Example",
      }),
      gchat("a", "r2", "2026-11-25T10:00:00.000Z", {
        author_id: "u3",
        author_name: "Caio Example",
      }),
      gchat("a", "r3", "2026-11-26T10:00:00.000Z", {
        author_id: "u2",
        author_name: "Bea Example",
      }),
    ]);
    const { messages } = threadedChat(rows, t);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.thread).toEqual({
      id: `${SPACE}/threads/a`,
      count: 3,
      lastTs: "2026-11-26T10:00:00.000Z",
      people: [
        { id: "u2", name: "Bea Example", handle: null },
        { id: "u3", name: "Caio Example", handle: null },
      ],
      startedAt: "2026-11-23T10:00:00.000Z",
    });
  });

  test("a stub stands where its latest reply was, with no author", () => {
    const rows = newestFirst([
      gchat("old", "r1", "2026-11-26T10:00:00.000Z"),
      gchat("b", "b", "2026-11-27T10:00:00.000Z"),
    ]);
    const [stub, b] = threadedChat(rows, t).messages;
    expect(stub).toMatchObject({
      id: `thread:${SPACE}/threads/old`,
      ts: "2026-11-26T10:00:00.000Z",
      author: null,
      stub: true,
      thread: { count: 1, startedAt: null },
    });
    expect(b?.text).toBe("b.b");
  });

  test("a quote keeps resolving, even to a reply folded into its thread", () => {
    const rows = newestFirst([
      gchat("a", "a", "2026-11-23T10:00:00.000Z"),
      gchat("a", "r1", "2026-11-24T10:00:00.000Z", {
        author_name: "Bea Example",
      }),
      gchat("b", "b", "2026-11-25T10:00:00.000Z", {
        reply_to: `${SPACE}/messages/a.r1`,
      }),
    ]);
    const b = threadedChat(rows, t).messages.at(-1);
    expect(b?.reply).toEqual({ author: "Bea Example", text: "a.r1" });
  });
});

describe("mergeThreadRows", () => {
  test("keeps each message once, newest first, the fetched copy winning", () => {
    const loaded = [
      gchat("a", "r1", "2026-11-24T10:00:00.000Z"),
      gchat("a", "a", "2026-11-23T10:00:00.000Z"),
    ];
    const fetched = [
      gchat("a", "r1", "2026-11-24T10:00:00.000Z", { text: "edited" }),
      gchat("a", "a", "2026-11-23T10:00:00.000Z"),
      gchat("a", "r0", "2026-11-23T11:00:00.000Z"),
    ];
    expect(mergeThreadRows(loaded, fetched).map((m) => m.text)).toEqual([
      "edited",
      "a.r0",
      "a.a",
    ]);
  });
});

describe("Jira issues as threads", () => {
  const BOARD = "board:1";
  const jira = (id: string, ts: string, over: Partial<MessageRow> = {}) =>
    row({
      conversation_id: BOARD,
      id,
      thread_id: "issue:10001",
      ts,
      text: id,
      ...over,
    });

  test("an issue's root is its thread's first message: the rest fold under it", () => {
    const rows = newestFirst([
      jira("issue:10001", "2026-11-23T10:00:00.000Z", { kind: "issue" }),
      jira("comment:1", "2026-11-24T10:00:00.000Z", { kind: "comment" }),
      jira("change:1", "2026-11-25T10:00:00.000Z", { kind: "event" }),
      jira("issue:10002", "2026-11-26T10:00:00.000Z", {
        kind: "issue",
        thread_id: "issue:10002",
      }),
    ]);
    const { stream, threads } = groupThreads(rows);
    expect(shape(stream)).toEqual(["issue:10001 (2)", "issue:10002"]);
    expect(threads.get("issue:10001")?.replies.map((m) => m.kind)).toEqual([
      "comment",
      "event",
    ]);
  });
});
