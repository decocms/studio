import { describe, expect, test } from "bun:test";
import {
  type HubConversation,
  type HubMessage,
  resolveBatchFiles,
  takeInOrder,
  toEvents,
} from "./hub-forwarder";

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

describe("labels and visibility", () => {
  test("conversation events carry neither: both are Studio's", () => {
    const [event] = toEvents("whatsapp", {
      conversations: [conversation("a", "t")],
      messages: [],
      people: [],
    });
    const sent = event?.type === "conversation.upsert" && event.conversation;
    expect(sent).toMatchObject({ id: "a" });
    expect(sent).not.toHaveProperty("labels");
    expect(sent).not.toHaveProperty("visibility");
  });
});

describe("resolveBatchFiles", () => {
  const WHATSAPP = { id: "chan_Aa1", source: "whatsapp" };
  const DIR = "channels/media/whatsapp/a";
  /** The same conversation's folder under the connection itself. */
  const OWN = "channels/media/chan_Aa1/a";
  /** An org's `home` volume holding `entries`, noting what it is asked. */
  const volume = (entries: Record<string, "file" | "dir"> = {}) => {
    const asked: string[][] = [];
    return {
      asked,
      entries,
      entryKinds: async (name: string, paths: string[]) => {
        asked.push([name, ...paths]);
        return new Map(
          paths.flatMap((p): [string, "file" | "dir"][] =>
            entries[p] ? [[p, entries[p]]] : [],
          ),
        );
      },
    };
  };
  const batchOf = (
    conversations: HubConversation[],
    messages: HubMessage[],
  ) => ({ ...takeInOrder(conversations, messages, 1000), people: [] });
  const stamp = (n: number) =>
    `2026-11-01T10:00:00.${String(n).padStart(6, "0")}Z`;
  const attachmentsOf = (events: Awaited<ReturnType<typeof toEvents>>) =>
    events.flatMap((e) =>
      e.type === "message.upsert" ? [e.message.attachments] : [],
    );

  test("a batch without attachments, deletes or withheld messages asks the org's files nothing", async () => {
    const home = volume();
    const batch = batchOf(
      [conversation("a", T1)],
      [message("a", "m1", T2), message("a", "m2", T2, { attachments: [] })],
    );
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home);
    expect(home.asked).toEqual([]);
    expect(resolved).toEqual({
      batch,
      events: toEvents("whatsapp", batch),
      remove: [],
    });
  });

  test("without the org's files it is the batch as it came", async () => {
    const batch = batchOf(
      [],
      [message("a", "m1", T1, { attachments: [{ mimetype: "image/png" }] })],
    );
    expect(await resolveBatchFiles(WHATSAPP, batch, undefined)).toEqual({
      batch,
      events: toEvents("whatsapp", batch),
      remove: [],
    });
  });

  test("one lookup for the whole batch gives each stored file's attachment its path", async () => {
    const home = volume({
      [`${DIR}/m1/0.ogg`]: "file",
      [`${DIR}/m2/report.pdf`]: "file",
    });
    const batch = batchOf(
      [],
      [
        message("a", "m1", stamp(1), {
          attachments: [{ mimetype: "audio/ogg; codecs=opus", bytes: 9 }],
        }),
        message("a", "m2", stamp(2), {
          attachments: [
            { file_name: "report.pdf", mimetype: "application/pdf" },
            { mimetype: "image/jpeg" },
          ],
        }),
        message("a", "m3", stamp(3), {
          attachments: [{ mimetype: "image/png" }],
        }),
      ],
    );
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home);
    expect(home.asked).toHaveLength(1);
    expect(home.asked[0]?.[0]).toBe("home");
    expect(attachmentsOf(resolved.events)).toEqual([
      [
        {
          type: "audio/ogg; codecs=opus",
          size: 9,
          path: `${DIR}/m1/0.ogg`,
          media: { status: "copied", conversation_id: "a", message_id: "m1" },
        },
      ],
      [
        {
          name: "report.pdf",
          type: "application/pdf",
          path: `${DIR}/m2/report.pdf`,
          media: { status: "copied", conversation_id: "a", message_id: "m2" },
        },
        { type: "image/jpeg" },
      ],
      [{ type: "image/png" }],
    ]);
    expect(resolved.remove).toEqual([]);
    expect(resolved.batch).toBe(batch);
  });

  test("finds a file in the connection's own folder, and removes both folders of a message that has two", async () => {
    const gone = { text: null, withheld: true };
    const home = volume({
      [`${OWN}/m1/0.png`]: "file",
      [`${OWN}/m2`]: "dir",
      [`${DIR}/m2`]: "dir",
      [`${OWN}/m3`]: "dir",
    });
    const batch = batchOf(
      [],
      [
        message("a", "m1", stamp(1), {
          attachments: [{ mimetype: "image/png" }],
        }),
        message("a", "m2", stamp(2), gone),
        message("a", "m3", stamp(3), gone),
      ],
    );
    // The limit falls between the two folders of m2: the message goes whole.
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home, 1);
    expect(attachmentsOf(resolved.events)[0]).toEqual([
      {
        type: "image/png",
        path: `${OWN}/m1/0.png`,
        media: { status: "copied", conversation_id: "a", message_id: "m1" },
      },
    ]);
    expect(resolved.remove).toEqual([`${OWN}/m2`, `${DIR}/m2`]);
    expect(resolved.batch.messages.map((m) => m.external_id)).toEqual([
      "m1",
      "m2",
    ]);
  });

  test("a folder where a file is looked for is not that file", async () => {
    const home = volume({ [`${DIR}/m1/0.png`]: "dir" });
    const batch = batchOf(
      [],
      [message("a", "m1", T1, { attachments: [{ mimetype: "image/png" }] })],
    );
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home);
    expect(attachmentsOf(resolved.events)).toEqual([[{ type: "image/png" }]]);
  });

  test("a deleted or withheld message's folder is removed only when there is one", async () => {
    const home = volume({ [`${DIR}/m1`]: "dir", [`${DIR}/m3`]: "dir" });
    const batch = batchOf(
      [],
      [
        message("a", "m1", stamp(1), { text: null, withheld: true }),
        message("a", "m2", stamp(2), { text: null, withheld: true }),
        message("a", "m3", stamp(3), {
          attachments: [{ mimetype: "image/png" }],
          deleted_at: new Date("2026-11-02T00:00:00Z"),
        }),
      ],
    );
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home);
    expect(home.asked).toEqual([
      [
        "home",
        ...["m1", "m2", "m3"].flatMap((m) => [`${OWN}/${m}`, `${DIR}/${m}`]),
      ],
    ]);
    expect(resolved.remove).toEqual([`${DIR}/m1`, `${DIR}/m3`]);
    expect(resolved.batch).toBe(batch);
  });

  test("more folders to remove than a tick allows cuts the batch after the last one it takes", async () => {
    const gone = { text: null, withheld: true };
    const home = volume({
      [`${DIR}/m1`]: "dir",
      [`${DIR}/m3`]: "dir",
      [`${DIR}/m5`]: "dir",
    });
    const batch = batchOf(
      [conversation("a", stamp(2)), conversation("b", stamp(4))],
      [
        message("a", "m1", stamp(1), gone),
        message("a", "m2", stamp(2), gone),
        message("a", "m3", stamp(3), gone),
        message("a", "m4", stamp(5)),
        message("a", "m5", stamp(6), gone),
      ],
    );
    const resolved = await resolveBatchFiles(WHATSAPP, batch, home, 2);
    expect(home.asked).toHaveLength(1);
    expect(resolved.remove).toEqual([`${DIR}/m1`, `${DIR}/m3`]);
    expect(resolved.batch.messages.map((m) => m.external_id)).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    // Only what the hub ordered before that message goes with it.
    expect(resolved.batch.conversations.map((c) => c.external_id)).toEqual([
      "a",
    ]);
    expect(resolved.batch.cursor).toEqual({
      at: stamp(3),
      id: "whatsapp:a/m3",
    });
    expect(resolved.events).toEqual(toEvents("whatsapp", resolved.batch));

    // At the limit exactly, nothing is cut.
    const whole = await resolveBatchFiles(
      WHATSAPP,
      batch,
      volume(home.entries),
      3,
    );
    expect(whole.batch).toBe(batch);
    expect(whole.remove).toHaveLength(3);
  });
});
