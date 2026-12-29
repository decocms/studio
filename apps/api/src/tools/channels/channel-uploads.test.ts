import { describe, expect, test } from "bun:test";
import {
  type ChannelEvent,
  ChannelEventSchema,
  type MessageFiles,
} from "@/storage/channels";
import {
  ChannelUploadRequestSchema,
  planChannelUpload,
  planEventFiles,
  removeMediaDirs,
  resolveEventFiles,
} from "./channel-uploads";

const NOW = Date.parse("2026-12-01T12:00:00Z");
/** The connection the events come through, and its own folder of message m1. */
const WHATSAPP = { id: "chan_Aa1", source: "whatsapp" };
const OWN = "channels/media/chan_Aa1/g1~40g.us/m1";
/** The folder of that message all the channel's connections used to share. */
const DIR = "channels/media/whatsapp/g1~40g.us/m1";

const plan = (source: string, body: unknown) =>
  planChannelUpload(
    { id: WHATSAPP.id, source },
    ChannelUploadRequestSchema.parse(body),
    NOW,
  );

const attachment = (extra: Record<string, unknown> = {}) => ({
  kind: "attachment",
  conversation_id: "g1@g.us",
  message_id: "m1",
  ...extra,
});

const pathOf = (source: string, body: unknown) => {
  const planned = plan(source, body);
  return planned.ok ? planned.grant.path : planned;
};

describe("the upload request", () => {
  const valid = (body: unknown) =>
    ChannelUploadRequestSchema.safeParse(body).success;

  test("names one file of a message, or one person's picture", () => {
    expect(valid(attachment())).toBe(true);
    expect(valid(attachment({ name: "a.pdf", type: "application/pdf" }))).toBe(
      true,
    );
    expect(valid({ kind: "avatar", person_id: "p1" })).toBe(true);
  });

  test("refuses a missing, empty or over-long id, and a position out of a message's range", () => {
    for (const body of [
      null,
      {},
      { kind: "file" },
      { kind: "attachment", conversation_id: "g1" },
      attachment({ message_id: "" }),
      attachment({ conversation_id: "c".repeat(513) }),
      attachment({ position: -1 }),
      attachment({ position: 100 }),
      attachment({ position: 0.5 }),
      attachment({ size: -1 }),
      { kind: "avatar" },
      { kind: "avatar", person_id: "" },
      { kind: "avatar", person_id: "p".repeat(513) },
    ]) {
      expect(valid(body)).toBe(false);
    }
  });
});

describe("planChannelUpload", () => {
  test("an attachment's path is the connection, the conversation, the message and a safe name", () => {
    expect(pathOf("whatsapp", attachment({ type: "image/jpeg" }))).toBe(
      `${OWN}/0.jpg`,
    );
    expect(
      pathOf(
        "whatsapp",
        attachment({ name: "Q3 numbers.pdf", type: "application/pdf" }),
      ),
    ).toBe(`${OWN}/Q3~20numbers.pdf`);
    expect(
      pathOf("whatsapp", attachment({ type: "audio/ogg", position: 2 })),
    ).toBe(`${OWN}/2.ogg`);
    // A name the read route would serve as a page never keeps its extension.
    expect(pathOf("whatsapp", attachment({ name: "x.html" }))).toBe(
      `${OWN}/x.html.bin`,
    );
  });

  test("the worker's ids can't leave the message's folder", () => {
    const escaped = pathOf(
      "slack",
      attachment({
        conversation_id: "../../users/someone",
        message_id: "..",
        name: "../../../notes/secret.md",
      }),
    );
    expect(escaped).toBe(
      "channels/media/chan_Aa1/~2E.~2F..~2Fusers~2Fsomeone/~2E./secret.md.bin",
    );
  });

  test("the grant is for that one file, as a system actor, for ten minutes, up to 25 MB", () => {
    expect(plan("whatsapp", attachment({ type: "image/png" }))).toEqual({
      ok: true,
      grant: {
        volume: "home",
        path: `${OWN}/0.png`,
        userId: "system:channels-media",
        maxBytes: 25 * 1024 * 1024,
        typeFrom: "name",
        expiresAt: NOW + 10 * 60 * 1000,
      },
    });
  });

  test("a picture goes to the person's place among the channel's avatars, up to 1 MB of image bytes", () => {
    expect(
      plan("whatsapp", {
        kind: "avatar",
        person_id: "person.1@s.example",
        type: "image/jpeg",
      }),
    ).toEqual({
      ok: true,
      grant: {
        volume: "home",
        path: "channels/avatars/whatsapp/person.1~40s.example",
        userId: "system:channels-avatars",
        maxBytes: 1024 * 1024,
        typeFrom: "image-bytes",
        expiresAt: NOW + 10 * 60 * 1000,
      },
    });
  });

  test("a declared size over the limit is 413, at the limit is fine", () => {
    const MB = 1024 * 1024;
    expect(plan("whatsapp", attachment({ size: 25 * MB })).ok).toBe(true);
    expect(plan("whatsapp", attachment({ size: 25 * MB + 1 }))).toMatchObject({
      ok: false,
      status: 413,
    });
    const avatar = (size: number) =>
      plan("whatsapp", { kind: "avatar", person_id: "p1", size });
    expect(avatar(MB).ok).toBe(true);
    expect(avatar(MB + 1)).toMatchObject({ ok: false, status: 413 });
  });

  test("a picture of a type that is not a raster image is refused", () => {
    for (const type of ["image/svg+xml", "text/html", "application/pdf", ""]) {
      expect(
        plan("whatsapp", { kind: "avatar", person_id: "p1", type }),
      ).toMatchObject({ ok: false, status: 400 });
    }
    expect(
      plan("whatsapp", {
        kind: "avatar",
        person_id: "p1",
        type: "IMAGE/PNG; q=1",
      }).ok,
    ).toBe(true);
  });

  test("a connection whose channel can't be a folder gets no grant for a picture", () => {
    for (const source of ["Not A Channel", "../home"]) {
      expect(plan(source, { kind: "avatar", person_id: "p1" })).toMatchObject({
        ok: false,
        status: 400,
      });
    }
  });
});

describe("resolveEventFiles", () => {
  const events = (list: unknown[]): ChannelEvent[] =>
    list.map((e) => ChannelEventSchema.parse(e));
  const message = (
    attachments: unknown[],
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message.upsert",
    message: {
      id: "m1",
      conversation_id: "g1@g.us",
      ts: "2026-12-01T12:00:00Z",
      attachments,
      ...extra,
    },
  });
  /** An org's `home` volume holding `stored`, counting how often it is asked. */
  const volume = (stored: string[] = []) => {
    const asked: string[][] = [];
    return {
      asked,
      exist: async (name: string, paths: string[]) => {
        asked.push([name, ...paths]);
        return new Set(paths.filter((p) => stored.includes(p)));
      },
    };
  };
  /** A file message `messageId` has: this connection's, or another's. */
  const file = (path: string, own: boolean, messageId = "m1") => ({
    conversationId: "g1@g.us",
    messageId,
    path,
    own,
  });
  /** `held`: where the messages' files are. */
  const resolve = async (
    source: string,
    list: unknown[],
    stored: string[] = [],
    held: Partial<MessageFiles> = {},
  ) => {
    const home = volume(stored);
    const lookups: { conversationId: string; messageId: string }[][] = [];
    return {
      ...(await resolveEventFiles(
        { id: WHATSAPP.id, source },
        events(list),
        home.exist,
        async (messages) => {
          lookups.push(messages);
          return {
            connections: [WHATSAPP.id],
            inCommon: new Set<string>(),
            files: [],
            ...held,
          };
        },
      )),
      asked: home.asked,
      lookups,
    };
  };
  const attachmentsOf = (event: ChannelEvent | undefined) =>
    event?.type === "message.upsert" ? event.message.attachments : undefined;

  test("takes the path a grant returned and marks the file as there or still to come", async () => {
    const jpg = `${OWN}/0.jpg`;
    const pdf = `${OWN}/report.pdf`;
    const batch = [
      message([
        { type: "image/jpeg", path: jpg },
        { name: "report.pdf", type: "application/pdf", path: pdf },
        { name: "elsewhere.png", url: "https://files.example/elsewhere.png" },
      ]),
    ];
    const resolved = await resolve("whatsapp", batch, [jpg]);
    if (!resolved.ok) throw new Error("expected the batch to pass");
    const media = (status: "copied" | "pending") => ({
      status,
      conversation_id: "g1@g.us",
      message_id: "m1",
    });
    expect(attachmentsOf(resolved.files.events[0])).toEqual([
      { type: "image/jpeg", path: jpg, media: media("copied") },
      {
        name: "report.pdf",
        type: "application/pdf",
        path: pdf,
        media: media("pending"),
      },
      { name: "elsewhere.png", url: "https://files.example/elsewhere.png" },
    ]);
    expect(resolved.files).toMatchObject({ copied: 1, pending: 1 });
    // One lookup for the whole batch, and none about the shared folder.
    expect(resolved.asked).toEqual([["home", jpg, pdf]]);
    expect(resolved.lookups).toEqual([]);
  });

  test("a path is what a grant for that attachment returns, by name or by position", async () => {
    const named = { name: "a.pdf", type: "application/pdf" };
    for (const [position, name] of [
      [0, "a.pdf"],
      [0, "0.pdf"],
      [1, "a.pdf"],
      [1, "1.pdf"],
      // Two files of one name, as `mediaFileNames` keeps them apart.
      [1, "1-a.pdf"],
    ] as const) {
      for (const dir of [OWN, DIR]) {
        const attachments = [named, named].map((a, i) =>
          i === position ? { ...a, path: `${dir}/${name}` } : a,
        );
        expect((await resolve("whatsapp", [message(attachments)])).ok).toBe(
          true,
        );
      }
    }
  });

  test("refuses a path built for another connection's channel, conversation, message, position or name", async () => {
    for (const path of [
      "channels/media/slack/g1~40g.us/m1/0.jpg",
      "channels/media/whatsapp/g2~40g.us/m1/0.jpg",
      "channels/media/whatsapp/g1~40g.us/m2/0.jpg",
      // Another connection's folder, also one of the same channel.
      "channels/media/chan_Bb2/g1~40g.us/m1/0.jpg",
      "channels/media/chan_Aa1/g1~40g.us/m2/0.jpg",
      `${OWN}/1.jpg`,
      `${DIR}/1.jpg`,
      `${DIR}/0.png`,
      `${DIR}/other.jpg`,
    ]) {
      const resolved = await resolve(
        "whatsapp",
        [
          { type: "person.upsert", person: { id: "p1" } },
          message([{ type: "image/jpeg", path }]),
        ],
        [path],
      );
      expect(resolved).toMatchObject({
        ok: false,
        issues: [{ path: ["events", 1, "message", "attachments", 0, "path"] }],
      });
      // Refused before anything is looked up.
      expect(resolved.asked).toEqual([]);
      expect(resolved.lookups).toEqual([]);
    }
  });

  test("takes a path in the folder the channel shared, unless only another connection's message has it", async () => {
    const path = `${DIR}/0.jpg`;
    const list = [
      { type: "person.upsert", person: { id: "p1" } },
      message([{ type: "image/jpeg", path }]),
    ];
    // Stored on this connection's message, on both, or on none yet (granted
    // by the previous release, still on its way).
    for (const files of [
      [file(path, true)],
      [file(path, false), file(path, true)],
      [],
    ]) {
      const resolved = await resolve("whatsapp", list, [path], { files });
      if (!resolved.ok) throw new Error("expected the batch to pass");
      expect(attachmentsOf(resolved.files.events[1])).toEqual([
        {
          type: "image/jpeg",
          path,
          media: {
            status: "copied",
            conversation_id: "g1@g.us",
            message_id: "m1",
          },
        },
      ]);
      expect(resolved.lookups).toEqual([
        [{ conversationId: "g1@g.us", messageId: "m1" }],
      ]);
    }
    const foreign = await resolve("whatsapp", list, [path], {
      files: [file(path, false)],
    });
    expect(foreign).toMatchObject({
      ok: false,
      issues: [{ path: ["events", 1, "message", "attachments", 0, "path"] }],
    });
    expect(foreign.asked).toEqual([]);
  });

  test("a deleted message leaves the shared folder when another connection's has a file there", async () => {
    const list = ["m1", "m2"].map((id) => ({
      type: "message.delete",
      message: { id, conversation_id: "g1@g.us" },
    }));
    const resolved = await resolve("whatsapp", list, [], {
      connections: [WHATSAPP.id, "chan_Bb2"],
      files: [
        file(`${DIR}/0.jpg`, true),
        file("channels/media/whatsapp/g1~40g.us/m2/0.jpg", true, "m2"),
        file(`${DIR}/1.jpg`, false),
        file("channels/media/chan_Bb2/g1~40g.us/m2/0.jpg", false, "m2"),
      ],
    });
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect(new Set(resolved.files.removed)).toEqual(
      new Set([
        OWN,
        "channels/media/chan_Aa1/g1~40g.us/m2",
        "channels/media/whatsapp/g1~40g.us/m2",
      ]),
    );
    expect(resolved.lookups).toEqual([
      [
        { conversationId: "g1@g.us", messageId: "m1" },
        { conversationId: "g1@g.us", messageId: "m2" },
      ],
    ]);
  });

  test("a message the connections hold in common keeps no file in any one's folder, nor in one of a connection deleted since", async () => {
    const dir = (connection: string, id: string) =>
      `channels/media/${connection}/g1~40g.us/${id}`;
    const resolved = await resolve(
      "whatsapp",
      [
        {
          type: "message.delete",
          message: { id: "m1", conversation_id: "g1@g.us" },
        },
        message([], { id: "m2", raw: { withheld: true } }),
        {
          type: "message.delete",
          message: { id: "m1", conversation_id: "p1@s.whatsapp.net" },
        },
      ],
      [],
      {
        connections: [WHATSAPP.id, "chan_Bb2"],
        inCommon: new Set(["g1@g.us"]),
        files: [
          file(`${dir("chan_Bb2", "m1")}/0.jpg`, true),
          file(`${dir("chan_Cc3", "m2")}/0.jpg`, true, "m2"),
        ],
      },
    );
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect(new Set(resolved.files.removed)).toEqual(
      new Set([
        OWN,
        DIR,
        dir("chan_Bb2", "m1"),
        dir(WHATSAPP.id, "m2"),
        dir("whatsapp", "m2"),
        dir("chan_Bb2", "m2"),
        dir("chan_Cc3", "m2"),
        // Its own chat with that person is no one else's.
        `channels/media/${WHATSAPP.id}/p1~40s.whatsapp.net/m1`,
        "channels/media/whatsapp/p1~40s.whatsapp.net/m1",
      ]),
    );
  });

  test("the schema already refuses a path outside the media folder", () => {
    for (const path of [
      "channels/media/chan_Aa1/0.jpg",
      "channels/media/chan_Aa1/../whatsapp/g1/0.jpg",
      "notes/secret.md",
      "users/someone/notes.md",
      `${DIR}/../../../../notes/secret.md`,
      `${DIR}/a%2F..%2Fb`,
      `/${DIR}/0.jpg`,
    ]) {
      expect(ChannelEventSchema.safeParse(message([{ path }])).success).toBe(
        false,
      );
    }
    expect(
      ChannelEventSchema.safeParse({
        type: "person.upsert",
        person: { id: "p1", avatar_path: `${DIR}/0.jpg` },
      }).success,
    ).toBe(false);
  });

  test("what a worker says of a file's state is replaced by what Studio finds", async () => {
    const path = `${DIR}/0.jpg`;
    const claimed = {
      type: "image/jpeg",
      path,
      media: { status: "copied", conversation_id: "x", message_id: "y" },
    };
    const resolved = await resolve("whatsapp", [message([claimed])]);
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect(attachmentsOf(resolved.files.events[0])?.[0]?.media).toEqual({
      status: "pending",
      conversation_id: "g1@g.us",
      message_id: "m1",
    });
  });

  test("a person's picture is theirs alone, and is noted whether or not it arrived", async () => {
    const path = "channels/avatars/whatsapp/p1";
    const person = (id: string, avatar_path: string) => ({
      type: "person.upsert",
      person: { id, avatar_path },
    });
    const resolved = await resolve("whatsapp", [person("p1", path)], [path]);
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect([...resolved.files.avatars]).toEqual([["p1", path]]);
    expect(resolved.files).toMatchObject({ copied: 1, pending: 0 });

    const early = await resolve("whatsapp", [person("p1", path)]);
    if (!early.ok) throw new Error("expected the batch to pass");
    expect([...early.files.avatars]).toEqual([["p1", path]]);
    expect(early.files).toMatchObject({ copied: 0, pending: 1 });

    for (const [source, id] of [
      ["whatsapp", "p2"],
      ["slack", "p1"],
    ] as const) {
      expect(await resolve(source, [person(id, path)])).toMatchObject({
        ok: false,
        issues: [{ path: ["events", 0, "person", "avatar_path"] }],
      });
    }
  });

  test("a deleted or withheld message keeps no file", async () => {
    const path = `${DIR}/0.jpg`;
    const resolved = await resolve(
      "whatsapp",
      [
        message([{ type: "image/jpeg", path }], { raw: { withheld: true } }),
        {
          type: "message.delete",
          message: { id: "m2", conversation_id: "g1@g.us" },
        },
      ],
      [path],
    );
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect(new Set(resolved.files.removed)).toEqual(
      new Set([
        OWN,
        DIR,
        "channels/media/chan_Aa1/g1~40g.us/m2",
        "channels/media/whatsapp/g1~40g.us/m2",
      ]),
    );
    expect(attachmentsOf(resolved.files.events[0])).toEqual([
      { type: "image/jpeg" },
    ]);
    expect(resolved.asked).toEqual([]);
  });

  test("a batch that names no file asks the org's files nothing", async () => {
    const batch = [message([{ name: "a.pdf" }]), message([])];
    const resolved = await resolve("whatsapp", batch);
    if (!resolved.ok) throw new Error("expected the batch to pass");
    expect(resolved.files.events).toEqual(events(batch));
    expect(resolved.files).toMatchObject({
      copied: 0,
      pending: 0,
      removed: [],
    });
    expect(resolved.asked).toEqual([]);
  });
});

describe("planEventFiles", () => {
  const events = (list: unknown[]): ChannelEvent[] =>
    list.map((e) => ChannelEventSchema.parse(e));
  const message = (
    attachments: unknown[] | undefined,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message.upsert",
    message: {
      id: "m1",
      conversation_id: "g1@g.us",
      ts: "2026-12-01T12:00:00Z",
      attachments,
      ...extra,
    },
  });
  const located = (list: unknown[], live: string[]) => {
    const [event] = planEventFiles(WHATSAPP, events(list)).locate(
      new Set(live),
    );
    return event?.type === "message.upsert"
      ? (event.message.attachments ?? [])
      : [];
  };
  const copied = {
    status: "copied" as const,
    conversation_id: "g1@g.us",
    message_id: "m1",
  };

  test("looks for each attachment under every name a grant may have given it", () => {
    const plan = planEventFiles(
      WHATSAPP,
      events([
        message([
          { name: "a.pdf", type: "application/pdf" },
          { type: "image/jpeg" },
        ]),
      ]),
    );
    expect(plan.paths).toEqual([
      `${OWN}/a.pdf`,
      `${OWN}/0.pdf`,
      `${DIR}/a.pdf`,
      `${DIR}/0.pdf`,
      `${OWN}/1.jpg`,
      `${DIR}/1.jpg`,
    ]);
    expect(plan.removed).toEqual([]);
  });

  test("a file that is there gives its attachment the path, as copied; one that isn't leaves it as it came", () => {
    const list = [
      message([
        { name: "a.pdf", type: "application/pdf", size: 3 },
        { type: "image/jpeg" },
      ]),
    ];
    expect(located(list, [`${DIR}/0.pdf`])).toEqual([
      {
        name: "a.pdf",
        type: "application/pdf",
        size: 3,
        path: `${DIR}/0.pdf`,
        media: copied,
      },
      { type: "image/jpeg" },
    ]);
    expect(located(list, [])).toEqual([
      { name: "a.pdf", type: "application/pdf", size: 3 },
      { type: "image/jpeg" },
    ]);
    // In both folders: the connection's own.
    expect(
      located(list, [`${DIR}/a.pdf`, `${OWN}/0.pdf`]).map((a) => a.path),
    ).toEqual([`${OWN}/0.pdf`, undefined]);
  });

  test("two files of one name are told apart: each takes only a path no other attachment owns", () => {
    const twins = [
      message([
        { name: "a.png", type: "image/png" },
        { name: "a.png", type: "image/png" },
      ]),
    ];
    // The second is never looked for at the first's own name.
    expect(planEventFiles(WHATSAPP, events(twins)).paths).toEqual([
      `${OWN}/a.png`,
      `${OWN}/0.png`,
      `${DIR}/a.png`,
      `${DIR}/0.png`,
      `${OWN}/1-a.png`,
      `${OWN}/1.png`,
      `${DIR}/1-a.png`,
      `${DIR}/1.png`,
    ]);
    expect(located(twins, [`${DIR}/a.png`])).toEqual([
      { name: "a.png", type: "image/png", path: `${DIR}/a.png`, media: copied },
      { name: "a.png", type: "image/png" },
    ]);
    expect(
      located(twins, [`${DIR}/0.png`, `${DIR}/1.png`]).map((a) => a.path),
    ).toEqual([`${DIR}/0.png`, `${DIR}/1.png`]);
    expect(
      located(twins, [`${DIR}/a.png`, `${DIR}/1-a.png`]).map((a) => a.path),
    ).toEqual([`${DIR}/a.png`, `${DIR}/1-a.png`]);
  });

  test("an attachment that already names its path is left alone", () => {
    const path = `${DIR}/0.jpg`;
    const list = [message([{ type: "image/jpeg", path }])];
    expect(planEventFiles(WHATSAPP, events(list)).paths).toEqual([]);
    expect(located(list, [path])).toEqual([{ type: "image/jpeg", path }]);
  });

  test("a withheld or deleted message is looked for nowhere, and its folders are to be removed", () => {
    const plan = planEventFiles(
      WHATSAPP,
      events([
        message(undefined, { raw: { withheld: true } }),
        message([{ type: "image/jpeg" }], { id: "m2" }),
        {
          type: "message.delete",
          message: { id: "m2", conversation_id: "g1@g.us" },
        },
        message([{ type: "image/jpeg" }], { id: "m3" }),
      ]),
    );
    expect(plan.removed).toEqual([
      OWN,
      DIR,
      "channels/media/chan_Aa1/g1~40g.us/m2",
      "channels/media/whatsapp/g1~40g.us/m2",
    ]);
    expect(plan.paths).toEqual([
      "channels/media/chan_Aa1/g1~40g.us/m3/0.jpg",
      "channels/media/whatsapp/g1~40g.us/m3/0.jpg",
    ]);
  });

  test("events without attachments ask for nothing", () => {
    const list = events([
      message(undefined, { text: "hi" }),
      message([]),
      { type: "conversation.upsert", conversation: { id: "g1@g.us" } },
      { type: "person.upsert", person: { id: "p1" } },
    ]);
    const plan = planEventFiles(WHATSAPP, list);
    expect(plan).toMatchObject({ paths: [], removed: [] });
    expect(plan.locate(new Set())).toEqual(list);
  });
});

describe("removeMediaDirs", () => {
  test("deletes each folder from the `home` volume as the media actor, stopping at a failure", async () => {
    const calls: unknown[][] = [];
    const fs = {
      delete: async (...args: unknown[]) => {
        calls.push(args);
        if (args[1] === "b") throw new Error("storage down");
      },
    };
    await removeMediaDirs(fs, ["a"]);
    expect(calls).toEqual([["home", "a", { actor: "system:channels-media" }]]);
    await expect(removeMediaDirs(fs, ["b", "c"])).rejects.toThrow(
      "storage down",
    );
    expect(calls.map((c) => c[1])).toEqual(["a", "b"]);
  });
});
