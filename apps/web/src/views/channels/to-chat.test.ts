import { describe, expect, test } from "bun:test";
import { en } from "@/i18n/en/index.ts";
import { interpolate } from "@/i18n/interpolate.ts";
import type { TFunction } from "@/i18n/use-t.ts";
import {
  homeFileUrl,
  issueStage,
  type MessageRow,
  toChat as toChatWith,
  toMedia,
} from "./to-chat.ts";

const t: TFunction = (key, vars) => interpolate(en[key], vars);
const toChat = (rows: MessageRow[], photoUrl?: (path: string) => string) =>
  toChatWith(rows, t, photoUrl);

const row = (over: Partial<MessageRow>): MessageRow => ({
  connection_id: "chan_1",
  conversation_id: "group-1",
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

describe("toChat", () => {
  test("gives an author the stored picture, through the org's file route", () => {
    const rows = [
      row({
        id: "m2",
        author_id: "users/42",
        author_name: "Ana Example",
        author_avatar_path: "channels/avatars/gchat/users~2F42",
      }),
      row({ id: "m1", author_id: "p-2", author_name: "Bob Example" }),
    ];
    const photos = (chat: ReturnType<typeof toChat>) =>
      chat.map((m) => m.author?.photo);
    expect(
      photos(toChat(rows, (path) => homeFileUrl("org one", path))),
    ).toEqual([
      undefined,
      "/api/org%20one/fs/home/read?path=channels%2Favatars%2Fgchat%2Fusers~2F42",
    ]);
    // No way to address the file: initials for everyone.
    expect(photos(toChat(rows))).toEqual([undefined, undefined]);
  });

  test("gives an author the picture address a connection added with a key sends", () => {
    const url = "/api/org-one/channels/connections/chan_1/files?path=p";
    const [m] = toChat([row({ author_id: "p-1", author_avatar_url: url })]);
    expect(m?.author?.photo).toBe(url);
  });

  test("turns the tool's newest-first rows into a conversation read oldest first", () => {
    const chat = toChat([
      row({ id: "m2", ts: "2026-11-27T12:01:00.000Z", text: "second" }),
      row({ id: "m1", text: "first" }),
    ]);
    expect(chat.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  test("names a WhatsApp author and puts their number beside the name", () => {
    const [m] = toChat([
      row({ author_id: "5511900000001@s.whatsapp.net", author_name: "Ana" }),
    ]);
    expect(m?.author).toEqual({
      id: "5511900000001@s.whatsapp.net",
      name: "Ana",
      handle: "+5511900000001",
    });
  });

  test("reads an author with only a phone id as the number", () => {
    const [m] = toChat([row({ author_id: "5511900000002" })]);
    expect(m?.author?.name).toBe("+5511900000002");
    expect(m?.author?.handle).toBeNull();
  });

  test("quotes the replied message when it is among the loaded ones", () => {
    const chat = toChat([
      row({ id: "m2", reply_to: "m1", text: "yes", author_name: "Bia" }),
      row({ id: "m1", text: "ship it?", author_name: "Ana" }),
    ]);
    expect(chat[1]?.reply).toEqual({ author: "Ana", text: "ship it?" });
    expect(toChat([row({ reply_to: "gone" })])[0]?.reply).toBeNull();
  });

  test("shows a voice note's transcript as its text, and under a caption as a note", () => {
    expect(toChat([row({ derived_text: "transcript" })])[0]).toMatchObject({
      text: "transcript",
      note: null,
    });
    expect(
      toChat([row({ text: "caption", derived_text: "transcript" })])[0],
    ).toMatchObject({ text: "caption", note: "transcript" });
  });

  test("marks a withheld message so the skin says its content was withheld", () => {
    expect(toChat([row({ withheld: true })])[0]).toMatchObject({
      withheld: true,
      text: null,
    });
  });

  test("names an author by the resolved name, without a handle when the id is no phone", () => {
    const [m] = toChat([
      row({ author_id: "person-0001", author_name: "Ana Example", text: "hi" }),
    ]);
    expect(m?.author).toEqual({
      id: "person-0001",
      name: "Ana Example",
      handle: null,
    });
  });

  test("marks a deco.chat line posted by an agent or by a bot", () => {
    const [agent, bot] = toChat([
      row({ id: "m2", author_name: "Example bot", kind: "bot", text: "hi" }),
      row({ id: "m1", author_name: "claude-3", kind: "agent", text: "on it" }),
    ]);
    expect(agent?.author).toMatchObject({ name: "claude-3", agent: true });
    expect(agent?.placeholder).toBeNull();
    expect(bot?.author).toMatchObject({ name: "Example bot", bot: true });
  });

  test("reads a system message with no content as the channel's notice", () => {
    const chat = toChat([
      row({ id: "m3", kind: "system", author_id: "person-0001" }),
      row({ id: "m2", kind: "system" }),
      row({
        id: "m1",
        kind: "system",
        author_id: "person-0001",
        author_name: "Ana Example",
      }),
    ]);
    expect(chat.map((m) => [m.system, m.author])).toEqual([
      ["Ana Example · group event", null],
      ["Group event", null],
      // An id that resolves to no name names no one.
      ["Group event", null],
    ]);
  });

  test("keeps a system message that says something as a message", () => {
    const [m] = toChat([row({ kind: "system", text: "Pinned a message" })]);
    expect(m?.system).toBeUndefined();
    expect(m).toMatchObject({ text: "Pinned a message", placeholder: null });
  });

  test("labels a message with no content by its kind", () => {
    const label = (over: Partial<MessageRow>) =>
      toChat([row(over)])[0]?.placeholder;
    expect(label({ kind: "sticker" })).toBe("Sticker");
    expect(label({ kind: "ptt" })).toBe("Audio");
    expect(label({ kind: "document" })).toBe("File");
    expect(label({ kind: "poll" })).toBe("Unsupported message");
    expect(label({ kind: null })).toBe("Unsupported message");
    // Something to show, or a reason it isn't shown: no label.
    expect(label({ kind: "sticker", text: "caption" })).toBeNull();
    expect(label({ kind: "sticker", derived_text: "described" })).toBeNull();
    expect(
      label({ kind: "sticker", attachments: [{ type: "sticker" }] }),
    ).toBeNull();
    expect(label({ kind: "sticker", withheld: true })).toBeNull();
    expect(
      label({ kind: "sticker", deleted_at: "2026-11-27T12:05:00.000Z" }),
    ).toBeNull();
  });

  test("marks deleted and edited messages and keeps a call's offset", () => {
    const [m] = toChat([
      row({
        deleted_at: "2026-11-27T12:05:00.000Z",
        edited_at: "2026-11-27T12:02:00.000Z",
        offset_ms: 83_000,
      }),
    ]);
    expect(m).toMatchObject({ deleted: true, edited: true, offsetMs: 83_000 });
  });
});

describe("toMedia", () => {
  test("a file kept in the org's files loads through the org's file route", () => {
    const path = "channels/media/whatsapp/g1~40g.us/m1/0.jpg";
    const copied = { type: "image/jpeg", path, media: { status: "copied" } };
    const fileUrl = (p: string) => homeFileUrl("org one", p);
    expect(toMedia([copied], fileUrl)[0]?.url).toBe(
      "/api/org%20one/fs/home/read?path=channels%2Fmedia%2Fwhatsapp%2Fg1~40g.us%2Fm1%2F0.jpg",
    );
    // A URL the source gave wins; no way to address the file leaves its name.
    expect(
      toMedia([{ ...copied, url: "https://x/y.jpg" }], fileUrl)[0]?.url,
    ).toBe("https://x/y.jpg");
    expect(toMedia([copied])[0]?.url).toBeNull();
    expect(toMedia([{ path: "notes/secret.md" }], fileUrl)[0]?.url).toBeNull();
    // Not there yet (or a share key, which gets no path): nothing to load.
    expect(
      toMedia(
        [{ type: "image/jpeg", media: { status: "pending" } }],
        fileUrl,
      )[0]?.url,
    ).toBeNull();
    expect(
      toChat([row({ attachments: [copied] })], fileUrl)[0]?.media?.[0]?.url,
    ).toContain("/fs/home/read?path=channels%2Fmedia%2F");
  });

  test("tells an attachment's kind by its type or mime and keeps its size", () => {
    expect(
      toMedia([
        { type: "image/jpeg", url: "https://x/y.jpg", size: 2048 },
        { type: "audio/ogg; codecs=opus" },
        { type: "sticker" },
        { name: "deck.pdf", type: "application/pdf" },
      ]),
    ).toEqual([
      {
        kind: "image",
        url: "https://x/y.jpg",
        name: null,
        bytes: 2048,
        durationS: null,
      },
      { kind: "audio", url: null, name: null, bytes: null, durationS: null },
      { kind: "sticker", url: null, name: null, bytes: null, durationS: null },
      {
        kind: "file",
        url: null,
        name: "deck.pdf",
        bytes: null,
        durationS: null,
      },
    ]);
  });

  test("reads no attachments as no media", () => {
    expect(toMedia(null)).toEqual([]);
  });
});

describe("toChat: Jira", () => {
  const issue: NonNullable<MessageRow["issue"]> = {
    key: "EX-1",
    url: "https://example.atlassian.net/browse/EX-1",
    status: "In Progress",
    status_category: "indeterminate",
    assignee: { id: "acct-bob", name: "Bob" },
    issue_type: "Bug",
    priority: "High",
  };
  const root = row({
    id: "issue:10001",
    thread_id: "issue:10001",
    kind: "issue",
    author_id: "acct-alice",
    author_name: "Alice",
    text: "**EX-1** Checkout button does nothing\n\nSteps:\n\n1. Open the cart",
    issue,
  });

  test("an issue's root reads as its card, the description as its text", () => {
    const [m] = toChat([root]);
    expect(m?.issue).toEqual({
      key: "EX-1",
      url: "https://example.atlassian.net/browse/EX-1",
      summary: "Checkout button does nothing",
      status: "In Progress",
      stage: "doing",
      assignee: { id: "acct-bob", name: "Bob" },
      type: "Bug",
      priority: "High",
    });
    expect(m?.text).toBe("Steps:\n\n1. Open the cart");
  });

  test("an issue without a description has no text", () => {
    const [m] = toChat([
      { ...root, text: "**EX-1** Checkout button does nothing" },
    ]);
    expect(m?.issue?.summary).toBe("Checkout button does nothing");
    expect(m?.text).toBeNull();
  });

  test("the assignee's picture comes from a loaded message of theirs", () => {
    const comment = row({
      id: "comment:1",
      kind: "comment",
      author_id: "acct-bob",
      author_name: "Bob",
      author_avatar_path: "channels/media/people/bob.png",
      text: "On it",
    });
    // Newest first in, oldest first out: the issue comes back first.
    const [card] = toChat([comment, root], (path) => `/files/${path}`);
    expect(card?.issue?.assignee?.photo).toBe(
      "/files/channels/media/people/bob.png",
    );
  });

  test("a withheld or deleted issue keeps no card", () => {
    expect(toChat([{ ...root, withheld: true }])[0]?.issue).toBeNull();
    expect(
      toChat([{ ...root, deleted_at: "2026-11-28T00:00:00.000Z" }])[0]?.issue,
    ).toBeNull();
  });

  test("a field change is a change line; a comment isn't", () => {
    const [change, comment] = toChat([
      row({ id: "comment:1", kind: "comment", text: "On it" }),
      row({
        id: "change:1",
        kind: "event",
        author_name: "Alice",
        text: "status: To Do → In Progress",
      }),
    ]);
    expect(change?.change).toBe(true);
    expect(change?.text).toBe("status: To Do → In Progress");
    expect(comment?.change).toBe(false);
  });

  test("status categories map to the badge's stage", () => {
    expect(issueStage("new")).toBe("todo");
    expect(issueStage("indeterminate")).toBe("doing");
    expect(issueStage("done")).toBe("done");
    expect(issueStage("undefined")).toBeNull();
    expect(issueStage("toString")).toBeNull();
    expect(issueStage(null)).toBeNull();
  });
});
