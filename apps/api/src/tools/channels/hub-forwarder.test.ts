import { describe, expect, test } from "bun:test";
import {
  type HubConversation,
  type HubMessage,
  attachMedia,
  rulesOf,
  takeInOrder,
  toEvents,
} from "./hub-forwarder";
import { makeMediaFetcher } from "./hub-media";

const conversation = (
  id: string,
  at: string,
  extra: Partial<HubConversation> = {},
): HubConversation => ({
  id: `whatsapp:${id}`,
  external_id: id,
  mirrored_at: at,
  kind: "group",
  title: null,
  parent_id: null,
  space: null,
  started_at: null,
  last_message_at: null,
  deleted_at: null,
  visibility: null,
  accounts: null,
  ...extra,
});

const message = (
  conv: string,
  id: string,
  at: string,
  extra: Partial<HubMessage> = {},
): HubMessage => ({
  id: `whatsapp:${conv}/${id}`,
  external_id: id,
  conversation_external_id: conv,
  mirrored_at: at,
  author_id: "whatsapp:p1",
  author_name: "Member One",
  ts: new Date("2026-11-01T10:00:00Z"),
  text: "hello",
  derived_text: null,
  kind: "text",
  reply_to: null,
  thread_id: null,
  attachments: null,
  offset_ms: null,
  duration_ms: null,
  edited_at: null,
  deleted_at: null,
  withheld: false,
  ...extra,
});

const T1 = "2026-11-01T10:00:00.000001Z";
const T2 = "2026-11-01T10:00:00.000002Z";

describe("takeInOrder", () => {
  test("merges both streams by (mirrored_at, id) and stops at the limit", () => {
    const convs = [conversation("c1", T1), conversation("c2", T2)];
    const msgs = [message("c1", "m1", T1), message("c1", "m2", T2)];
    const batch = takeInOrder(convs, msgs, 3);
    expect(batch.conversations.map((c) => c.external_id)).toEqual(["c1"]);
    expect(batch.messages.map((m) => m.external_id)).toEqual(["m1", "m2"]);
    expect(batch.cursor).toEqual({ at: T2, id: "whatsapp:c1/m2" });
  });

  test("has no cursor when there is nothing new", () => {
    expect(takeInOrder([], [], 10).cursor).toBeNull();
  });
});

describe("toEvents", () => {
  test("strips the hub's source prefix and keeps the ids at the source", () => {
    const events = toEvents("whatsapp", {
      conversations: [
        conversation("c1", T1, { parent_id: "whatsapp:parent", title: "Ops" }),
      ],
      messages: [message("c1", "m1", T1)],
      people: [
        { external_id: "p1", name: "Member One", email: null, phone: "+5500" },
      ],
    });
    expect(events).toEqual([
      {
        type: "conversation.upsert",
        conversation: expect.objectContaining({
          id: "c1",
          kind: "group",
          title: "Ops",
          parent_id: "parent",
        }),
      },
      {
        type: "person.upsert",
        person: {
          id: "p1",
          name: "Member One",
          email: undefined,
          phone: "+5500",
        },
      },
      {
        type: "message.upsert",
        message: expect.objectContaining({
          id: "m1",
          conversation_id: "c1",
          author_id: "p1",
          text: "hello",
          raw: { withheld: false },
        }),
      },
    ]);
  });

  test("a withheld message carries no content and says so", () => {
    const [event] = toEvents("whatsapp", {
      conversations: [],
      people: [],
      messages: [
        message("c1", "m1", T1, {
          withheld: true,
          derived_text: "transcript",
          attachments: [{ file_name: "a.jpg" }],
        }),
      ],
    });
    expect(event).toMatchObject({
      type: "message.upsert",
      message: {
        text: undefined,
        derived_text: undefined,
        attachments: undefined,
        raw: { withheld: true },
      },
    });
  });

  test("a deleted message is upserted, then deleted", () => {
    const deletedAt = new Date("2026-11-02T00:00:00Z");
    const events = toEvents("whatsapp", {
      conversations: [],
      people: [],
      messages: [message("c1", "m1", T1, { deleted_at: deletedAt })],
    });
    expect(events.map((e) => e.type)).toEqual([
      "message.upsert",
      "message.delete",
    ]);
    expect(events[1]).toEqual({
      type: "message.delete",
      message: { id: "m1", conversation_id: "c1", deleted_at: deletedAt },
    });
  });

  test("attachments keep the fields the ingest contract names, whatever the source called them", () => {
    const [event] = toEvents("discord", {
      conversations: [],
      people: [],
      messages: [
        message("c1", "m1", T1, {
          attachments: [
            { file_name: "a.ogg", mimetype: "audio/ogg", bytes: 10 },
            {
              filename: "b.png",
              content_type: "image/png",
              size: 5,
              url: "https://cdn.example/b.png",
            },
            "junk",
          ],
        }),
      ],
    });
    expect(
      event?.type === "message.upsert" && event.message.attachments,
    ).toEqual([
      { name: "a.ogg", type: "audio/ogg", size: 10, url: undefined },
      {
        name: "b.png",
        type: "image/png",
        size: 5,
        url: "https://cdn.example/b.png",
      },
    ]);
  });
});

describe("rulesOf", () => {
  test("only external stays external; pending and internal are internal", () => {
    expect(
      rulesOf(conversation("a", "t", { visibility: "external" })).visibility,
    ).toBe("external");
    expect(
      rulesOf(conversation("a", "t", { visibility: "internal" })).visibility,
    ).toBe("internal");
    expect(rulesOf(conversation("a", "t")).visibility).toBe("internal");
  });

  test("accounts become sorted, distinct `account` labels; blank ones are dropped", () => {
    expect(
      rulesOf(
        conversation("a", "t", { accounts: ["beta", "acme", "beta", " "] }),
      ).labels,
    ).toEqual([
      { key: "account", value: "acme" },
      { key: "account", value: "beta" },
    ]);
    expect(rulesOf(conversation("a", "t", { accounts: null })).labels).toEqual(
      [],
    );
  });

  test("conversation events carry them", () => {
    const [event] = toEvents("whatsapp", {
      conversations: [
        conversation("a", "t", { visibility: "external", accounts: ["acme"] }),
      ],
      messages: [],
      people: [],
    });
    expect(
      event?.type === "conversation.upsert" && event.conversation,
    ).toMatchObject({
      visibility: "external",
      labels: [{ key: "account", value: "acme" }],
    });
  });
});

describe("author and media", () => {
  test("the author's photo and the person's photo ride along", () => {
    const events = toEvents("whatsapp", {
      conversations: [],
      messages: [
        message("g1", "m1", T1, { author_photo_url: "https://x/a.png" }),
      ],
      people: [
        {
          external_id: "p1",
          name: "Ana",
          email: null,
          phone: null,
          photo_url: "https://x/a.png",
        },
      ],
    });
    expect(events[0]).toMatchObject({
      type: "person.upsert",
      person: { name: "Ana", raw: { photo_url: "https://x/a.png" } },
    });
    expect(events[1]).toMatchObject({
      message: {
        author_name: "Member One",
        raw: { withheld: false, author_photo_url: "https://x/a.png" },
      },
    });
  });

  test("attachMedia sets url on live files only", async () => {
    const file = {
      kind: "image",
      mimetype: "image/jpeg",
      bytes: 10,
      r2_key: "k",
    };
    const live = message("g1", "m1", T1, { attachments: [{ ...file }] });
    const withheld = message("g1", "m2", T1, {
      attachments: [{ ...file }],
      withheld: true,
    });
    const gone = message("g1", "m3", T1, {
      attachments: [{ ...file, deleted_at: "x" }],
    });
    const noKey = message("g1", "m4", T1, { attachments: [{ kind: "image" }] });
    const calls: string[] = [];
    await attachMedia([live, withheld, gone, noKey], async (m) => {
      calls.push(m.message_id);
      return `https://studio/files/${m.message_id}.jpg`;
    });
    expect(calls).toEqual(["m1"]);
    const [ev] = toEvents("whatsapp", {
      conversations: [],
      messages: [live],
      people: [],
    });
    expect(ev).toMatchObject({
      message: {
        attachments: [
          { type: "image/jpeg", size: 10, url: "https://studio/files/m1.jpg" },
        ],
      },
    });
  });

  test("media fetcher: bearer, 404 skips, 500 throws, non-media skipped", async () => {
    const seen: string[] = [];
    const mk = (status: number) =>
      makeMediaFetcher({
        origin: "https://wa.example",
        token: "t",
        hoist: async () => "https://studio/api/org/files/channels-media/x.jpg",
        fetchFn: (async (url: URL, init: RequestInit) => {
          seen.push(
            `${url.pathname} ${(init.headers as Record<string, string>).authorization}`,
          );
          return new Response("img", {
            status,
            headers: { "content-type": "image/jpeg" },
          });
        }) as unknown as typeof fetch,
      });
    const m = {
      conversation_id: "1@g.us",
      message_id: "A/B",
      mimetype: "image/jpeg",
      bytes: 3,
    };
    expect(await mk(200)(m)).toBe(
      "https://studio/api/org/files/channels-media/x.jpg",
    );
    expect(seen).toEqual(["/api/media/1%40g.us/A%2FB Bearer t"]);
    expect(await mk(404)(m)).toBeUndefined();
    await expect(mk(500)(m)).rejects.toThrow("media 500");
    expect(
      await mk(200)({ ...m, mimetype: "application/pdf" }),
    ).toBeUndefined();
  });
});
