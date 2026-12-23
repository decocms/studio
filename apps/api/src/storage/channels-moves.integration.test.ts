import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { type ChannelEvent, ChannelsStorage } from "./channels";

/**
 * One conversation, one connection: what ingestion does when a conversation
 * a connection holds starts arriving under another one of the organization.
 */
describe("ChannelsStorage: a conversation that changes connection", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  const orgId = "org_channels_moves_a";
  const otherOrg = "org_channels_moves_b";
  let n = 0;

  const connect = async (org = orgId, source = "whatsapp") => {
    const created = await channels.createConnection({
      organizationId: org,
      source,
      externalId: `+5500000200${++n}`,
    });
    if (!created) throw new Error("connection not created");
    return created.connection.id;
  };

  /** A conversation id no other test uses. */
  const group = () => `group-${++n}@g.us`;

  const conversation = (
    id: string,
    extra: Record<string, unknown> = {},
  ): ChannelEvent =>
    ({
      type: "conversation.upsert",
      conversation: { id, kind: "group", ...extra },
    }) as ChannelEvent;

  const message = (
    conversationId: string,
    id: string,
    extra: Record<string, unknown> = {},
  ): ChannelEvent =>
    ({
      type: "message.upsert",
      message: {
        id,
        conversation_id: conversationId,
        ts: new Date(`2026-01-01T10:0${id.at(-1)}:00.000Z`),
        text: `text of ${id}`,
        ...extra,
      },
    }) as ChannelEvent;

  /** Every copy of a conversation id the organization holds. */
  const copiesOf = async (id: string, org = orgId) =>
    (await channels.listConversations(org, { limit: 100 })).conversations
      .filter((c) => c.id === id)
      .map((c) => ({
        connection_id: c.connection_id,
        visibility: c.visibility,
        labels: c.labels.map((l) => `${l.key}=${l.value} (${l.source})`),
      }));

  const messagesOf = async (connectionId: string, id: string) =>
    (
      await channels.listMessages(orgId, {
        connectionId,
        conversationId: id,
        limit: 100,
      })
    ).messages;

  const count = async (table: string, connectionId: string, id: string) => {
    const column =
      table === "conversations" ? "external_id" : "conversation_id";
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.table(`channels.${table}`)}
      WHERE connection_id = ${connectionId} AND ${sql.ref(column)} = ${id}
    `.execute(database.db);
    return rows[0]?.n ?? 0;
  };

  const label = async (key: string, value: string) => {
    const created = await channels.createLabel(orgId, { key, value });
    if (!created.value) throw new Error("no label value");
    return created.value.id;
  };

  /** As if the conversation last moved that long ago. */
  const movedAgo = (id: string, hours: number) =>
    sql`
      UPDATE channels.conversations
      SET moved_at = now() - make_interval(hours => ${hours})
      WHERE organization_id = ${orgId} AND external_id = ${id}
    `.execute(database.db);

  /** As if the dispatcher had handed that message of the copy to an agent. */
  const dispatchedThrough = (
    connectionId: string,
    id: string,
    ts: string,
    messageId: string,
  ) =>
    database.db
      .updateTable("channels.conversations")
      .set({ dispatched_through_ts: ts, dispatched_through_id: messageId })
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", id)
      .execute();

  const dispatcherOf = (id: string) =>
    database.db
      .selectFrom("channels.conversations")
      .select([
        "connection_id",
        "dispatcher_enabled",
        "dispatched_through_ts",
        "dispatched_through_id",
      ])
      .where("organization_id", "=", orgId)
      .where("external_id", "=", id)
      .execute();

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

  test("it moves with its messages, labels, visibility and authors", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    await channels.ingest(orgId, a, [
      conversation(id, {
        title: "Customer group",
        visibility: "external",
        labels: [{ key: "account", value: "acme" }],
      }),
      { type: "person.upsert", person: { id: "p-1", name: "Person One" } },
      message(id, "m-1", { author_id: "p-1" }),
      message(id, "m-2", { author_id: "p-1" }),
    ]);
    await channels.recordAvatarPaths(
      a,
      new Map([["p-1", "channels/avatars/whatsapp/p-1"]]),
      new Date(),
    );
    const billing = await label("topic", "billing");
    await channels.labelConversation(orgId, {
      connectionId: a,
      conversationId: id,
      add: [billing],
      remove: [],
    });

    await channels.ingest(orgId, b, [
      conversation(id),
      message(id, "m-3", { author_id: "p-1" }),
    ]);

    expect(await copiesOf(id)).toEqual([
      {
        connection_id: b,
        visibility: "external",
        labels: ["account=acme (ingest)", "topic=billing (manual)"],
      },
    ]);
    const messages = await messagesOf(b, id);
    expect(messages.map((m) => m.id)).toEqual(["m-3", "m-2", "m-1"]);
    // The author was only ever sent under the first connection.
    expect(messages.map((m) => m.author_name)).toEqual([
      "Person One",
      "Person One",
      "Person One",
    ]);
    expect(messages[0]?.author_avatar_path).toBe(
      "channels/avatars/whatsapp/p-1",
    );
    expect(await count("conversations", a, id)).toBe(0);
    expect(await count("messages", a, id)).toBe(0);
    expect(await count("conversation_labels", a, id)).toBe(0);
    expect(await messagesOf(a, id)).toEqual([]);

    const row = await database.db
      .selectFrom("channels.conversations")
      .select(["title", "moved_from", "moved_at"])
      .where("connection_id", "=", b)
      .where("external_id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.title).toBe("Customer group");
    expect(row.moved_from).toBe(a);
    expect(row.moved_at).not.toBeNull();

    // Its old address is gone for whoever still names it.
    expect(
      await channels.labelConversation(orgId, {
        connectionId: a,
        conversationId: id,
        add: [billing],
        remove: [],
      }),
    ).toBeNull();
  });

  test("a message alone moves a conversation known to be a group", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    await channels.ingest(orgId, a, [conversation(id), message(id, "m-1")]);
    await channels.ingest(orgId, b, [message(id, "m-2")]);
    expect((await copiesOf(id)).map((c) => c.connection_id)).toEqual([b]);
    expect((await messagesOf(b, id)).map((m) => m.id)).toEqual(["m-2", "m-1"]);
  });

  test("copies under both connections merge into the sender's", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    // Neither says what the conversation is, so each keeps its own copy:
    // the state duplicates were left in before conversations moved.
    await channels.ingest(orgId, a, [
      {
        type: "conversation.upsert",
        conversation: {
          id,
          visibility: "external",
          labels: [{ key: "account", value: "stale" }],
        },
      } as ChannelEvent,
      message(id, "m-1"),
      message(id, "m-2"),
      message(id, "m-4", { raw: { withheld: true } }),
    ]);
    await channels.ingest(orgId, a, [
      { type: "message.delete", message: { id: "m-1", conversation_id: id } },
    ]);
    await channels.ingest(orgId, b, [
      message(id, "m-1"),
      message(id, "m-3"),
      message(id, "m-4"),
    ]);
    const [fromA, fromB, shared] = [
      await label("topic", "from-a"),
      await label("topic", "from-b"),
      await label("topic", "shared"),
    ];
    await channels.labelConversation(orgId, {
      connectionId: a,
      conversationId: id,
      add: [fromA, shared],
      remove: [],
    });
    await channels.labelConversation(orgId, {
      connectionId: b,
      conversationId: id,
      add: [fromB, shared],
      remove: [],
    });
    expect(await copiesOf(id)).toHaveLength(2);

    await channels.ingest(orgId, b, [conversation(id)]);

    expect(await copiesOf(id)).toEqual([
      {
        connection_id: b,
        // One copy was internal: merging never makes more readable.
        visibility: "internal",
        // People's labels from both; the removed copy's ingestion label goes.
        labels: [
          "topic=from-a (manual)",
          "topic=from-b (manual)",
          "topic=shared (manual)",
        ],
      },
    ]);
    const messages = await messagesOf(b, id);
    expect(messages.map((m) => m.id)).toEqual(["m-4", "m-3", "m-2", "m-1"]);
    const byId = new Map(messages.map((m) => [m.id, m]));
    // Deleted or withheld under either copy stays so.
    expect(byId.get("m-1")?.deleted_at).not.toBeNull();
    expect(byId.get("m-4")?.withheld).toBe(true);
    expect(byId.get("m-4")?.text).toBeNull();
    expect(byId.get("m-2")?.text).toBe("text of m-2");
    expect(await count("messages", a, id)).toBe(0);
    expect(await count("conversations", a, id)).toBe(0);
  });

  test("the dispatcher's switch and position follow a move", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    await channels.ingest(orgId, a, [conversation(id), message(id, "m-1")]);
    expect(
      await channels.setConversationDispatcher(orgId, {
        connectionId: a,
        conversationId: id,
        enabled: true,
      }),
    ).toBe(true);
    await dispatchedThrough(a, id, "2026-01-01T10:01:00.000Z", "m-1");

    await channels.ingest(orgId, b, [conversation(id), message(id, "m-2")]);

    expect(await dispatcherOf(id)).toEqual([
      {
        connection_id: b,
        dispatcher_enabled: true,
        dispatched_through_ts: new Date("2026-01-01T10:01:00.000Z"),
        dispatched_through_id: "m-1",
      },
    ]);
    // Where it lived, it is gone: the switch names it there no more.
    expect(
      await channels.setConversationDispatcher(orgId, {
        connectionId: a,
        conversationId: id,
        enabled: false,
      }),
    ).toBe(false);
  });

  test("merged copies keep the dispatcher on if either had it, at the later position", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    // Neither says what it is: each keeps its own copy, as in the merge above.
    for (const connection of [a, b]) {
      await channels.ingest(orgId, connection, [message(id, "m-1")]);
    }
    await channels.setConversationDispatcher(orgId, {
      connectionId: a,
      conversationId: id,
      enabled: true,
    });
    await dispatchedThrough(a, id, "2026-01-01T10:05:00.000Z", "m-5");
    await dispatchedThrough(b, id, "2026-01-01T10:02:00.000Z", "m-2");

    await channels.ingest(orgId, b, [conversation(id)]);

    expect(await dispatcherOf(id)).toEqual([
      {
        connection_id: b,
        dispatcher_enabled: true,
        dispatched_through_ts: new Date("2026-01-01T10:05:00.000Z"),
        dispatched_through_id: "m-5",
      },
    ]);
  });

  test("an addressed message comes back under the connection holding its conversation", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    await channels.ingest(orgId, a, [conversation(id), message(id, "m-1")]);
    const addressed = (
      connectionId: string,
      sender: string,
      externalId: string,
    ) => ({
      connectionId,
      addressedConnectionId: sender,
      conversationId: id,
      externalId,
      ts: new Date(`2026-01-01T10:0${externalId.at(-1)}:00.000Z`),
      inserted: true,
    });

    // It moves to the second connection with the message.
    expect(
      await channels.ingest(orgId, b, [
        conversation(id),
        message(id, "m-2", { addressed: true }),
      ]),
    ).toMatchObject({ addressed: [addressed(b, b, "m-2")] });

    // The first right after: applied where it lives, so under the second.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await channels.ingest(orgId, a, [
          message(id, "m-3", { addressed: true }),
          message(id, "m-4", { addressed: false }),
        ]),
      ).toMatchObject({ addressed: [addressed(b, a, "m-3")] });
    } finally {
      warn.mockRestore();
    }
  });

  describe("two connections in one conversation (a personal number and the bot)", () => {
    /** The conversation under `bot`, with `personal` sending it in place. */
    const shared = async () => {
      const personal = await connect();
      const bot = await connect();
      const id = group();
      await channels.ingest(orgId, personal, [
        conversation(id),
        message(id, "m-0"),
      ]);
      await channels.ingest(orgId, bot, [conversation(id)]);
      return { personal, bot, id };
    };
    /** As if a batch were put off: the cooldown's warning, kept quiet. */
    const quietly = async <T>(run: () => Promise<T>) => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        return await run();
      } finally {
        warn.mockRestore();
      }
    };
    const claim = async (id: string, messageId: string) =>
      database.db
        .selectFrom("channels.messages")
        .select(["addressed", "addressed_connection_id", "mentions"])
        .where("organization_id", "=", orgId)
        .where("conversation_id", "=", id)
        .where("external_id", "=", messageId)
        .executeTakeFirstOrThrow();

    test("a mention of the personal number is reported as the personal number's, not the bot's", async () => {
      const { personal, bot, id } = await shared();
      const mention = message(id, "m-1", {
        addressed: true,
        mentions: ["personal"],
      });

      const result = await quietly(() =>
        channels.ingest(orgId, personal, [mention]),
      );

      expect(result.addressed).toEqual([
        {
          connectionId: bot,
          addressedConnectionId: personal,
          conversationId: id,
          externalId: "m-1",
          ts: new Date("2026-01-01T10:01:00.000Z"),
          inserted: true,
        },
      ]);
      // The bot's own copy of the same message, which isn't for it.
      const fromBot = await channels.ingest(orgId, bot, [
        message(id, "m-1", { addressed: false, mentions: ["someone-else"] }),
      ]);
      expect(fromBot.addressed).toMatchObject([
        { addressedConnectionId: personal, inserted: false },
      ]);
      expect(await claim(id, "m-1")).toEqual({
        addressed: true,
        addressed_connection_id: personal,
        mentions: ["personal"],
      });
    });

    test("another connection's false never clears a true, in either order; the claimer's own does", async () => {
      const { personal, bot, id } = await shared();
      // The bot's false first, then the personal number's true.
      await channels.ingest(orgId, bot, [
        message(id, "m-1", { addressed: false }),
      ]);
      await quietly(() =>
        channels.ingest(orgId, personal, [
          message(id, "m-1", { addressed: true }),
        ]),
      );
      expect(await claim(id, "m-1")).toMatchObject({
        addressed: true,
        addressed_connection_id: personal,
      });
      // The bot's false again, after: still the personal number's.
      await channels.ingest(orgId, bot, [
        message(id, "m-1", { addressed: false }),
      ]);
      expect(await claim(id, "m-1")).toMatchObject({
        addressed: true,
        addressed_connection_id: personal,
      });
      // The bot's true doesn't take over another connection's claim.
      await channels.ingest(orgId, bot, [
        message(id, "m-1", { addressed: true }),
      ]);
      expect(await claim(id, "m-1")).toMatchObject({
        addressed_connection_id: personal,
      });
      // The personal number takes its own claim back; now the bot can claim.
      await quietly(() =>
        channels.ingest(orgId, personal, [
          message(id, "m-1", { addressed: false }),
        ]),
      );
      expect(await claim(id, "m-1")).toEqual({
        addressed: false,
        addressed_connection_id: null,
        mentions: null,
      });
      await channels.ingest(orgId, bot, [
        message(id, "m-1", { addressed: true }),
      ]);
      expect(await claim(id, "m-1")).toMatchObject({
        addressed: true,
        addressed_connection_id: bot,
      });
    });
  });

  test("an account that stopped receiving it neither takes nor marks another's; a move leaves the mark behind", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    const held = async () =>
      (await channels.listConversations(orgId, { limit: 100 })).conversations
        .filter((c) => c.id === id)
        .map((c) => [c.connection_id, c.not_receiving_since]);
    await channels.ingest(orgId, a, [conversation(id), message(id, "m-1")]);

    await channels.ingest(orgId, b, [
      conversation(id, { receiving: false }),
      message(id, "m-2"),
    ]);
    expect(await held()).toEqual([[a, null]]);
    expect((await messagesOf(a, id)).map((m) => m.id)).toEqual(["m-2", "m-1"]);

    await channels.ingest(orgId, a, [conversation(id, { receiving: false })]);
    expect(await held()).toEqual([[a, expect.any(String)]]);
    await channels.ingest(orgId, b, [message(id, "m-3")]);
    expect(await held()).toEqual([[b, null]]);
  });

  test("merged copies keep the claim, the claimer's mentions, and no mentions once withheld", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    // Neither says what it is: each keeps its own copy.
    await channels.ingest(orgId, a, [
      message(id, "m-1", { addressed: true, mentions: ["a-bot"] }),
      message(id, "m-2", { addressed: true, mentions: ["a-bot"] }),
      message(id, "m-3", { addressed: true }),
      message(id, "m-4", { mentions: ["a-bot"] }),
    ]);
    await channels.ingest(orgId, b, [
      message(id, "m-1"),
      message(id, "m-2", { addressed: false, mentions: ["x"] }),
      message(id, "m-3", { addressed: false, mentions: ["y"] }),
      // Withheld under the copy that stays.
      message(id, "m-4", { raw: { withheld: true } }),
    ]);

    await channels.ingest(orgId, b, [conversation(id)]);

    const rows = await database.db
      .selectFrom("channels.messages")
      .select([
        "connection_id",
        "external_id",
        "addressed",
        "addressed_connection_id",
        "mentions",
        "raw",
      ])
      .where("organization_id", "=", orgId)
      .where("conversation_id", "=", id)
      .orderBy("external_id")
      .execute();
    const claim = (addressed: boolean | null, by: string | null) => ({
      connection_id: b,
      addressed,
      addressed_connection_id: by,
    });
    expect(rows).toEqual([
      // The other copy's claim and mentions, where the staying one had none.
      { ...claim(true, a), external_id: "m-1", mentions: ["a-bot"], raw: null },
      // The claim moves to the other copy, and its mentions with it.
      { ...claim(true, a), external_id: "m-2", mentions: ["a-bot"], raw: null },
      // The claimer had no mentions: the staying copy's fill in.
      { ...claim(true, a), external_id: "m-3", mentions: ["y"], raw: null },
      // Withheld stays withheld, with no mentions from the other copy.
      {
        ...claim(null, null),
        external_id: "m-4",
        mentions: null,
        raw: { withheld: true },
      },
    ]);
  });

  test("merged copies stay external only when both were", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    for (const connection of [a, b]) {
      await channels.ingest(orgId, connection, [
        {
          type: "conversation.upsert",
          conversation: { id, visibility: "external" },
        } as ChannelEvent,
      ]);
    }
    await channels.ingest(orgId, b, [conversation(id)]);
    expect(await copiesOf(id)).toEqual([
      { connection_id: b, visibility: "external", labels: [] },
    ]);
  });

  test("another organization's conversation with the same id is untouched", async () => {
    const theirs = await connect(otherOrg);
    const mine = await connect();
    const id = group();
    await channels.ingest(otherOrg, theirs, [
      conversation(id),
      message(id, "m-1"),
    ]);
    await channels.ingest(orgId, mine, [conversation(id), message(id, "m-2")]);
    expect(await copiesOf(id, otherOrg)).toEqual([
      { connection_id: theirs, visibility: "internal", labels: [] },
    ]);
    expect(await count("messages", theirs, id)).toBe(1);
    expect((await messagesOf(mine, id)).map((m) => m.id)).toEqual(["m-2"]);
  });

  test("another source's conversation with the same id is untouched", async () => {
    const discord = await connect(orgId, "discord");
    const whatsapp = await connect();
    const id = group();
    await channels.ingest(orgId, discord, [
      conversation(id, { kind: "channel" }),
      message(id, "m-1"),
    ]);
    await channels.ingest(orgId, whatsapp, [
      conversation(id),
      message(id, "m-2"),
    ]);
    expect((await copiesOf(id)).map((c) => c.connection_id).sort()).toEqual(
      [discord, whatsapp].sort(),
    );
    expect((await messagesOf(discord, id)).map((m) => m.id)).toEqual(["m-1"]);
    expect((await messagesOf(whatsapp, id)).map((m) => m.id)).toEqual(["m-2"]);
  });

  test("a one-to-one chat stays with each connection", async () => {
    const a = await connect();
    const b = await connect();
    const id = `contact-${++n}`;
    for (const [connection, m] of [
      [a, "m-1"],
      [b, "m-2"],
    ] as const) {
      await channels.ingest(orgId, connection, [
        conversation(id, { kind: "direct" }),
        message(id, m),
      ]);
    }
    expect((await copiesOf(id)).map((c) => c.connection_id).sort()).toEqual(
      [a, b].sort(),
    );
    expect((await messagesOf(a, id)).map((m) => m.id)).toEqual(["m-1"]);
    expect((await messagesOf(b, id)).map((m) => m.id)).toEqual(["m-2"]);
  });

  test("two connections that keep sending it don't pull it back and forth, and no event is lost", async () => {
    const a = await connect();
    const b = await connect();
    const id = group();
    await channels.ingest(orgId, a, [conversation(id), message(id, "m-1")]);
    await channels.ingest(orgId, b, [conversation(id), message(id, "m-2")]);
    expect((await copiesOf(id)).map((c) => c.connection_id)).toEqual([b]);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The first connection again, right after: applied where it lives.
      await channels.ingest(orgId, a, [
        conversation(id, { title: "Renamed" }),
        { type: "person.upsert", person: { id: "p-9", name: "Person Nine" } },
        message(id, "m-3", { author_id: "p-9" }),
        { type: "message.delete", message: { id: "m-2", conversation_id: id } },
      ]);
      expect(warn).toHaveBeenCalledWith(
        "[channels] conversation move put off",
        {
          organization_id: orgId,
          connection_id: a,
          reason: "cooldown",
          count: 1,
          conversations: [{ id, held_by_connection_id: b }],
        },
      );
    } finally {
      warn.mockRestore();
    }
    expect((await copiesOf(id)).map((c) => c.connection_id)).toEqual([b]);
    expect(await count("conversations", a, id)).toBe(0);
    expect(await count("messages", a, id)).toBe(0);
    const held = await messagesOf(b, id);
    expect(held.map((m) => m.id)).toEqual(["m-3", "m-2", "m-1"]);
    expect(held[0]?.author_name).toBe("Person Nine");
    expect(held[1]?.deleted_at).not.toBeNull();
    const { conversations } = await channels.listConversations(orgId, {
      connectionId: b,
      conversationId: id,
      limit: 1,
    });
    expect(conversations[0]?.title).toBe("Renamed");

    // The source's labels reach it where it lives, too; its visibility
    // stays Studio's.
    expect(
      await channels.applyConversationRules(orgId, a, [
        { id, labels: [{ key: "account", value: "acme" }] },
      ]),
    ).toBe(1);
    expect(await copiesOf(id)).toEqual([
      {
        connection_id: b,
        visibility: "internal",
        labels: ["account=acme (ingest)"],
      },
    ]);

    // A day later the first connection is the one sending: it moves back.
    await movedAgo(id, 25);
    await channels.ingest(orgId, a, [message(id, "m-4")]);
    expect(await copiesOf(id)).toEqual([
      {
        connection_id: a,
        visibility: "internal",
        labels: ["account=acme (ingest)"],
      },
    ]);
    expect((await messagesOf(a, id)).map((m) => m.id)).toEqual([
      "m-4",
      "m-3",
      "m-2",
      "m-1",
    ]);
    expect(await count("messages", b, id)).toBe(0);
  });

  test("a move takes the same statements whatever the conversation's size", async () => {
    /** Statements a batch from a second connection runs to take over. */
    const statementsToMove = async (conversations: number, each: number) => {
      const a = await connect();
      const b = await connect();
      const ids = Array.from({ length: conversations }, group);
      await channels.ingest(orgId, a, [
        ...ids.map((id) => conversation(id)),
        ...ids.flatMap((id) =>
          Array.from({ length: each }, (_, i) =>
            message(id, `m-${i}`, {
              author_id: `p-${i % 7}`,
              ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
            }),
          ),
        ),
      ]);
      let statements = 0;
      const counting = new ChannelsStorage(
        database.db.withPlugin({
          transformQuery: ({ node }) => {
            statements++;
            return node;
          },
          transformResult: async ({ result }) => result,
        }),
      );
      await counting.ingest(
        orgId,
        b,
        ids.map((id) => conversation(id)),
      );
      for (const id of ids) {
        expect(await count("messages", b, id)).toBe(each);
        expect(await count("messages", a, id)).toBe(0);
      }
      return statements;
    };
    const small = await statementsToMove(1, 3);
    expect(await statementsToMove(1, 2000)).toBe(small);
    expect(await statementsToMove(40, 50)).toBe(small);
  });
});
