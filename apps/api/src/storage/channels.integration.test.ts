import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { type ChannelEvent, ChannelsStorage } from "./channels";

describe("ChannelsStorage", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  const orgId = "org_channels_a";
  const otherOrg = "org_channels_b";
  let n = 0;

  /** A fresh connection per test, so tests don't share rows. */
  const connect = async (org = orgId) => {
    const created = await channels.createConnection({
      organizationId: org,
      source: "whatsapp",
      externalId: `+5500000000${++n}`,
      name: "Support line",
    });
    if (!created) throw new Error("connection not created");
    return created;
  };

  const message = (
    conversationId: string,
    id: string,
    ts: string,
    extra: Record<string, unknown> = {},
  ): ChannelEvent =>
    ({
      type: "message.upsert",
      message: {
        id,
        conversation_id: conversationId,
        ts: new Date(ts),
        ...extra,
      },
    }) as ChannelEvent;

  const count = async (table: string, connectionId: string) => {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.table(`channels.${table}`)}
      WHERE connection_id = ${connectionId}
    `.execute(database.db);
    return rows[0]?.n ?? 0;
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    channels = new ChannelsStorage(database.db);
    const now = new Date().toISOString();
    for (const id of [orgId, otherOrg]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${id}, ${id}, ${id}, ${now})
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  test("a new connection returns its token once and stores only its hash", async () => {
    const { connection, token } = await connect();
    expect(token).toMatch(/^chit_[0-9a-f]{64}$/);
    expect(connection.id).toMatch(/^chan_/);
    expect(connection).not.toHaveProperty("token_hash");
    const row = await database.db
      .selectFrom("channels.connections")
      .select("token_hash")
      .where("id", "=", connection.id)
      .executeTakeFirstOrThrow();
    expect(row.token_hash).toBe(
      createHash("sha256").update(token).digest("hex"),
    );
    expect(await channels.connectionForToken(token)).toEqual({
      id: connection.id,
      organizationId: orgId,
      source: connection.source,
      externalId: connection.external_id,
      name: "Support line",
      kind: null,
      organization: { id: orgId, slug: orgId, name: orgId, metadata: null },
    });
  });

  test("the same account can't be connected twice in an org", async () => {
    const { connection } = await connect();
    expect(
      await channels.createConnection({
        organizationId: orgId,
        source: connection.source,
        externalId: connection.external_id,
      }),
    ).toBeNull();
  });

  test("rotating a token retires the old one", async () => {
    const { connection, token } = await connect();
    const fresh = await channels.rotateToken(orgId, connection.id);
    expect(fresh).toMatch(/^chit_/);
    expect(await channels.connectionForToken(token)).toBeNull();
    expect((await channels.connectionForToken(fresh ?? ""))?.id).toBe(
      connection.id,
    );
    expect(await channels.rotateToken(otherOrg, connection.id)).toBeNull();
  });

  describe("a native connection", () => {
    const site = "native.example.atlassian.net";
    const native = (org: string, createdBy: string | null = null) =>
      channels.createNativeConnection(org, {
        source: "jira",
        externalId: site,
        name: site,
        kind: "api_token",
        createdBy,
      });

    test("is created linked, once per org and account", async () => {
      const first = await native(orgId, "user_gone");
      const again = await native(orgId);
      expect(again.id).toBe(first.id);
      expect(first).toMatchObject({
        source: "jira",
        external_id: site,
        name: site,
        kind: "api_token",
        // Not a user (any more): the foreign key can't hold it.
        created_by: null,
        virtual: false,
      });
      const row = await database.db
        .selectFrom("channels.connections")
        .select(["created_at", "source_linked_at", "source_linked_by"])
        .where("id", "=", first.id)
        .executeTakeFirstOrThrow();
      expect(row.source_linked_at).toEqual(row.created_at);
      expect(row.source_linked_by).toBe("user_gone");
      // The org's own credential: a shared account, nobody's own login.
      expect(await channels.actionTarget(orgId, first.id)).toMatchObject({
        source: "jira",
        externalId: site,
        linked: true,
        kind: "bot",
      });
    });

    test("two orgs can each connect the same site", async () => {
      const ours = await native(orgId);
      const theirs = await native(otherOrg);
      expect(theirs.id).not.toBe(ours.id);
      expect((await channels.actionTarget(otherOrg, theirs.id))?.linked).toBe(
        true,
      );
    });

    test("has nothing in the hub: no sync, no admin link, no token", async () => {
      const hub = await connect();
      await channels.setSourceLink(orgId, hub.connection.id, "admin");
      const { id } = await native(orgId);
      const synced = (await channels.listSourceSyncs()).map((s) => s.id);
      expect(synced).toContain(hub.connection.id);
      expect(synced).not.toContain(id);
      expect(
        (await channels.listAdminConnections(orgId)).map((c) => c.id),
      ).not.toContain(id);
      expect(await channels.setSourceLink(orgId, id, null)).toBe("native");
      expect(await channels.setSourceLink(orgId, id, "admin")).toBe("native");
      expect((await channels.actionTarget(orgId, id))?.linked).toBe(true);
      expect(await channels.rotateToken(orgId, id)).toBeNull();
    });
  });

  test("the same batch twice leaves the same rows", async () => {
    const { connection } = await connect();
    const batch: ChannelEvent[] = [
      {
        type: "conversation.upsert",
        conversation: { id: "chat-twice", kind: "group", title: "Team" },
      },
      { type: "person.upsert", person: { id: "p-1", name: "Person One" } },
      message("chat-twice", "m-1", "2026-01-01T10:00:00.000Z", {
        text: "first",
        attachments: [{ name: "a.png", type: "image/png", size: 10 }],
      }),
      message("chat-twice", "m-2", "2026-01-01T10:01:00.000Z", {
        text: "draft",
      }),
      // The same key again in one batch: the last one wins.
      message("chat-twice", "m-2", "2026-01-01T10:01:00.000Z", {
        text: "second",
      }),
    ];
    await channels.ingest(orgId, connection.id, batch);
    await channels.ingest(orgId, connection.id, batch);
    expect(await count("conversations", connection.id)).toBe(1);
    expect(await count("people", connection.id)).toBe(1);
    expect(await count("messages", connection.id)).toBe(2);

    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-twice",
      limit: 10,
    });
    expect(messages.map((m) => [m.id, m.text])).toEqual([
      ["m-2", "second"],
      ["m-1", "first"],
    ]);
    expect(messages[1]?.attachments).toEqual([
      { name: "a.png", type: "image/png", size: 10 },
    ]);

    const [listed] = await channels
      .listConnections(orgId)
      .then((all) => all.filter((c) => c.id === connection.id));
    expect(listed?.last_event_at).not.toBeNull();
  });

  test("a thread reads as its first message and its replies", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      // Slack-shaped: the first message's id is the thread's, and it was
      // stored before anyone replied, so it carries no thread_id.
      message("chat-thread", "C1/100.1", "2026-01-01T10:00:00.000Z", {
        text: "root",
      }),
      message("chat-thread", "C1/100.2", "2026-01-01T10:01:00.000Z", {
        text: "elsewhere",
      }),
      message("chat-thread", "C1/100.3", "2026-01-02T10:00:00.000Z", {
        text: "reply one",
        thread_id: "C1/100.1",
      }),
      message("chat-thread", "C1/100.4", "2026-01-03T10:00:00.000Z", {
        text: "reply two",
        thread_id: "C1/100.1",
      }),
      message("chat-thread", "C1/100.5", "2026-01-03T11:00:00.000Z", {
        text: "other thread",
        thread_id: "C1/100.2",
      }),
    ]);
    const page = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-thread",
      threadId: "C1/100.1",
      limit: 2,
    });
    expect(page.messages.map((m) => m.text)).toEqual([
      "reply two",
      "reply one",
    ]);
    const older = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-thread",
      threadId: "C1/100.1",
      limit: 2,
      before: page.nextBefore ?? undefined,
    });
    expect(older.messages.map((m) => m.text)).toEqual(["root"]);
    expect(older.nextBefore).toBeNull();
  });

  test("reads back one message's raw, only in its own conversation and not once deleted", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("board:42", "issue:1", "2026-01-01T10:00:00.000Z", {
        raw: { key: "EX-1" },
      }),
      message("board:42", "issue:2", "2026-01-01T10:00:00.000Z"),
    ]);
    const raw = (conversation: string, id: string, org = orgId) =>
      channels.messageRaw(org, connection.id, conversation, id);
    expect(await raw("board:42", "issue:1")).toEqual({ key: "EX-1" });
    expect(await raw("board:42", "issue:2")).toBeNull();
    expect(await raw("board:43", "issue:1")).toBeNull();
    expect(await raw("board:42", "issue:1", otherOrg)).toBeNull();
    await channels.ingest(orgId, connection.id, [
      {
        type: "message.delete",
        message: { id: "issue:1", conversation_id: "board:42" },
      },
    ]);
    expect(await raw("board:42", "issue:1")).toBeNull();
  });

  test("an upsert that omits a field keeps what was stored", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T10:00:00.000Z", { text: "hello" }),
    ]);
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T10:00:00.000Z", {
        derived_text: "transcribed",
      }),
    ]);
    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(messages[0]).toMatchObject({
      text: "hello",
      derived_text: "transcribed",
    });
  });

  describe("messages addressed to the bot", () => {
    const stored = async (connectionId: string) =>
      database.db
        .selectFrom("channels.messages")
        .select([
          "external_id",
          "addressed",
          "addressed_connection_id",
          "mentions",
          "text",
        ])
        .where("connection_id", "=", connectionId)
        .orderBy("external_id")
        .execute();

    test("a later copy that doesn't say keeps addressed and mentions", async () => {
      const { connection } = await connect();
      const ts = "2026-03-01T10:00:00.000Z";
      const addressed = (inserted: boolean) => ({
        addressed: [
          {
            connectionId: connection.id,
            addressedConnectionId: connection.id,
            conversationId: "chat-1",
            externalId: "m-1",
            ts: new Date(ts),
            inserted,
          },
        ],
      });
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", ts, {
            text: "@bot hi",
            addressed: true,
            mentions: ["bot"],
          }),
        ]),
      ).toMatchObject(addressed(true));

      // The hub's copy, a minute later: neither field.
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", ts, { text: "@bot hi (edited)" }),
        ]),
      ).toMatchObject(addressed(false));
      expect(await stored(connection.id)).toEqual([
        {
          external_id: "m-1",
          addressed: true,
          addressed_connection_id: connection.id,
          mentions: ["bot"],
          text: "@bot hi (edited)",
        },
      ]);

      // The worker itself says it no longer is (an edit dropped the mention).
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", ts, { addressed: false, mentions: [] }),
        ]),
      ).toMatchObject({ addressed: [] });
      expect(await stored(connection.id)).toEqual([
        expect.objectContaining({
          addressed: false,
          addressed_connection_id: null,
          mentions: [],
        }),
      ]);
    });

    test("turning the dispatcher on skips what was said before; off, or on again, keeps its position", async () => {
      const { connection } = await connect();
      const toggle = (enabled: boolean) =>
        channels.setConversationDispatcher(orgId, {
          connectionId: connection.id,
          conversationId: "chat-1",
          enabled,
        });
      const position = async () =>
        database.db
          .selectFrom("channels.conversations")
          .select([
            "dispatcher_enabled",
            "dispatched_through_ts",
            "dispatched_through_id",
          ])
          .where("connection_id", "=", connection.id)
          .where("external_id", "=", "chat-1")
          .executeTakeFirstOrThrow();
      const at = (enabled: boolean, ts: string | null, id: string | null) => ({
        dispatcher_enabled: enabled,
        dispatched_through_ts: ts ? new Date(ts) : null,
        dispatched_through_id: id,
      });
      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-2", "2026-03-01T10:01:00.000Z"),
        message("chat-1", "m-1", "2026-03-01T10:00:00.000Z"),
      ]);
      expect(await position()).toEqual(at(false, null, null));

      expect(await toggle(true)).toBe(true);
      expect(await position()).toEqual(
        at(true, "2026-03-01T10:01:00.000Z", "m-2"),
      );

      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-3", "2026-03-01T10:02:00.000Z"),
      ]);
      // On again while on: m-3 is still to be answered.
      await toggle(true);
      expect(await position()).toEqual(
        at(true, "2026-03-01T10:01:00.000Z", "m-2"),
      );
      await toggle(false);
      expect(await position()).toEqual(
        at(false, "2026-03-01T10:01:00.000Z", "m-2"),
      );
      // Back on: what came while it was off is not answered.
      await toggle(true);
      expect(await position()).toEqual(
        at(true, "2026-03-01T10:02:00.000Z", "m-3"),
      );
    });

    test("a batch with nothing addressed returns none", async () => {
      const { connection } = await connect();
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", "2026-03-01T10:00:00.000Z"),
          message("chat-1", "m-2", "2026-03-01T10:01:00.000Z", {
            addressed: false,
            mentions: ["someone"],
          }),
        ]),
      ).toMatchObject({ addressed: [] });
      expect(
        await channels.ingest(orgId, connection.id, [
          {
            type: "conversation.upsert",
            conversation: { id: "chat-1", title: "No messages here" },
          },
        ]),
      ).toMatchObject({ addressed: [] });
    });

    test("a deleted or withheld message is not reported, and a withheld one keeps no mentions", async () => {
      const { connection } = await connect();
      const at = "2026-03-01T10:00:00.000Z";
      const said = { addressed: true, mentions: ["bot"] };
      // Deleted further down the same batch.
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", at, said),
          {
            type: "message.delete",
            message: { id: "m-1", conversation_id: "chat-1" },
          },
        ]),
      ).toMatchObject({ addressed: [] });
      // Deleted before, upserted again.
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-1", at, said),
        ]),
      ).toMatchObject({ addressed: [] });
      // Withheld from the start, and withheld later.
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-2", at, { ...said, raw: { withheld: true } }),
          message("chat-1", "m-3", at, said),
        ]),
      ).toMatchObject({ addressed: [{ externalId: "m-3" }] });
      expect(
        await channels.ingest(orgId, connection.id, [
          message("chat-1", "m-3", at, { raw: { withheld: true } }),
        ]),
      ).toMatchObject({ addressed: [] });
      expect(
        (await stored(connection.id)).map((m) => [m.external_id, m.mentions]),
      ).toEqual([
        ["m-1", ["bot"]],
        ["m-2", null],
        ["m-3", null],
      ]);
    });
  });

  describe("attachments a later copy of the message doesn't know the files of", () => {
    const path = "channels/media/whatsapp/chat-1/m-1/0.png";
    const media = {
      status: "copied",
      conversation_id: "chat-1",
      message_id: "m-1",
    };
    const TS = "2026-01-01T10:00:00.000Z";
    /** Stores `first`, then `second`, and reads the attachments back. */
    const after = async (first: unknown, second: Record<string, unknown>) => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-1", TS, { attachments: first }),
      ]);
      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-1", TS, second),
      ]);
      const { rows } = await sql<{ attachments: unknown }>`
        SELECT attachments FROM channels.messages
        WHERE connection_id = ${connection.id} AND external_id = 'm-1'
      `.execute(database.db);
      return rows[0]?.attachments;
    };
    const stored = [
      { name: "a.png", type: "image/png", path, media },
      { type: "audio/ogg" },
    ];

    test("the same file without a path keeps the stored path and media, and takes what else came", async () => {
      expect(
        await after(stored, {
          attachments: [
            { name: "a.png", type: "image/png", size: 10, url: "https://x/a" },
            { type: "audio/ogg", size: 4 },
          ],
        }),
      ).toEqual([
        {
          name: "a.png",
          type: "image/png",
          size: 10,
          url: "https://x/a",
          path,
          media,
        },
        { type: "audio/ogg", size: 4 },
      ]);
      // Neither names a file: both absent counts as the same.
      expect(
        await after([{ path, media }, { path }], { attachments: [{}, {}] }),
      ).toEqual([{ path, media }, { path }]);
    });

    test("another name or type at that position, or another position, is another file", async () => {
      for (const attachments of [
        [{ name: "b.png", type: "image/png" }],
        [{ name: "a.png", type: "image/jpeg" }],
        [{ type: "image/png" }],
        [{ type: "audio/ogg" }, { name: "a.png", type: "image/png" }],
        [],
      ]) {
        expect(await after(stored, { attachments })).toEqual(attachments);
      }
    });

    test("an attachment that names its own path or state replaces the stored one, unless its file is still to come and the stored one's is there", async () => {
      const moved = "channels/media/whatsapp/chat-1/m-1/a.png";
      const pending = { ...media, status: "pending" };
      const atSource = { ...media, status: "at_source" };
      const file = { name: "a.png", type: "image/png" };
      const coming = [{ ...file, path: moved, media: pending }];
      expect(await after(stored, { attachments: coming })).toEqual([
        { ...file, path, media },
      ]);
      expect(await after(coming, { attachments: coming })).toEqual(coming);
      const there = [{ ...file, path: moved, media }];
      expect(await after(stored, { attachments: there })).toEqual(there);
      expect(await after(coming, { attachments: there })).toEqual(there);
      expect(
        await after(stored, {
          attachments: [{ name: "a.png", type: "image/png", media: atSource }],
        }),
      ).toEqual([{ name: "a.png", type: "image/png", media: atSource }]);
    });

    test("a shorter list drops the rest, and an omitted one keeps everything", async () => {
      expect(
        await after(stored, {
          attachments: [{ name: "a.png", type: "image/png" }],
        }),
      ).toEqual([{ name: "a.png", type: "image/png", path, media }]);
      expect(await after(stored, { text: "edited" })).toEqual(stored);
    });

    test("a withheld message keeps no attachment, and a deleted one takes the list as it comes", async () => {
      expect(
        await after(stored, {
          attachments: [{ name: "a.png", type: "image/png" }],
          raw: { withheld: true },
        }),
      ).toBeNull();

      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-1", TS, { attachments: stored }),
        {
          type: "message.delete",
          message: { id: "m-1", conversation_id: "chat-1" },
        },
      ]);
      await channels.ingest(orgId, connection.id, [
        message("chat-1", "m-1", TS, {
          attachments: [{ name: "a.png", type: "image/png" }],
        }),
      ]);
      const { rows } = await sql<{ attachments: unknown }>`
        SELECT attachments FROM channels.messages
        WHERE connection_id = ${connection.id} AND external_id = 'm-1'
      `.execute(database.db);
      expect(rows[0]?.attachments).toEqual([
        { name: "a.png", type: "image/png" },
      ]);
    });
  });

  test("messageFiles tells whose each file is; a group's is every connection's", async () => {
    // Organizations of its own: other tests' connections would be there too.
    const org = "org_channels_files";
    const elsewhere = "org_channels_files_other";
    for (const id of [org, elsewhere]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${id}, ${id}, ${id}, ${new Date().toISOString()})
      `.execute(database.db);
    }
    const connected = async (organizationId: string) => ({
      id: (await connect(organizationId)).connection.id,
      source: "whatsapp",
      organizationId,
    });
    const mine = await connected(org);
    const sibling = await connected(org);
    const foreign = await connected(elsewhere);
    const at = (owner: string, id: string, name: string) =>
      `channels/media/${owner}/chat-1/${id}/${name}`;
    const store = (
      connection: { id: string; organizationId: string },
      id: string,
      paths: string[],
      chat = "chat-1",
    ) =>
      channels.ingest(connection.organizationId, connection.id, [
        message(chat, id, "2026-01-01T10:00:00.000Z", {
          attachments: [
            { type: "audio/ogg" },
            ...paths.map((path) => ({ path })),
          ],
        }),
      ]);
    const remove = (connection: { id: string; organizationId: string }) =>
      channels.ingest(connection.organizationId, connection.id, [
        {
          type: "message.delete",
          message: { id: "m-1", conversation_id: "chat-1" },
        },
      ]);
    await store(mine, "m-1", [
      at("whatsapp", "m-1", "0.png"),
      at(mine.id, "m-1", "1.png"),
    ]);
    await store(sibling, "m-1", [at("whatsapp", "m-1", "0.png")]);
    await store(sibling, "m-2", [at("whatsapp", "m-2", "0.png")]);
    await store(foreign, "m-1", [at("whatsapp", "m-1", "9.png")]);
    const heldOf = async (chat: string, ...ids: string[]) => {
      const { connections, inCommon, files } = await channels.messageFiles(
        mine,
        ids.map((messageId) => ({ conversationId: chat, messageId })),
      );
      expect(connections.sort()).toEqual([mine.id, sibling.id].sort());
      return {
        inCommon: [...inCommon],
        files: files
          .map((f) => [f.messageId, f.path, f.own ? "own" : "other"].join(" "))
          .sort(),
      };
    };
    expect(await heldOf("chat-1", "m-1", "m-3")).toEqual({
      inCommon: [],
      files: [
        `m-1 ${at("whatsapp", "m-1", "0.png")} other`,
        `m-1 ${at("whatsapp", "m-1", "0.png")} own`,
        `m-1 ${at(mine.id, "m-1", "1.png")} own`,
      ].sort(),
    });
    // A deleted message has no file.
    await remove(sibling);
    expect((await heldOf("chat-1", "m-1")).files).toHaveLength(2);

    const path = `channels/media/${sibling.id}/group-1/m-1/0.png`;
    await channels.ingest(org, sibling.id, [
      {
        type: "conversation.upsert",
        conversation: { id: "group-1", kind: "group" },
      },
    ]);
    await store(sibling, "m-1", [path], "group-1");
    expect(await heldOf("group-1", "m-1")).toEqual({
      inCommon: ["group-1"],
      files: [`m-1 ${path} own`],
    });
  });

  test("a withheld message lists as withheld, without its content", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T10:00:00.000Z", { text: "plain" }),
      message("chat-1", "m-2", "2026-01-01T10:01:00.000Z", {
        text: "secret",
      }),
    ]);
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-2", "2026-01-01T10:01:00.000Z", {
        raw: { withheld: true },
      }),
    ]);
    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(messages.map((m) => [m.id, m.text, m.withheld])).toEqual([
      ["m-2", null, true],
      ["m-1", "plain", false],
    ]);
  });

  test("a copy read before the stored one changes nothing; a later one applies, and so does one that doesn't say when", async () => {
    const { connection } = await connect();
    const read = (minute: string) => ({
      observed_at: new Date(`2026-01-01T10:${minute}:00.000Z`),
    });
    const send = (extra: Record<string, unknown>) =>
      channels.ingest(orgId, connection.id, [
        message("chat-1", "m-1", "2026-01-01T10:00:00.000Z", extra),
      ]);
    const stored = async () => {
      const { messages } = await channels.listMessages(orgId, {
        connectionId: connection.id,
        conversationId: "chat-1",
        limit: 10,
      });
      return messages.map((m) => [m.text, m.withheld]);
    };

    await send({ text: "first", ...read("01") });
    await send({ raw: { withheld: true }, ...read("05") });
    // Stored late: the content doesn't come back, and nothing is offered.
    expect(
      await send({ text: "first", raw: { withheld: false }, ...read("03") }),
    ).toEqual({ addressed: [], inserted: [] });
    expect(await stored()).toEqual([[null, true]]);

    await send({ text: "newer", raw: { withheld: false }, ...read("06") });
    expect(await stored()).toEqual([["newer", false]]);

    await send({ text: "no time" });
    expect(await stored()).toEqual([["no time", false]]);
    // The stored time stays after a copy that doesn't say.
    await send({ text: "first", ...read("03") });
    expect(await stored()).toEqual([["no time", false]]);
  });

  test("an issue's root lists its card from what the source kept; other messages none", async () => {
    const { connection } = await connect();
    const issueRaw = {
      key: "EX-1",
      url: "https://example.atlassian.net/browse/EX-1",
      status: "In Progress",
      statusCategory: "indeterminate",
      assignee: { accountId: "acct-bob", displayName: "Bob" },
      issuetype: "Bug",
      priority: "High",
      labels: [],
      sprint: null,
      parentKey: null,
    };
    await channels.ingest(orgId, connection.id, [
      message("board:1", "issue:1", "2026-01-01T10:00:00.000Z", {
        kind: "issue",
        text: "**EX-1** Checkout",
        raw: issueRaw,
      }),
      message("board:1", "issue:2", "2026-01-01T10:01:00.000Z", {
        kind: "issue",
        text: "**EX-2** Login",
        raw: {
          ...issueRaw,
          key: "EX-2",
          url: "javascript:alert(1)",
          assignee: null,
        },
      }),
      message("board:1", "comment:1", "2026-01-01T10:02:00.000Z", {
        kind: "comment",
        text: "On it",
        raw: issueRaw,
      }),
    ]);
    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "board:1",
      limit: 10,
    });
    expect(messages.map((m) => [m.id, m.issue])).toEqual([
      ["comment:1", null],
      [
        "issue:2",
        {
          key: "EX-2",
          url: null,
          status: "In Progress",
          status_category: "indeterminate",
          assignee: null,
          issue_type: "Bug",
          priority: "High",
        },
      ],
      [
        "issue:1",
        {
          key: "EX-1",
          url: "https://example.atlassian.net/browse/EX-1",
          status: "In Progress",
          status_category: "indeterminate",
          assignee: { id: "acct-bob", name: "Bob" },
          issue_type: "Bug",
          priority: "High",
        },
      ],
    ]);
  });

  test("a message before its conversation creates a stub the conversation later fills", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-early", "m-1", "2026-01-02T00:00:00.000Z"),
    ]);
    let { conversations } = await channels.listConversations(orgId, {
      connectionId: connection.id,
      limit: 10,
    });
    expect(conversations).toEqual([
      expect.objectContaining({
        id: "chat-early",
        kind: "unknown",
        title: null,
        last_message_at: "2026-01-02T00:00:00.000Z",
      }),
    ]);

    await channels.ingest(orgId, connection.id, [
      {
        type: "conversation.upsert",
        conversation: { id: "chat-early", kind: "direct", title: "Customer" },
      },
    ]);
    ({ conversations } = await channels.listConversations(orgId, {
      connectionId: connection.id,
      limit: 10,
    }));
    expect(conversations[0]).toMatchObject({
      kind: "direct",
      title: "Customer",
      last_message_at: "2026-01-02T00:00:00.000Z",
    });
  });

  test("last_message_at only moves forward", async () => {
    const { connection } = await connect();
    const lastAt = async () =>
      (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 1,
        })
      ).conversations[0]?.last_message_at;
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-new", "2026-03-01T00:00:00.000Z"),
    ]);
    // An older message (a backfill) and an older conversation timestamp.
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-old", "2026-01-01T00:00:00.000Z"),
      {
        type: "conversation.upsert",
        conversation: {
          id: "chat-1",
          last_message_at: new Date("2026-02-01T00:00:00.000Z"),
        },
      },
    ]);
    expect(await lastAt()).toBe("2026-03-01T00:00:00.000Z");
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-newer", "2026-04-01T00:00:00.000Z"),
    ]);
    expect(await lastAt()).toBe("2026-04-01T00:00:00.000Z");
  });

  test("receiving: false keeps when it first stopped, true clears it, omitted keeps what is stored", async () => {
    const { connection } = await connect();
    /** One batch, with an event per value. */
    const say = (...values: (boolean | undefined)[]) =>
      channels.ingest(
        orgId,
        connection.id,
        values.map((receiving) => ({
          type: "conversation.upsert" as const,
          conversation: { id: "chat-1", receiving },
        })),
      );
    const since = async () =>
      (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 1,
        })
      ).conversations[0]?.not_receiving_since;

    await say(undefined);
    expect(await since()).toBeNull();
    await say(false);
    expect(await since()).toEqual(expect.any(String));

    const first = "2026-01-01T00:00:00.000Z";
    await database.db
      .updateTable("channels.conversations")
      .set({ not_receiving_since: first })
      .where("connection_id", "=", connection.id)
      .execute();
    await say(false);
    await say(undefined);
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-02T00:00:00.000Z"),
    ]);
    expect(await since()).toBe(first);
    await say(true);
    expect(await since()).toBeNull();

    // In one batch, the last event that says it wins.
    await say(true, false, undefined);
    expect(await since()).toEqual(expect.any(String));
    await say(false, true, undefined);
    expect(await since()).toBeNull();
  });

  test("a delete marks the message deleted and hides it from search", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", {
        text: "orçamento aprovado",
      }),
    ]);
    const search = () =>
      channels.searchMessages(orgId, {
        query: "orçamento",
        connectionId: connection.id,
        limit: 10,
      });
    expect((await search()).map((m) => m.id)).toEqual(["m-1"]);

    await channels.ingest(orgId, connection.id, [
      {
        type: "message.delete",
        message: {
          id: "m-1",
          conversation_id: "chat-1",
          deleted_at: new Date("2026-01-01T01:00:00.000Z"),
        },
      },
      // A delete for a message never seen is dropped.
      {
        type: "message.delete",
        message: { id: "m-unknown", conversation_id: "chat-1" },
      },
    ]);
    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(messages).toEqual([
      expect.objectContaining({
        id: "m-1",
        deleted_at: "2026-01-01T01:00:00.000Z",
      }),
    ]);
    expect(await search()).toEqual([]);
  });

  test("only an upsert with restore brings a deleted message back", async () => {
    const { connection } = await connect();
    const listed = async () =>
      (
        await channels.listMessages(orgId, {
          connectionId: connection.id,
          conversationId: "chat-1",
          limit: 10,
        })
      ).messages.map((m) => ({ id: m.id, deleted: m.deleted_at !== null }));
    const del = (id: string): ChannelEvent => ({
      type: "message.delete",
      message: { id, conversation_id: "chat-1" },
    });
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", { text: "one" }),
      message("chat-1", "m-2", "2026-01-01T00:01:00.000Z", { text: "two" }),
    ]);
    await channels.ingest(orgId, connection.id, [del("m-1"), del("m-2")]);

    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", {
        text: "one again",
        restore: true,
      }),
      // Without it, a late copy (the hub's, a retry) doesn't undo the delete.
      message("chat-1", "m-2", "2026-01-01T00:01:00.000Z", { text: "two" }),
    ]);
    expect(await listed()).toEqual([
      { id: "m-2", deleted: true },
      { id: "m-1", deleted: false },
    ]);
    const search = await channels.searchMessages(orgId, {
      query: "again",
      connectionId: connection.id,
      limit: 10,
    });
    expect(search.map((m) => m.id)).toEqual(["m-1"]);

    // A delete later in the same batch still wins.
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", { restore: true }),
      del("m-1"),
    ]);
    expect(await listed()).toEqual([
      { id: "m-2", deleted: true },
      { id: "m-1", deleted: true },
    ]);
  });

  test("search matches stems in text and derived text", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", {
        text: "vamos aprovar os orçamentos",
      }),
      message("chat-1", "m-2", "2026-01-01T00:01:00.000Z", {
        kind: "audio",
        derived_text: "o orçamento chegou",
      }),
      message("chat-1", "m-3", "2026-01-01T00:02:00.000Z", { text: "oi" }),
    ]);
    const found = await channels.searchMessages(orgId, {
      query: "orçamento",
      connectionId: connection.id,
      limit: 10,
    });
    expect(found.map((m) => m.id)).toEqual(["m-2", "m-1"]);
  });

  test("an author's name comes from the person when the message has none", async () => {
    const { connection } = await connect();
    const other = await connect();
    await channels.ingest(orgId, other.connection.id, [
      // Same id on another connection: not this connection's person.
      { type: "person.upsert", person: { id: "p-3", name: "Elsewhere" } },
    ]);
    await channels.ingest(orgId, connection.id, [
      { type: "person.upsert", person: { id: "p-1", name: "Ana Example" } },
      { type: "person.upsert", person: { id: "p-2", name: "Bob Example" } },
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", {
        text: "relatório um",
        author_id: "p-1",
      }),
      message("chat-1", "m-2", "2026-01-01T00:01:00.000Z", {
        text: "relatório dois",
        author_id: "p-2",
        author_name: "Bob At The Time",
      }),
      message("chat-1", "m-3", "2026-01-01T00:02:00.000Z", {
        text: "relatório três",
        author_id: "p-3",
      }),
      message("chat-1", "m-4", "2026-01-01T00:03:00.000Z", {
        text: "relatório quatro",
      }),
    ]);
    const expected = [
      ["m-4", null, null],
      ["m-3", "p-3", null],
      ["m-2", "p-2", "Bob At The Time"],
      ["m-1", "p-1", "Ana Example"],
    ];
    const names = (
      rows: {
        id: string;
        author_id: string | null;
        author_name: string | null;
      }[],
    ) => rows.map((m) => [m.id, m.author_id, m.author_name]);

    const { messages } = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(names(messages)).toEqual(expected);
    const found = await channels.searchMessages(orgId, {
      query: "relatório",
      connectionId: connection.id,
      limit: 10,
    });
    expect(names(found)).toEqual(expected);

    // A rename shows on messages already stored.
    await channels.ingest(orgId, connection.id, [
      { type: "person.upsert", person: { id: "p-1", name: "Ana Renamed" } },
    ]);
    const renamed = await channels.listMessages(orgId, {
      connectionId: connection.id,
      conversationId: "chat-1",
      limit: 10,
    });
    expect(names(renamed.messages).at(-1)).toEqual([
      "m-1",
      "p-1",
      "Ana Renamed",
    ]);
  });

  test("a conversation's participants are its authors, with their person rows", async () => {
    const { connection } = await connect();
    const other = await connect();
    await channels.ingest(orgId, connection.id, [
      {
        type: "person.upsert",
        person: { id: "p-1", name: "Ana Example", email: "ana@example.com" },
      },
      { type: "person.upsert", person: { id: "p-2", phone: "5500000000002" } },
      message("dm-1", "m-1", "2026-01-01T00:00:00.000Z", { author_id: "p-1" }),
      message("dm-1", "m-2", "2026-01-01T00:01:00.000Z", { author_id: "p-1" }),
      message("dm-1", "m-3", "2026-01-01T00:02:00.000Z", {
        author_id: "p-2",
        author_name: "Bob On The Message",
      }),
      // No author: nobody to name.
      message("dm-1", "m-4", "2026-01-01T00:03:00.000Z"),
      message("dm-2", "m-5", "2026-01-01T00:00:00.000Z", { author_id: "p-2" }),
    ]);
    await channels.recordAvatar(connection.id, "p-1", {
      path: "channels/avatars/whatsapp/p-1",
      next_check_at: "2026-02-01T00:00:00.000Z",
    });
    // The same conversation id elsewhere is another conversation.
    await channels.ingest(orgId, other.connection.id, [
      message("dm-1", "m-9", "2026-01-01T00:00:00.000Z", { author_id: "p-9" }),
    ]);

    const found = await channels.conversationParticipants(orgId, [
      { connectionId: connection.id, conversationId: "dm-1" },
      { connectionId: connection.id, conversationId: "dm-2" },
      { connectionId: connection.id, conversationId: "no-such" },
    ]);
    const sorted = (key: string) =>
      [...(found.get(key) ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    expect(sorted(`${connection.id}\u0000dm-1`)).toEqual([
      {
        id: "p-1",
        name: "Ana Example",
        email: "ana@example.com",
        phone: null,
        avatarPath: "channels/avatars/whatsapp/p-1",
        messages: 2,
        lastMessageId: "m-2",
      },
      {
        id: "p-2",
        name: "Bob On The Message",
        email: null,
        phone: "5500000000002",
        avatarPath: null,
        messages: 1,
        lastMessageId: "m-3",
      },
    ]);
    expect(sorted(`${connection.id}\u0000dm-2`).map((p) => p.id)).toEqual([
      "p-2",
    ]);
    expect(found.has(`${connection.id}\u0000no-such`)).toBe(false);
    // Another org reads none of them.
    expect(
      (
        await channels.conversationParticipants(otherOrg, [
          { connectionId: connection.id, conversationId: "dm-1" },
        ])
      ).size,
    ).toBe(0);
    expect(await channels.connectionAccounts(orgId, [connection.id])).toEqual(
      new Map([
        [
          connection.id,
          { externalId: connection.external_id, name: "Support line" },
        ],
      ]),
    );
    expect(
      (await channels.connectionAccounts(otherOrg, [connection.id])).size,
    ).toBe(0);
  });

  test("a number's own authors: who wrote in the 1:1 chats of two or more other people", async () => {
    const { connection } = await connect();
    const ts = "2026-01-01T00:00:00.000Z";
    const ana = "5511980000001@s.whatsapp.net";
    const bia = "5511980000002@s.whatsapp.net";
    await channels.ingest(orgId, connection.id, [
      // Stored without the ninth digit her chat has.
      { type: "person.upsert", person: { id: "p-ana", phone: "551180000001" } },
      { type: "person.upsert", person: { id: "p-own", phone: "15550000009" } },
      // Her number changed: once in a chat that isn't hers now.
      { type: "person.upsert", person: { id: "p-bia", phone: "15550000002" } },
      message(ana, "m-1", ts, { author_id: "p-ana" }),
      message(ana, "m-2", ts, { author_id: "p-own" }),
      message(bia, "m-3", ts, { author_id: "p-bia" }),
      message(bia, "m-4", ts, { author_id: "p-own" }),
    ]);
    expect(await channels.ownNumberAuthors(orgId, connection.id)).toEqual(
      new Set(["p-own"]),
    );
    expect(await channels.personRow(orgId, connection.id, "p-own")).toEqual({
      email: null,
      phone: "15550000009",
    });
    expect(
      await channels.personRow(otherOrg, connection.id, "p-own"),
    ).toBeUndefined();
  });

  test("messages page newest first through the cursor, ties broken by id", async () => {
    const { connection } = await connect();
    const ts = "2026-01-01T00:00:00.000Z";
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "a", ts),
      message("chat-1", "b", ts),
      message("chat-1", "c", "2026-01-01T00:00:01.000Z"),
    ]);
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await channels.listMessages(orgId, {
        connectionId: connection.id,
        conversationId: "chat-1",
        limit: 1,
        before,
      });
      seen.push(...page.messages.map((m) => m.id));
      before = page.nextBefore ?? undefined;
    } while (before);
    expect(seen).toEqual(["c", "b", "a"]);
  });

  test("conversations page by newest activity, never-active ones last", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      { type: "conversation.upsert", conversation: { id: "quiet" } },
      message("old", "m", "2026-01-01T00:00:00.000Z"),
      message("new", "m", "2026-02-01T00:00:00.000Z"),
      message("tie", "m", "2026-02-01T00:00:00.000Z"),
    ]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await channels.listConversations(orgId, {
        connectionId: connection.id,
        limit: 1,
        cursor,
      });
      seen.push(...page.conversations.map((c) => c.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["tie", "new", "old", "quiet"]);
  });

  test("another org sees none of it", async () => {
    const { connection } = await connect();
    await channels.ingest(orgId, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", { text: "segredo" }),
    ]);
    expect(
      (await channels.listConnections(otherOrg)).map((c) => c.id),
    ).not.toContain(connection.id);
    expect(
      (await channels.listConversations(otherOrg, { limit: 50 })).conversations,
    ).toEqual([]);
    expect(
      (
        await channels.listMessages(otherOrg, {
          connectionId: connection.id,
          conversationId: "chat-1",
          limit: 10,
        })
      ).messages,
    ).toEqual([]);
    expect(
      await channels.searchMessages(otherOrg, { query: "segredo", limit: 10 }),
    ).toEqual([]);
    expect(await channels.deleteConnection(otherOrg, connection.id)).toBe(
      false,
    );
  });

  test("deleting a connection takes everything it brought in", async () => {
    const { connection, token } = await connect();
    await channels.ingest(orgId, connection.id, [
      { type: "person.upsert", person: { id: "p-1" } },
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z"),
    ]);
    expect(await channels.deleteConnection(orgId, connection.id)).toBe(true);
    for (const table of ["conversations", "people", "messages"]) {
      expect(await count(table, connection.id)).toBe(0);
    }
    expect(await channels.connectionForToken(token)).toBeNull();
  });

  test("a person's picture state: who is due, what is kept, what a read gets", async () => {
    const { connection } = await connect();
    const other = await connect();
    const person = (
      id: string,
      raw?: Record<string, unknown>,
    ): ChannelEvent => ({
      type: "person.upsert",
      person: { id, name: id, raw },
    });
    await channels.ingest(orgId, connection.id, [
      person("users/1"),
      person("p-2", { source_note: "kept" }),
      person("p-3"),
    ]);
    await channels.ingest(orgId, other.connection.id, [person("users/1")]);
    const now = new Date("2026-01-01T00:00:00.000Z");
    const due = async (limit = 10) =>
      (await channels.listAvatarsDue(connection.id, limit, now)).map(
        (p) => p.externalId,
      );
    expect((await due()).sort()).toEqual(["p-2", "p-3", "users/1"]);
    expect(await due(2)).toHaveLength(2);

    const path = "channels/avatars/whatsapp/users~2F1";
    await channels.recordAvatar(connection.id, "users/1", {
      path,
      next_check_at: "2026-01-02T00:00:00.000Z",
    });
    await channels.recordAvatar(connection.id, "p-2", {
      next_check_at: "2025-12-31T00:00:00.000Z",
    });
    // Never looked at first, then the overdue; the one checked for later waits.
    expect(await due()).toEqual(["p-3", "p-2"]);
    expect(
      await channels.listAvatarsDue(
        connection.id,
        10,
        new Date("2026-01-03T00:00:00.000Z"),
      ),
    ).toContainEqual({
      externalId: "users/1",
      avatar: { path, next_check_at: "2026-01-02T00:00:00.000Z" },
    });

    // A source's raw neither drops the note nor writes one.
    await channels.ingest(orgId, connection.id, [
      person("users/1", { photo_url: "https://cdn.example/a.png" }),
      person("p-2"),
      person("p-3", { avatar: { path: "elsewhere", next_check_at: "x" } }),
    ]);
    const raws = await database.db
      .selectFrom("channels.people")
      .select(["external_id", "raw"])
      .where("connection_id", "=", connection.id)
      .orderBy("external_id")
      .execute();
    expect(raws).toEqual([
      {
        external_id: "p-2",
        raw: {
          source_note: "kept",
          avatar: { next_check_at: "2025-12-31T00:00:00.000Z" },
        },
      },
      { external_id: "p-3", raw: {} },
      {
        external_id: "users/1",
        raw: {
          photo_url: "https://cdn.example/a.png",
          avatar: { path, next_check_at: "2026-01-02T00:00:00.000Z" },
        },
      },
    ]);

    // A read gets the recorded path with the author, per connection.
    for (const id of [connection.id, other.connection.id]) {
      await channels.ingest(orgId, id, [
        message("chat-1", "m-1", "2026-01-01T00:00:00.000Z", {
          text: "fotografia",
          author_id: "users/1",
        }),
        message("chat-1", "m-2", "2026-01-01T00:01:00.000Z", {
          text: "fotografia",
          author_id: "p-2",
        }),
      ]);
    }
    const listed = async (connectionId: string) =>
      (
        await channels.listMessages(orgId, {
          connectionId,
          conversationId: "chat-1",
          limit: 10,
        })
      ).messages.map((m) => [m.id, m.author_avatar_path]);
    expect(await listed(connection.id)).toEqual([
      ["m-2", null],
      ["m-1", path],
    ]);
    expect(await listed(other.connection.id)).toEqual([
      ["m-2", null],
      ["m-1", null],
    ]);
    const found = await channels.searchMessages(orgId, {
      query: "fotografia",
      connectionId: connection.id,
      limit: 10,
    });
    expect(found.map((m) => [m.id, m.author_avatar_path])).toEqual([
      ["m-2", null],
      ["m-1", path],
    ]);
  });

  test("deleting the organization takes its channels", async () => {
    const org = "org_channels_gone";
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${org}, ${org}, ${org}, ${new Date().toISOString()})
    `.execute(database.db);
    const { connection } = await connect(org);
    await channels.ingest(org, connection.id, [
      message("chat-1", "m-1", "2026-01-01T00:00:00.000Z"),
    ]);
    await sql`DELETE FROM "organization" WHERE id = ${org}`.execute(
      database.db,
    );
    expect(await count("messages", connection.id)).toBe(0);
    expect(await count("conversations", connection.id)).toBe(0);
  });

  describe("labels, visibility and share-key scope", () => {
    const conv = (
      id: string,
      extra: Record<string, unknown> = {},
    ): ChannelEvent =>
      ({
        type: "conversation.upsert",
        conversation: { id, ...extra },
      }) as ChannelEvent;

    const ids = (page: { conversations: { id: string }[] }) =>
      page.conversations.map((c) => c.id).sort();

    test("ingested labels become org entities; a new conversation is internal", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("client", {
          visibility: "external",
          labels: [{ key: "account", value: "acme" }],
        }),
        conv("plain"),
      ]);
      const page = await channels.listConversations(orgId, {
        connectionId: connection.id,
        limit: 10,
      });
      const byId = new Map(page.conversations.map((c) => [c.id, c]));
      expect(byId.get("client")?.visibility).toBe("external");
      expect(byId.get("client")?.labels).toMatchObject([
        { key: "account", value: "acme" },
      ]);
      expect(byId.get("plain")?.visibility).toBe("internal");

      const keys = await channels.listLabels(orgId);
      const account = keys.find((k) => k.key === "account");
      expect(account?.values.some((v) => v.value === "acme")).toBe(true);
      // Same pair again: no duplicate entity.
      await channels.ingest(orgId, connection.id, [
        conv("client", { labels: [{ key: "account", value: "acme" }] }),
      ]);
      const again = (await channels.listLabels(orgId)).find(
        (k) => k.key === "account",
      );
      expect(again?.values.filter((v) => v.value === "acme").length).toBe(1);
    });

    test("an omitted visibility keeps the stored one; given labels replace the ingested ones", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("g", {
          visibility: "external",
          labels: [{ key: "account", value: "one" }],
        }),
      ]);
      await channels.ingest(orgId, connection.id, [
        conv("g", {
          title: "Renamed",
          labels: [{ key: "account", value: "two" }],
        }),
      ]);
      const [c] = (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 10,
        })
      ).conversations;
      expect(c?.visibility).toBe("external");
      expect(c?.labels.map((l) => l.value)).toEqual(["two"]);
    });

    test("an event names visibility only for a new conversation, never for a stored one", async () => {
      const { connection } = await connect();
      const visibilityOf = async (id: string) =>
        (
          await channels.listConversations(orgId, {
            connectionId: connection.id,
            limit: 10,
          })
        ).conversations.find((c) => c.id === id)?.visibility;

      await channels.ingest(orgId, connection.id, [
        conv("born-external", { visibility: "external" }),
        conv("born-internal"),
      ]);
      expect(await visibilityOf("born-external")).toBe("external");
      expect(await visibilityOf("born-internal")).toBe("internal");

      // The source says the opposite later: nothing moves.
      await channels.ingest(orgId, connection.id, [
        conv("born-external", { visibility: "internal", title: "Renamed" }),
        conv("born-internal", { visibility: "external" }),
      ]);
      expect(await visibilityOf("born-external")).toBe("external");
      expect(await visibilityOf("born-internal")).toBe("internal");

      // A person's choice holds against the source too.
      await channels.labelConversation(orgId, {
        connectionId: connection.id,
        conversationId: "born-internal",
        add: [],
        remove: [],
        visibility: "external",
      });
      await channels.ingest(orgId, connection.id, [
        conv("born-internal", { visibility: "internal" }),
      ]);
      expect(await visibilityOf("born-internal")).toBe("external");
    });

    test("a share key reads only external conversations with one of its labels", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("shared", {
          visibility: "external",
          labels: [
            { key: "account", value: "scope-acme" },
            { key: "topic", value: "secret-topic" },
          ],
        }),
        conv("internal-about", {
          visibility: "internal",
          labels: [{ key: "account", value: "scope-acme" }],
        }),
        conv("other-client", {
          visibility: "external",
          labels: [{ key: "account", value: "scope-beta" }],
        }),
        { type: "person.upsert", person: { id: "p-s", name: "Ana Example" } },
        { type: "person.upsert", person: { id: "p-i", name: "Ivo Example" } },
        message("shared", "s1", "2026-11-01T10:00:00Z", {
          text: "fatura atrasada",
          author_id: "p-s",
        }),
        message("internal-about", "i1", "2026-11-01T10:00:00Z", {
          text: "fatura interna",
          author_id: "p-i",
        }),
        message("other-client", "o1", "2026-11-01T10:00:00Z", {
          text: "fatura beta",
        }),
      ]);
      const acme = (await channels.listLabels(orgId))
        .find((k) => k.key === "account")
        ?.values.find((v) => v.value === "scope-acme");
      if (!acme) throw new Error("label missing");
      const scope = { labelValueIds: [acme.id] };

      const page = await channels.listConversations(
        orgId,
        { connectionId: connection.id, limit: 10 },
        scope,
      );
      expect(ids(page)).toEqual(["shared"]);
      // Only the key's own labels show.
      expect(page.conversations[0]?.labels.map((l) => l.value)).toEqual([
        "scope-acme",
      ]);

      const found = await channels.searchMessages(
        orgId,
        { query: "fatura", connectionId: connection.id, limit: 10 },
        scope,
      );
      expect(found.map((m) => [m.id, m.author_name])).toEqual([
        ["s1", "Ana Example"],
      ]);
      const visible = await channels.listMessages(
        orgId,
        { connectionId: connection.id, conversationId: "shared", limit: 10 },
        scope,
      );
      expect(visible.messages.map((m) => [m.id, m.author_name])).toEqual([
        ["s1", "Ana Example"],
      ]);

      const hidden = await channels.listMessages(
        orgId,
        {
          connectionId: connection.id,
          conversationId: "internal-about",
          limit: 10,
        },
        scope,
      );
      expect(hidden.messages).toEqual([]);

      const detail = await channels.getConnection(orgId, connection.id, scope);
      expect(detail?.counts).toEqual({
        conversations: 1,
        messages: 1,
        people: 1,
      });
      expect(detail?.sync).toEqual({
        linked_at: null,
        source_cursor_at: null,
        last_error: null,
      });

      const labels = await channels.listLabels(orgId, scope);
      expect(labels.flatMap((k) => k.values.map((v) => v.value))).toEqual([
        "scope-acme",
      ]);

      // The owning org itself filters by label and sees internal too.
      const own = await channels.listConversations(orgId, {
        connectionId: connection.id,
        labelValueIds: [acme.id],
        limit: 10,
      });
      expect(ids(own)).toEqual(["internal-about", "shared"]);
    });

    test("an empty scope reads nothing, and a connection without in-scope conversations is hidden", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("x", { visibility: "external" }),
      ]);
      const none = { labelValueIds: [] };
      expect(
        (
          await channels.listConversations(
            orgId,
            { connectionId: connection.id, limit: 10 },
            none,
          )
        ).conversations,
      ).toEqual([]);
      expect(
        (await channels.listConnections(orgId, none)).some(
          (c) => c.id === connection.id,
        ),
      ).toBe(false);
      expect(
        await channels.getConnection(orgId, connection.id, none),
      ).toBeNull();
    });

    test("a person labels a conversation; ingestion never drops that label", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [conv("p")]);
      const { value } = await channels.createLabel(orgId, {
        key: "topic",
        value: "billing",
      });
      if (!value) throw new Error("no value");
      const labelled = await channels.labelConversation(orgId, {
        connectionId: connection.id,
        conversationId: "p",
        add: [value.id],
        remove: [],
        visibility: "external",
      });
      expect(labelled?.visibility).toBe("external");
      expect(labelled?.labels.map((l) => l.value)).toEqual(["billing"]);

      await channels.ingest(orgId, connection.id, [conv("p", { labels: [] })]);
      const [c] = (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 10,
        })
      ).conversations;
      expect(c?.labels.map((l) => l.value)).toEqual(["billing"]);

      // Another org's value can't be attached, nor a missing conversation.
      const foreign = await channels.createLabel(otherOrg, {
        key: "topic",
        value: "theirs",
      });
      expect(
        await channels.labelConversation(orgId, {
          connectionId: connection.id,
          conversationId: "p",
          add: [foreign.value?.id ?? ""],
          remove: [],
        }),
      ).toBeNull();
      expect(
        await channels.labelConversation(orgId, {
          connectionId: connection.id,
          conversationId: "missing",
          add: [],
          remove: [],
        }),
      ).toBeNull();
    });

    test("deleting a label value removes it from conversations", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("d", { labels: [{ key: "account", value: "to-delete" }] }),
      ]);
      const value = (await channels.listLabels(orgId))
        .find((k) => k.key === "account")
        ?.values.find((v) => v.value === "to-delete");
      if (!value) throw new Error("no value");
      expect(await channels.deleteLabel(otherOrg, { valueId: value.id })).toBe(
        false,
      );
      expect(await channels.deleteLabel(orgId, { valueId: value.id })).toBe(
        true,
      );
      const [c] = (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 10,
        })
      ).conversations;
      expect(c?.labels).toEqual([]);
    });

    test("a share key doesn't read messages of a deleted conversation", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("gone", {
          visibility: "external",
          labels: [{ key: "account", value: "deleted-scope" }],
          deleted_at: new Date("2026-11-02T00:00:00Z"),
        }),
        message("gone", "g1", "2026-11-01T10:00:00Z", { text: "apagada" }),
      ]);
      const value = (await channels.listLabels(orgId))
        .find((k) => k.key === "account")
        ?.values.find((v) => v.value === "deleted-scope");
      if (!value) throw new Error("no value");
      const scope = { labelValueIds: [value.id] };
      expect(
        await channels.searchMessages(
          orgId,
          { query: "apagada", connectionId: connection.id, limit: 10 },
          scope,
        ),
      ).toEqual([]);
      expect(
        (
          await channels.listMessages(
            orgId,
            { connectionId: connection.id, conversationId: "gone", limit: 10 },
            scope,
          )
        ).messages,
      ).toEqual([]);
    });

    test("a label the source also sends doesn't churn when a person set it first", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [conv("both")]);
      const { value } = await channels.createLabel(orgId, {
        key: "account",
        value: "pinned",
      });
      if (!value) throw new Error("no value");
      await channels.labelConversation(orgId, {
        connectionId: connection.id,
        conversationId: "both",
        add: [value.id],
        remove: [],
      });
      const rule = {
        id: "both",
        labels: [{ key: "account", value: "pinned" }],
      };
      expect(
        await channels.applyConversationRules(orgId, connection.id, [rule]),
      ).toBe(0);
    });

    test("a person adding a label the source keeps leaves it the source's", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("src", { labels: [{ key: "account", value: "from-source" }] }),
      ]);
      const value = (await channels.listLabels(orgId))
        .find((k) => k.key === "account")
        ?.values.find((v) => v.value === "from-source");
      if (!value) throw new Error("no value");
      await channels.labelConversation(orgId, {
        connectionId: connection.id,
        conversationId: "src",
        add: [value.id],
        remove: [],
      });
      // The source drops it: it goes, since it stayed the source's.
      await channels.ingest(orgId, connection.id, [
        conv("src", { labels: [] }),
      ]);
      const [c] = (
        await channels.listConversations(orgId, {
          connectionId: connection.id,
          limit: 10,
        })
      ).conversations;
      expect(c?.labels).toEqual([]);
    });

    test("rules apply only where they differ, and only to stored conversations", async () => {
      const { connection } = await connect();
      await channels.ingest(orgId, connection.id, [
        conv("same", {
          visibility: "external",
          labels: [{ key: "account", value: "r1" }],
        }),
        conv("changes"),
      ]);
      const changed = await channels.applyConversationRules(
        orgId,
        connection.id,
        [
          { id: "same", labels: [{ key: "account", value: "r1" }] },
          { id: "changes", labels: [{ key: "account", value: "r2" }] },
          { id: "not-stored", labels: [] },
        ],
      );
      expect(changed).toBe(1);
      expect(await count("conversations", connection.id)).toBe(2);
      // Relabeling leaves each one's visibility as it was.
      const page = await channels.listConversations(orgId, {
        connectionId: connection.id,
        limit: 10,
      });
      expect(
        Object.fromEntries(page.conversations.map((c) => [c.id, c.visibility])),
      ).toEqual({ same: "external", changes: "internal" });
    });
  });

  describe("a connection's policy", () => {
    const entries = (connectionId: string) =>
      database.db
        .selectFrom("channels.connection_policy_entries")
        .select(["list", "kind", "value"])
        .where("connection_id", "=", connectionId)
        .orderBy("id")
        .execute();

    test("none until set; set with no rules reads as an empty policy", async () => {
      const { connection } = await connect();
      expect((await channels.connectionPolicy(connection.id))?.policy).toBe(
        null,
      );
      expect(await channels.setConnectionPolicy(orgId, connection.id, {})).toBe(
        true,
      );
      expect((await channels.connectionPolicy(connection.id))?.policy).toEqual(
        {},
      );
      expect(await channels.connectionPolicy("chan_missing")).toBeNull();
    });

    test("stores one normalized row per entry and reads the policy back", async () => {
      const { connection } = await connect();
      const policy = {
        allow: {
          email_domains: ["example.com"],
          phones: ["15550000001"],
          scope: "author" as const,
        },
        addressed_only: true,
        block: {
          emails: ["someone@example.org"],
          email_domains: ["example.net"],
          phones: ["15550000002"],
        },
        welcome_message: "Hi!",
      };
      await channels.setConnectionPolicy(orgId, connection.id, policy);
      expect(await channels.connectionPolicy(connection.id)).toEqual({
        organizationId: orgId,
        source: "whatsapp",
        externalId: expect.any(String),
        name: "Support line",
        virtual: false,
        policy,
      });
      expect(await entries(connection.id)).toEqual([
        { list: "allow", kind: "email_domain", value: "example.com" },
        { list: "allow", kind: "phone", value: "15550000001" },
        { list: "block", kind: "email", value: "someone@example.org" },
        { list: "block", kind: "email_domain", value: "example.net" },
        { list: "block", kind: "phone", value: "15550000002" },
      ]);
    });

    test("a set replaces the row and every entry", async () => {
      const { connection } = await connect();
      await channels.setConnectionPolicy(orgId, connection.id, {
        allow: { phones: ["15550000001", "15550000002"], scope: "author" },
        addressed_only: true,
        welcome_message: "Hi!",
      });
      await channels.setConnectionPolicy(orgId, connection.id, {
        block: { phones: ["15550000001"] },
      });
      expect((await channels.connectionPolicy(connection.id))?.policy).toEqual({
        block: { phones: ["15550000001"] },
      });
      expect(await entries(connection.id)).toEqual([
        { list: "block", kind: "phone", value: "15550000001" },
      ]);
    });

    test("another org's connection is not set, and nothing is written", async () => {
      const { connection } = await connect(otherOrg);
      expect(
        await channels.setConnectionPolicy(orgId, connection.id, {
          allow: { phones: ["15550000001"] },
        }),
      ).toBe(false);
      expect((await channels.connectionPolicy(connection.id))?.policy).toBe(
        null,
      );
      expect(await entries(connection.id)).toEqual([]);
    });

    test("the schema refuses an email on the allowlist and an unknown scope", async () => {
      const { connection } = await connect();
      await channels.setConnectionPolicy(orgId, connection.id, {});
      await expect(
        sql`INSERT INTO channels.connection_policy_entries (connection_id, list, kind, value)
          VALUES (${connection.id}, 'allow', 'email', 'someone@example.org')`.execute(
          database.db,
        ),
      ).rejects.toThrow();
      await expect(
        sql`UPDATE channels.connection_policies SET allow_scope = 'anyone'
          WHERE connection_id = ${connection.id}`.execute(database.db),
      ).rejects.toThrow();
    });

    test("goes with its connection", async () => {
      const { connection } = await connect();
      await channels.setConnectionPolicy(orgId, connection.id, {
        allow: { phones: ["15550000001"] },
      });
      await channels.deleteConnection(orgId, connection.id);
      expect(await count("connection_policies", connection.id)).toBe(0);
      expect(await count("connection_policy_entries", connection.id)).toBe(0);
    });
  });
});
