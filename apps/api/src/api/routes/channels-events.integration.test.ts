process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { rm } from "node:fs/promises";
import { auth } from "../../auth";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { invalidateOrgNoticeCache } from "../../core/org-notice-gate";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationNoticeStorage } from "../../storage/organization-notices";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import { createApp } from "../app";

describe("the channel ingestion route", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let channels: ChannelsStorage;

  const post = (
    org: string,
    connectionId: string,
    body: unknown,
    bearer: string,
  ) =>
    app.fetch(
      new Request(
        `http://test/api/${org}/channels/connections/${connectionId}/events`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
          },
          body: typeof body === "string" ? body : JSON.stringify(body),
        },
      ),
    );

  const connect = async (org: string, externalId: string) => {
    const created = await channels.createConnection({
      organizationId: org,
      source: "discord",
      externalId,
    });
    if (!created) throw new Error("connection not created");
    return { id: created.connection.id, token: created.token };
  };

  const events = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      type: "message.upsert",
      message: {
        id: `m-${i}`,
        conversation_id: "chat-1",
        ts: "2026-01-01T00:00:00.000Z",
        text: `message ${i}`,
      },
    }));

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
    await rm("./data/assets/org_1", { recursive: true, force: true });
  });

  it("refuses a missing, malformed or unknown token, another connection's, and another org's alike", async () => {
    const mine = await connect("org_1", "bot-1");
    const sibling = await connect("org_1", "bot-2");
    const foreign = await connect("org_456", "bot-1");
    const attempts: [string, string, string][] = [
      ["org_1", mine.id, ""],
      ["org_1", mine.id, "not-a-token"],
      ["org_1", mine.id, `chit_${"0".repeat(64)}`],
      ["org_1", mine.id, sibling.token],
      ["org_1", mine.id, foreign.token],
      // The right pair, under another org's path.
      ["org_456", mine.id, mine.token],
      ["org_456", foreign.id, mine.token],
    ];
    for (const [org, id, token] of attempts) {
      const res = await post(org, id, { events: events(1) }, token);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    }
  });

  it("refuses an empty, oversized or malformed batch", async () => {
    const { id, token } = await connect("org_1", "bot-1");
    for (const body of [
      "not json",
      {},
      { events: [] },
      { events: events(501) },
      { events: [{ type: "message.upsert", message: { id: "m" } }] },
      { events: [{ type: "nope" }] },
      {
        events: [
          {
            type: "message.upsert",
            message: { id: "m", conversation_id: "c", ts: "yesterday" },
          },
        ],
      },
    ]) {
      const res = await post("org_1", id, body, token);
      expect(res.status).toBe(400);
    }
  });

  it("accepts a batch, by org slug or org id, and applies it once", async () => {
    await database.db
      .insertInto("organization")
      .values({
        id: "org_ingest",
        slug: "ingest-team",
        name: "Ingest",
        createdAt: new Date().toISOString(),
      })
      .execute();
    const { id, token } = await connect("org_ingest", "bot-1");
    const batch = {
      events: [
        {
          type: "conversation.upsert",
          conversation: { id: "chat-1", kind: "channel", title: "general" },
        },
        { type: "person.upsert", person: { id: "u-1", name: "Someone" } },
        ...events(500 - 2),
      ],
    };
    for (const org of ["ingest-team", "org_ingest"]) {
      const res = await post(org, id, batch, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: 500 });
    }
    const page = await channels.listMessages("org_ingest", {
      connectionId: id,
      conversationId: "chat-1",
      limit: 500,
    });
    expect(page.messages).toHaveLength(498);
    const { conversations } = await channels.listConversations("org_ingest", {
      connectionId: id,
      limit: 10,
    });
    expect(conversations).toEqual([
      expect.objectContaining({ id: "chat-1", title: "general" }),
    ]);
  });
  it("doesn't let a worker restore a deleted message: restore is Studio's own sources'", async () => {
    const { id, token } = await connect("org_1", "bot-restore");
    const [upsert] = events(1);
    expect((await post("org_1", id, { events: [upsert] }, token)).status).toBe(
      200,
    );
    const remove = {
      type: "message.delete",
      message: { id: "m-0", conversation_id: "chat-1" },
    };
    expect((await post("org_1", id, { events: [remove] }, token)).status).toBe(
      200,
    );
    const again = {
      ...upsert,
      message: { ...upsert?.message, restore: true },
    };
    expect((await post("org_1", id, { events: [again] }, token)).status).toBe(
      200,
    );
    const page = await channels.listMessages("org_1", {
      connectionId: id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(page.messages.map((m) => m.deleted_at !== null)).toEqual([true]);
  });

  it("moves a conversation that starts arriving under another connection of the org", async () => {
    const first = await connect("org_1", "bot-1");
    const second = await connect("org_1", "bot-2");
    const upsert = {
      type: "conversation.upsert",
      conversation: { id: "chat-1", kind: "channel", title: "general" },
    };
    const sent = await post(
      "org_1",
      first.id,
      { events: [upsert, ...events(2)] },
      first.token,
    );
    expect(sent.status).toBe(200);
    const again = await post(
      "org_1",
      second.id,
      {
        events: [
          upsert,
          {
            type: "message.upsert",
            message: {
              id: "m-2",
              conversation_id: "chat-1",
              ts: "2026-01-01T00:00:01.000Z",
              text: "from the second",
            },
          },
        ],
      },
      second.token,
    );
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ accepted: 2 });

    const { conversations } = await channels.listConversations("org_1", {
      limit: 10,
    });
    expect(conversations.map((c) => [c.connection_id, c.id, c.title])).toEqual([
      [second.id, "chat-1", "general"],
    ]);
    const page = await channels.listMessages("org_1", {
      connectionId: second.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(page.messages.map((m) => m.id)).toEqual(["m-2", "m-1", "m-0"]);
  });

  describe("messages addressed to the bot", () => {
    const say = (
      id: string,
      extra: Record<string, unknown> = {},
      conversationId = "chat-1",
    ) => ({
      type: "message.upsert",
      message: {
        id,
        conversation_id: conversationId,
        ts: `2026-01-01T00:00:0${id.at(-1)}.000Z`,
        text: `text of ${id}`,
        ...extra,
      },
    });
    const group = {
      type: "conversation.upsert",
      conversation: { id: "chat-1", kind: "channel" },
    };

    it("stores addressed and mentions, and ingest returns the message under the connection holding its conversation", async () => {
      const first = await connect("org_1", "bot-1");
      const second = await connect("org_1", "bot-2");
      const ingested = vi.spyOn(ChannelsStorage.prototype, "ingest");
      const results = async () =>
        Promise.all(ingested.mock.results.map((r) => r.value));
      const at = (connectionId: string, sender: string, id: string) => ({
        connectionId,
        addressedConnectionId: sender,
        conversationId: "chat-1",
        externalId: id,
        ts: new Date(`2026-01-01T00:00:0${id.at(-1)}.000Z`),
        inserted: true,
      });

      for (const [connection, events] of [
        [first, [group, say("m-1")]],
        // The conversation moves to the second connection.
        [
          second,
          [group, say("m-2", { addressed: true, mentions: ["bot-2", "u-9"] })],
        ],
        // Right after, the first again: applied where the conversation
        // lives now, under the second.
        [first, [say("m-3", { addressed: true })]],
      ] as const) {
        const res = await post(
          "org_1",
          connection.id,
          { events },
          connection.token,
        );
        expect(res.status).toBe(200);
      }

      expect(await results()).toMatchObject([
        { addressed: [] },
        { addressed: [at(second.id, second.id, "m-2")] },
        // Under the second, but addressed to the first's account.
        { addressed: [at(second.id, first.id, "m-3")] },
      ]);
      const rows = await database.db
        .selectFrom("channels.messages")
        .select(["connection_id", "external_id", "addressed", "mentions"])
        .where("organization_id", "=", "org_1")
        .orderBy("external_id")
        .execute();
      expect(rows).toEqual([
        {
          connection_id: second.id,
          external_id: "m-1",
          addressed: null,
          mentions: null,
        },
        {
          connection_id: second.id,
          external_id: "m-2",
          addressed: true,
          mentions: ["bot-2", "u-9"],
        },
        {
          connection_id: second.id,
          external_id: "m-3",
          addressed: true,
          mentions: null,
        },
      ]);
    });

    it("refuses too many mentions, or one too long; trims, drops blanks and repeats", async () => {
      const { id, token } = await connect("org_1", "bot-1");
      const mentions = (n: number, length = 8) =>
        Array.from({ length: n }, (_, i) => `${i}`.padStart(length, "u"));
      const tidied = await post(
        "org_1",
        id,
        {
          events: [
            say("m-2", { mentions: [" u-1 ", "", "   ", "u-1", "u-2"] }),
          ],
        },
        token,
      );
      expect(tidied.status).toBe(200);
      const row = await database.db
        .selectFrom("channels.messages")
        .select("mentions")
        .where("connection_id", "=", id)
        .where("external_id", "=", "m-2")
        .executeTakeFirstOrThrow();
      expect(row.mentions).toEqual(["u-1", "u-2"]);
      for (const tooMany of [mentions(101), mentions(1, 513)]) {
        const res = await post(
          "org_1",
          id,
          { events: [say("m-1", { mentions: tooMany })] },
          token,
        );
        expect(res.status).toBe(400);
      }
      const res = await post(
        "org_1",
        id,
        { events: [say("m-1", { mentions: mentions(100, 512) })] },
        token,
      );
      expect(res.status).toBe(200);
    });
  });

  describe("files a worker uploads itself", () => {
    /** The folder of message m-1 all the channel's connections used to share. */
    const SHARED = "channels/media/discord/chat-1/m-1";
    const PNG = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);

    const grant = (
      connection: { id: string; token: string },
      body: unknown,
      org = "org_1",
    ) =>
      app.fetch(
        new Request(
          `http://test/api/${org}/channels/connections/${connection.id}/uploads`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${connection.token}`,
              "content-type": "application/json",
            },
            body: typeof body === "string" ? body : JSON.stringify(body),
          },
        ),
      );
    /** The grant's upload URL, taken as the app serves it. */
    const upload = (
      uploadUrl: string,
      bytes: Uint8Array<ArrayBuffer>,
      type?: string,
    ) =>
      app.fetch(
        new Request(`http://test${new URL(uploadUrl).pathname}`, {
          method: "PUT",
          headers: type ? { "content-type": type } : {},
          body: bytes,
        }),
      );
    const granted = async (
      connection: { id: string; token: string },
      body: unknown,
    ) => {
      const res = await grant(connection, body);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        path: string;
        upload_url: string;
        expires_at: string;
      };
    };
    const photo = {
      kind: "attachment",
      conversation_id: "chat-1",
      message_id: "m-1",
      type: "image/png",
    };
    const message = (attachments: unknown[], extra = {}) => ({
      type: "message.upsert",
      message: {
        id: "m-1",
        conversation_id: "chat-1",
        author_id: "u-1",
        ts: "2026-01-01T00:00:00.000Z",
        attachments,
        ...extra,
      },
    });
    const stored = async (connectionId: string) =>
      (
        await channels.listMessages("org_1", {
          connectionId,
          conversationId: "chat-1",
          limit: 10,
        })
      ).messages;
    const files = () => new OrgFsEntryStorage(database.db);

    it("grant, upload, event: the message carries the file's path and the file is the system's", async () => {
      const mine = await connect("org_1", "bot-1");
      const before = Date.now();
      const { path, upload_url, expires_at } = await granted(mine, photo);
      expect(path).toBe(`channels/media/${mine.id}/chat-1/m-1/0.png`);
      expect(Date.parse(expires_at)).toBeGreaterThan(before + 9 * 60_000);
      expect(Date.parse(expires_at)).toBeLessThanOrEqual(
        Date.now() + 10 * 60_000,
      );

      // The stored type follows the name, whatever the worker's header says.
      const put = await upload(upload_url, PNG, "text/html");
      expect(put.status).toBe(200);
      expect((await put.json()).entry).toMatchObject({
        path,
        size: PNG.byteLength,
        updatedBy: "system:channels-media",
      });

      const res = await post(
        "org_1",
        mine.id,
        { events: [message([{ type: "image/png", size: 8, path }])] },
        mine.token,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        accepted: 1,
        media: { copied: 1, pending: 0 },
      });
      expect((await stored(mine.id))[0]?.attachments).toEqual([
        {
          type: "image/png",
          size: 8,
          path,
          media: {
            status: "copied",
            conversation_id: "chat-1",
            message_id: "m-1",
          },
        },
      ]);
    });

    it("an event sent before its file leaves the attachment pending, and settles when sent again", async () => {
      const mine = await connect("org_1", "bot-1");
      const { path, upload_url } = await granted(mine, photo);
      const batch = { events: [message([{ type: "image/png", path }])] };
      const statusOf = async () => {
        const [first] = await stored(mine.id);
        const list: unknown[] = Array.isArray(first?.attachments)
          ? first.attachments
          : [];
        return list[0];
      };

      const early = await post("org_1", mine.id, batch, mine.token);
      expect(await early.json()).toEqual({
        accepted: 1,
        media: { copied: 0, pending: 1 },
      });
      expect(await statusOf()).toMatchObject({
        media: { status: "pending" },
      });

      expect((await upload(upload_url, PNG)).status).toBe(200);
      const again = await post("org_1", mine.id, batch, mine.token);
      expect(await again.json()).toEqual({
        accepted: 1,
        media: { copied: 1, pending: 0 },
      });
      expect(await statusOf()).toMatchObject({
        media: { status: "copied" },
      });
    });

    it("two connections of a channel whose own chats share an id each keep their own file", async () => {
      const mine = await connect("org_1", "bot-1");
      const sibling = await connect("org_1", "bot-2");
      const paths: string[] = [];
      for (const connection of [mine, sibling]) {
        const { path, upload_url } = await granted(connection, photo);
        expect((await upload(upload_url, PNG)).status).toBe(200);
        const res = await post(
          "org_1",
          connection.id,
          { events: [message([{ type: "image/png", path }])] },
          connection.token,
        );
        expect(await res.json()).toMatchObject({ media: { copied: 1 } });
        paths.push(path);
      }
      expect(new Set(paths).size).toBe(2);
      // Neither may name the other's file.
      const theirs = await post(
        "org_1",
        mine.id,
        { events: [message([{ type: "image/png", path: paths[1] }])] },
        mine.token,
      );
      expect(theirs.status).toBe(400);
      // And one's delete leaves the other's.
      await post(
        "org_1",
        mine.id,
        {
          events: [
            {
              type: "message.delete",
              message: { id: "m-1", conversation_id: "chat-1" },
            },
          ],
        },
        mine.token,
      );
      expect(await files().get("org_1", "home", paths[0]!)).toBeNull();
      expect(await files().get("org_1", "home", paths[1]!)).not.toBeNull();
    });

    it("a group's file goes with its message, whichever connection stored it and whichever deletes it", async () => {
      const first = await connect("org_1", "bot-1");
      const second = await connect("org_1", "bot-2");
      const send = async (
        connection: { id: string; token: string },
        event: unknown,
      ) => {
        const group = { id: "chat-1", kind: "group" };
        const events = [
          { type: "conversation.upsert", conversation: group },
          event,
        ];
        const { id, token } = connection;
        const res = await post("org_1", id, { events }, token);
        expect(res.status).toBe(200);
        return res.json();
      };
      const { path, upload_url } = await granted(first, photo);
      expect((await upload(upload_url, PNG)).status).toBe(200);
      const sent = message([{ type: "image/png", path }]);
      expect(await send(first, sent)).toMatchObject({ media: { copied: 1 } });

      // The group is the second's now, whose own copy is still to come.
      const later = await granted(second, photo);
      expect(
        await send(second, message([{ type: "image/png", path: later.path }])),
      ).toMatchObject({ media: { pending: 1 } });
      expect((await stored(second.id))[0]?.attachments).toMatchObject([
        { path, media: { status: "copied" } },
      ]);

      await send(second, {
        type: "message.delete",
        message: { id: "m-1", conversation_id: "chat-1" },
      });
      expect(await files().get("org_1", "home", path)).toBeNull();

      // A path in the folder the channel shared is either's too.
      const shared = message(
        [
          {
            type: "image/png",
            path: "channels/media/discord/chat-1/m-2/0.png",
          },
        ],
        { id: "m-2" },
      );
      await send(second, shared);
      await send(first, shared);
    });

    it("a file in the folder the channel shared stays its own connection's", async () => {
      const mine = await connect("org_1", "bot-1");
      const sibling = await connect("org_1", "bot-2");
      const path = `${SHARED}/0.png`;
      const batch = { events: [message([{ type: "image/png", path }])] };
      // Granted by the previous release: nobody's message has it yet.
      expect((await post("org_1", mine.id, batch, mine.token)).status).toBe(
        200,
      );
      expect((await post("org_1", mine.id, batch, mine.token)).status).toBe(
        200,
      );
      const theirs = await post("org_1", sibling.id, batch, sibling.token);
      expect(theirs.status).toBe(400);
      expect(await stored(sibling.id)).toEqual([]);
    });

    it("refuses a path that is not this connection's, conversation's and message's own, storing nothing", async () => {
      const mine = await connect("org_1", "bot-1");
      const sibling = await connect("org_1", "bot-2");
      for (const path of [
        "channels/media/slack/chat-1/m-1/0.png",
        "channels/media/discord/chat-2/m-1/0.png",
        "channels/media/discord/chat-1/m-2/0.png",
        `channels/media/${sibling.id}/chat-1/m-1/0.png`,
        `channels/media/${mine.id}/chat-1/m-1/1.png`,
        `${SHARED}/1.png`,
        "users/someone/notes.md",
      ]) {
        const res = await post(
          "org_1",
          mine.id,
          { events: [message([{ type: "image/png", path }])] },
          mine.token,
        );
        expect(res.status).toBe(400);
        expect((await res.json()).details[0].path).toEqual([
          "events",
          0,
          "message",
          "attachments",
          0,
          "path",
        ]);
      }
      const person = await post(
        "org_1",
        mine.id,
        {
          events: [
            {
              type: "person.upsert",
              person: {
                id: "u-1",
                avatar_path: "channels/avatars/discord/u-2",
              },
            },
          ],
        },
        mine.token,
      );
      expect(person.status).toBe(400);
      expect(await stored(mine.id)).toEqual([]);
    });

    it("gives no grant to a missing or unknown token, another connection's, or another org's", async () => {
      const mine = await connect("org_1", "bot-1");
      const sibling = await connect("org_1", "bot-2");
      const foreign = await connect("org_456", "bot-1");
      const attempts: [string, string, string][] = [
        ["org_1", mine.id, ""],
        ["org_1", mine.id, `chit_${"0".repeat(64)}`],
        ["org_1", mine.id, sibling.token],
        ["org_1", mine.id, foreign.token],
        ["org_456", mine.id, mine.token],
        ["org_456", foreign.id, mine.token],
      ];
      for (const [org, id, token] of attempts) {
        const res = await grant({ id, token }, photo, org);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      }
    });

    it("refuses a malformed request, an oversized file and a picture that is not an image", async () => {
      const mine = await connect("org_1", "bot-1");
      const MB = 1024 * 1024;
      const cases: [unknown, number][] = [
        ["not json", 400],
        [{ kind: "attachment", conversation_id: "chat-1" }, 400],
        [{ ...photo, message_id: "m".repeat(513) }, 400],
        [{ ...photo, position: 100 }, 400],
        [{ ...photo, size: 25 * MB + 1 }, 413],
        [{ kind: "avatar", person_id: "u-1", size: MB + 1 }, 413],
        [{ kind: "avatar", person_id: "u-1", type: "image/svg+xml" }, 400],
      ];
      for (const [body, status] of cases) {
        expect((await grant(mine, body)).status).toBe(status);
      }

      // What the worker declared is not what bounds the upload: the grant is.
      const avatar = await granted(mine, { kind: "avatar", person_id: "u-1" });
      const big = new Uint8Array(MB + 1);
      big.set(PNG);
      expect((await upload(avatar.upload_url, big)).status).toBe(413);
      const html = new TextEncoder().encode("<svg onload=alert(1)>");
      expect((await upload(avatar.upload_url, html, "image/png")).status).toBe(
        415,
      );
      expect(await files().get("org_1", "home", avatar.path)).toBeNull();
    });

    it("a person's picture: grant, upload, and the person's messages show it", async () => {
      const mine = await connect("org_1", "bot-1");
      const { path, upload_url } = await granted(mine, {
        kind: "avatar",
        person_id: "u-1",
        type: "image/png",
      });
      expect(path).toBe("channels/avatars/discord/u-1");
      const put = await upload(upload_url, PNG);
      expect(put.status).toBe(200);
      expect((await put.json()).entry.updatedBy).toBe(
        "system:channels-avatars",
      );

      const res = await post(
        "org_1",
        mine.id,
        {
          events: [
            {
              type: "person.upsert",
              person: { id: "u-1", name: "Someone", avatar_path: path },
            },
            message([]),
          ],
        },
        mine.token,
      );
      expect(await res.json()).toEqual({
        accepted: 2,
        media: { copied: 1, pending: 0 },
      });
      expect((await stored(mine.id))[0]?.author_avatar_path).toBe(path);

      // A later upsert without the picture keeps it.
      await post(
        "org_1",
        mine.id,
        {
          events: [
            { type: "person.upsert", person: { id: "u-1", raw: { a: 1 } } },
          ],
        },
        mine.token,
      );
      expect((await stored(mine.id))[0]?.author_avatar_path).toBe(path);
    });

    it("a full volume answers the upload with the filesystem's 413", async () => {
      const mine = await connect("org_1", "bot-1");
      const { path, upload_url } = await granted(mine, photo);
      // Manifest-only file: counts toward usage without storing the bytes.
      await files().putFile({
        organizationId: "org_1",
        volume: "home",
        path: "filler.bin",
        parent: "",
        contentHash: "0".repeat(64),
        size: 10 * 1024 * 1024 * 1024,
        actor: "user_1",
      });
      const put = await upload(upload_url, PNG);
      expect(put.status).toBe(413);
      expect((await put.json()).error).toContain("volume quota");
      expect(await files().get("org_1", "home", path)).toBeNull();
    });

    it("a message deleted or withheld at the source loses its files", async () => {
      const mine = await connect("org_1", "bot-1");
      const send = (events: unknown[]) =>
        post("org_1", mine.id, { events }, mine.token);
      const put = async () => {
        const { path, upload_url } = await granted(mine, photo);
        expect((await upload(upload_url, PNG)).status).toBe(200);
        await send([message([{ type: "image/png", path }])]);
        return path;
      };

      const path = await put();
      const deleted = await send([
        {
          type: "message.delete",
          message: { id: "m-1", conversation_id: "chat-1" },
        },
      ]);
      expect(await deleted.json()).toEqual({ accepted: 1 });
      expect(await files().get("org_1", "home", path)).toBeNull();

      await put();
      await send([
        message([{ type: "image/png", path }], { raw: { withheld: true } }),
      ]);
      expect(await files().get("org_1", "home", path)).toBeNull();
      expect((await stored(mine.id))[0]?.attachments).toBeNull();
    });
  });

  describe("by the token alone", () => {
    const call = (
      route: "whoami" | "events" | "uploads",
      bearer: string,
      body?: unknown,
    ) =>
      app.fetch(
        new Request(`http://test/api/channels/ingest/${route}`, {
          method: route === "whoami" ? "GET" : "POST",
          headers: {
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            "content-type": "application/json",
          },
          body:
            route === "whoami"
              ? undefined
              : typeof body === "string"
                ? body
                : JSON.stringify(body),
        }),
      );
    const photo = {
      kind: "attachment",
      conversation_id: "chat-1",
      message_id: "m-1",
      type: "image/png",
    };
    const bodies = {
      whoami: undefined,
      events: { events: events(1) },
      uploads: photo,
    };
    const routes = ["whoami", "events", "uploads"] as const;
    const addOrg = (id: string, slug: string, metadata?: string) =>
      database.db
        .insertInto("organization")
        .values({
          id,
          slug,
          name: slug,
          metadata: metadata ?? null,
          createdAt: new Date().toISOString(),
        })
        .execute();

    it("whoami names the token's organization and connection, and nothing else", async () => {
      await addOrg("org_ingest", "ingest-team");
      const created = await channels.createConnection({
        organizationId: "org_ingest",
        source: "whatsapp",
        externalId: "+5500000000000",
        name: "Support line",
        kind: "business",
      });
      if (!created) throw new Error("connection not created");
      const bare = await connect("org_1", "bot-1");

      const res = await call("whoami", created.token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        organization: { id: "org_ingest", slug: "ingest-team" },
        connection: {
          id: created.connection.id,
          source: "whatsapp",
          external_id: "+5500000000000",
          name: "Support line",
          kind: "business",
        },
      });
      expect(await (await call("whoami", bare.token)).json()).toEqual({
        organization: { id: "org_1", slug: "org_1" },
        connection: {
          id: bare.id,
          source: "discord",
          external_id: "bot-1",
          name: null,
          kind: null,
        },
      });
    });

    it("refuses a missing, malformed, unknown, rotated or deleted token, and an archived org's, alike", async () => {
      const rotated = await connect("org_1", "bot-1");
      expect(await channels.rotateToken("org_1", rotated.id)).toMatch(/^chit_/);
      const deleted = await connect("org_1", "bot-2");
      await channels.deleteConnection("org_1", deleted.id);
      await addOrg("org_gone", "gone-team", JSON.stringify({ archived: true }));
      const archived = await connect("org_gone", "bot-1");

      for (const token of [
        "",
        "not-a-token",
        `chit_${"0".repeat(64)}`,
        rotated.token,
        `${rotated.token}0`,
        rotated.token.toUpperCase(),
        deleted.token,
        archived.token,
      ]) {
        for (const route of routes) {
          const res = await call(route, token, bodies[route]);
          expect(res.status).toBe(401);
          expect(await res.json()).toEqual({ error: "Unauthorized" });
        }
      }
    });

    it("events: the same answers as under the org's path, into the token's connection only", async () => {
      await addOrg("org_ingest", "ingest-team");
      const mine = await connect("org_ingest", "bot-1");
      const sibling = await connect("org_ingest", "bot-2");
      const foreign = await connect("org_1", "bot-1");

      for (const body of [
        "not json",
        {},
        { events: [] },
        { events: events(501) },
      ]) {
        const byToken = await call("events", mine.token, body);
        const byPath = await post("ingest-team", mine.id, body, mine.token);
        expect(byToken.status).toBe(400);
        expect(await byToken.json()).toEqual(await byPath.json());
      }

      const batch = {
        events: [
          {
            type: "conversation.upsert",
            conversation: { id: "chat-1", kind: "channel", title: "general" },
          },
          ...events(3),
        ],
      };
      const res = await call("events", mine.token, batch);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: 4 });
      expect(
        await (await post("ingest-team", mine.id, batch, mine.token)).json(),
      ).toEqual({ accepted: 4 });

      const messagesOf = async (org: string, connectionId: string) =>
        (
          await channels.listMessages(org, {
            connectionId,
            conversationId: "chat-1",
            limit: 10,
          })
        ).messages;
      expect(await messagesOf("org_ingest", mine.id)).toHaveLength(3);
      expect(await messagesOf("org_ingest", sibling.id)).toEqual([]);
      expect(await messagesOf("org_1", foreign.id)).toEqual([]);
    });

    it("uploads: the grant points at the org's own upload route, and the file lands there", async () => {
      await addOrg("org_ingest", "ingest-team");
      const mine = await connect("org_ingest", "bot-1");
      const png = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);

      for (const [body, status] of [
        ["not json", 400],
        [{ kind: "attachment", conversation_id: "chat-1" }, 400],
        [{ ...photo, size: 25 * 1024 * 1024 + 1 }, 413],
      ] as const) {
        const byToken = await call("uploads", mine.token, body);
        const byPath = await app.fetch(
          new Request(
            `http://test/api/ingest-team/channels/connections/${mine.id}/uploads`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${mine.token}`,
                "content-type": "application/json",
              },
              body: typeof body === "string" ? body : JSON.stringify(body),
            },
          ),
        );
        expect(byToken.status).toBe(status);
        expect(await byToken.json()).toEqual(await byPath.json());
      }

      const res = await call("uploads", mine.token, photo);
      expect(res.status).toBe(200);
      const { path, upload_url } = (await res.json()) as {
        path: string;
        upload_url: string;
      };
      expect(path).toBe(`channels/media/${mine.id}/chat-1/m-1/0.png`);
      const target = new URL(upload_url).pathname;
      expect(target).toStartWith("/api/ingest-team/fs/home/upload/");

      try {
        const put = await app.fetch(
          new Request(`http://test${target}`, { method: "PUT", body: png }),
        );
        expect(put.status).toBe(200);
        expect(
          await new OrgFsEntryStorage(database.db).get(
            "org_ingest",
            "home",
            path,
          ),
        ).not.toBeNull();

        const sent = await call("events", mine.token, {
          events: [
            {
              type: "message.upsert",
              message: {
                id: "m-1",
                conversation_id: "chat-1",
                ts: "2026-01-01T00:00:00.000Z",
                attachments: [{ type: "image/png", path }],
              },
            },
          ],
        });
        expect(await sent.json()).toEqual({
          accepted: 1,
          media: { copied: 1, pending: 0 },
        });
      } finally {
        await rm("./data/assets/org_ingest", { recursive: true, force: true });
      }
    });

    it("a blocked org's writes answer 403 as under its path; whoami still answers", async () => {
      await addOrg("org_ingest_blocked", "blocked-team");
      const mine = await connect("org_ingest_blocked", "bot-1");
      await new OrganizationNoticeStorage(database.db).setActive({
        organizationId: "org_ingest_blocked",
        notice: { severity: "block", title: "Blocked", message: "Blocked" },
        by: "user_1",
      });
      invalidateOrgNoticeCache("org_ingest_blocked");

      const byPath = await post(
        "blocked-team",
        mine.id,
        { events: events(1) },
        mine.token,
      );
      expect(byPath.status).toBe(403);
      const refusal = await byPath.json();
      expect(refusal.code).toBe("org_blocked");
      for (const route of ["events", "uploads"] as const) {
        const res = await call(route, mine.token, bodies[route]);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(refusal);
      }
      expect((await call("whoami", mine.token)).status).toBe(200);
      // Auth still comes first: a blocked org is not disclosed to a bad token.
      expect(
        (await call("events", `chit_${"0".repeat(64)}`, bodies.events)).status,
      ).toBe(401);
      invalidateOrgNoticeCache("org_ingest_blocked");
    });
  });
});
