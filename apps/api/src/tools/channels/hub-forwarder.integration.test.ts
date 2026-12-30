import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { Pool } from "pg";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "@/database/test-db-pg";
import { OrgFs } from "@/file-storage/org-fs";
import { DevObjectStorage } from "@/object-storage/dev-object-storage";
import {
  type ChannelMessageDeps,
  setChannelMessageDispatcher,
} from "@/automations/channel-message";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { type ChannelSourceSync, ChannelsStorage } from "@/storage/channels";
import { OrgFsEntryStorage } from "@/storage/org-fs";
import { type ForwarderFiles, forwardConnection } from "./hub-forwarder";
import { allowedMessages } from "./policy-gate";

/**
 * The forwarder against a fake channels hub: a second database on the same
 * server with the hub's `channels` tables (only the columns it reads), read
 * through a role that, like the hub's, can't see `messages.content_enc`.
 */

const SOURCE_DB = "channels_source_test";
const READER = "channels_reader_test";

describe("hub forwarder", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let admin: Pool;
  let source: Pool;
  const orgId = "org_channels_forwarder";
  let n = 0;

  /** A Studio connection and its hub id, fresh per test. */
  const connect = async () => {
    const externalId = `+5500000100${++n}`;
    const created = await channels.createConnection({
      organizationId: orgId,
      source: "whatsapp",
      externalId,
    });
    if (!created) throw new Error("connection not created");
    const hubId = `whatsapp:${externalId}`;
    await admin.query(
      `INSERT INTO channels.connections (id, source, external_id) VALUES ($1, 'whatsapp', $2)`,
      [hubId, externalId],
    );
    await channels.setSourceLink(orgId, created.connection.id, "admin-1");
    return { id: created.connection.id, hubId };
  };

  const syncOf = async (id: string): Promise<ChannelSourceSync> => {
    const found = (await channels.listSourceSyncs()).find((c) => c.id === id);
    if (!found) throw new Error("no sync row");
    return found;
  };

  const forward = async (
    id: string,
    opts: {
      limit?: number;
      files?: ForwarderFiles;
      removeCopies?: (dirs: string[]) => Promise<void>;
      maxRemovals?: number;
    } = {},
  ) => forwardConnection(channels, source, await syncOf(id), opts);

  /** `minutesAgo` stamps mirrored_at past the forwarder's settle window. */
  const conversation = (
    hubId: string,
    ext: string,
    minutesAgo: number,
    extra: {
      personal_owner?: string;
      title?: string;
      visibility?: "internal" | "external";
      kind?: "group" | "direct";
      last_message_at?: string;
    } = {},
  ) =>
    admin.query(
      `INSERT INTO channels.conversations
        (id, source, external_id, kind, title, primary_connection, personal_owner, visibility, mirrored_at,
         last_message_at)
        VALUES ($1, 'whatsapp', $2, $8, $3, $4, $5, $6, now() - make_interval(mins => $7), $9)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, visibility = excluded.visibility,
          mirrored_at = excluded.mirrored_at, last_message_at = excluded.last_message_at`,
      [
        `whatsapp:${ext}`,
        ext,
        extra.title ?? null,
        hubId,
        extra.personal_owner ?? null,
        extra.visibility ?? null,
        minutesAgo,
        extra.kind ?? "group",
        extra.last_message_at ?? null,
      ],
    );

  /** The hub ties a conversation to an account (Atlas's `org_access`). */
  const grant = (ext: string, account: string) =>
    admin.query(
      `INSERT INTO channels.org_access (conversation_id, org_id, account_slug)
        VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [`whatsapp:${ext}`, `org-of-${account}`, account],
    );

  const message = (
    conv: string,
    ext: string,
    minutesAgo: number,
    extra: {
      text?: string | null;
      withheld?: boolean;
      personal?: boolean;
      attachments?: unknown[];
      deleted?: boolean;
      /** The hub connection the message went through. */
      connection?: string;
      ts?: string;
    } = {},
  ) =>
    admin.query(
      `INSERT INTO channels.messages
        (id, source, conversation_id, external_id, author_id, author_name, ts, text,
         content_enc, withheld, personal_owner, mirrored_at, attachments, deleted_at, connection)
        VALUES ($1, 'whatsapp', $2, $3, 'whatsapp:person-1', 'Member One',
          $11, $4, 'sealed', $5, $6, now() - make_interval(mins => $7),
          $8::jsonb, CASE WHEN $9 THEN now() END, $10)
        ON CONFLICT (id) DO UPDATE SET text = excluded.text, withheld = excluded.withheld,
          mirrored_at = excluded.mirrored_at, attachments = excluded.attachments,
          deleted_at = excluded.deleted_at`,
      [
        `whatsapp:${conv}/${ext}`,
        `whatsapp:${conv}`,
        ext,
        extra.text === undefined ? `text of ${ext}` : extra.text,
        extra.withheld ?? false,
        extra.personal ? "user-1" : null,
        minutesAgo,
        extra.attachments ? JSON.stringify(extra.attachments) : null,
        extra.deleted ?? false,
        extra.connection ?? null,
        extra.ts ?? "2026-11-01T10:00:00Z",
      ],
    );

  const studioMessages = (connectionId: string) =>
    database.db
      .selectFrom("channels.messages")
      .select(["conversation_id", "external_id", "text", "author_id", "raw"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    channels = new ChannelsStorage(database.db);
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${orgId}, ${orgId}, ${orgId}, ${new Date().toISOString()})
    `.execute(database.db);

    const sourceUrl = new URL(
      process.env.DATABASE_URL ??
        "postgresql://postgres:postgres@localhost:5432/postgres",
    );
    sourceUrl.pathname = `/${SOURCE_DB}`;
    const server = await database.pool.connect();
    try {
      await server.query(`DROP DATABASE IF EXISTS ${SOURCE_DB} WITH (FORCE)`);
      await server.query(`CREATE DATABASE ${SOURCE_DB}`);
    } finally {
      server.release();
    }

    admin = new Pool({ connectionString: sourceUrl.toString() });
    await admin.query(`
      CREATE SCHEMA channels;
      CREATE TABLE channels.connections (
        id text PRIMARY KEY, source text NOT NULL, external_id text NOT NULL,
        kind text, owner_email text);
      CREATE TABLE channels.conversations (
        id text PRIMARY KEY, source text NOT NULL, external_id text NOT NULL,
        kind text, title text, parent_id text, space text,
        primary_connection text, started_at timestamptz,
        last_message_at timestamptz, deleted_at timestamptz,
        mirrored_at timestamptz NOT NULL DEFAULT now(), personal_owner text,
        visibility text);
      CREATE TABLE channels.org_access (
        conversation_id text NOT NULL, org_id text NOT NULL, account_slug text,
        PRIMARY KEY (conversation_id, org_id));
      CREATE TABLE channels.messages (
        id text PRIMARY KEY, source text NOT NULL, conversation_id text NOT NULL,
        external_id text NOT NULL, author_id text, author_name text,
        ts timestamptz NOT NULL, text text, derived_text text, kind text,
        reply_to text, thread_id text, attachments jsonb, offset_ms integer,
        duration_ms integer, edited_at timestamptz, deleted_at timestamptz,
        mirrored_at timestamptz NOT NULL DEFAULT now(),
        withheld boolean NOT NULL DEFAULT false, personal_owner text,
        content_enc text, connection text);
      CREATE TABLE channels.people (
        id text PRIMARY KEY, source text NOT NULL, external_id text NOT NULL,
        name text, email text, phone text,
        mirrored_at timestamptz NOT NULL DEFAULT now());
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER}') THEN
          CREATE ROLE ${READER} NOLOGIN;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA channels TO ${READER};
      GRANT SELECT ON channels.connections, channels.conversations, channels.people,
        channels.org_access TO ${READER};
      GRANT SELECT (id, source, conversation_id, external_id, author_id, author_name,
        ts, text, derived_text, kind, reply_to, thread_id, attachments, offset_ms,
        duration_ms, edited_at, deleted_at, mirrored_at, withheld, personal_owner,
        connection)
        ON channels.messages TO ${READER};
      INSERT INTO channels.people (id, source, external_id, name, phone)
        VALUES ('whatsapp:person-1', 'whatsapp', 'person-1', 'Member One', '+5500000000');
    `);
    source = new Pool({
      connectionString: sourceUrl.toString(),
      options: `-c role=${READER}`,
    });
  });

  afterAll(async () => {
    await source?.end();
    await admin?.end();
    await closeTestPgDatabase(database);
    await rm(`./data/assets/${orgId}`, { recursive: true, force: true });
  });

  test("copies the account's kind and who connected it, and keeps up with the hub", async () => {
    const { id, hubId } = await connect();
    const target = () => channels.actionTarget(orgId, id);
    expect(await target()).toMatchObject({ kind: null, ownerEmail: null });

    await admin.query(
      `UPDATE channels.connections SET kind = 'indexer', owner_email = ' owner@example.com ' WHERE id = $1`,
      [hubId],
    );
    expect(await forward(id)).toEqual({ forwarded: 0 });
    expect(await target()).toMatchObject({
      kind: "indexer",
      ownerEmail: "owner@example.com",
    });

    await admin.query(
      `UPDATE channels.connections SET kind = 'bot', owner_email = NULL WHERE id = $1`,
      [hubId],
    );
    await forward(id);
    expect(await target()).toMatchObject({ kind: "bot", ownerEmail: null });
  });

  test("the first sync copies conversations, messages and their authors, ids at the source", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "first-group", 10, { title: "Ops" });
    await message("first-group", "m1", 9);
    await message("first-group", "m2", 8);

    expect(await forward(id)).toEqual({ forwarded: 3 });

    expect(await studioMessages(id)).toEqual([
      {
        conversation_id: "first-group",
        external_id: "m1",
        text: "text of m1",
        author_id: "person-1",
        raw: { withheld: false },
      },
      {
        conversation_id: "first-group",
        external_id: "m2",
        text: "text of m2",
        author_id: "person-1",
        raw: { withheld: false },
      },
    ]);
    const detail = await channels.getConnection(orgId, id);
    expect(detail?.counts).toEqual({
      conversations: 1,
      messages: 2,
      people: 1,
    });
    expect(detail?.sync.last_error).toBeNull();
    expect(detail?.sync.source_cursor_at).not.toBeNull();
    const person = await database.db
      .selectFrom("channels.people")
      .select(["external_id", "name"])
      .where("connection_id", "=", id)
      .executeTakeFirst();
    expect(person).toEqual({ external_id: "person-1", name: "Member One" });
  });

  test("an incremental sync takes only what changed after the cursor, in bounded batches", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "inc-group", 10);
    await message("inc-group", "m1", 9);
    expect(await forward(id)).toEqual({ forwarded: 2 });

    // Nothing new: nothing forwarded, the cursor stays.
    const before = (await syncOf(id)).cursor;
    expect(await forward(id)).toEqual({ forwarded: 0 });
    expect((await syncOf(id)).cursor).toEqual(before);

    // An edit re-stamps the row; two more messages arrive. Batches of 2.
    await message("inc-group", "m1", 5, { text: "edited" });
    await message("inc-group", "m2", 4);
    await message("inc-group", "m3", 3);
    expect(await forward(id, { limit: 2 })).toEqual({ forwarded: 2 });
    expect(await forward(id, { limit: 2 })).toEqual({ forwarded: 1 });
    expect(await forward(id, { limit: 2 })).toEqual({ forwarded: 0 });
    expect(
      (await studioMessages(id)).map((m) => [m.external_id, m.text]),
    ).toEqual([
      ["m1", "edited"],
      ["m2", "text of m2"],
      ["m3", "text of m3"],
    ]);
  });

  test("rows in one hub transaction share a stamp and still page through", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "bulk-group", 10);
    // One statement, one now(): every row gets the same mirrored_at.
    await admin.query(
      `INSERT INTO channels.messages (id, source, conversation_id, external_id, ts, mirrored_at)
        SELECT 'whatsapp:bulk-group/' || x, 'whatsapp', 'whatsapp:bulk-group', x,
          '2026-11-01T10:00:00Z', now() - interval '5 minutes'
        FROM unnest(array['a', 'b', 'c', 'd', 'e']) AS x`,
    );
    for (let i = 0; i < 3; i++) await forward(id, { limit: 2 });
    expect(await forward(id, { limit: 2 })).toEqual({ forwarded: 0 });
    expect((await studioMessages(id)).map((m) => m.external_id)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  test("a withheld message arrives without content, and one that becomes withheld loses it", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "sensitive-group", 10);
    await message("sensitive-group", "m1", 9);
    await message("sensitive-group", "m2", 9, { withheld: true });
    await forward(id);

    await message("sensitive-group", "m1", 5, { text: null, withheld: true });
    await forward(id);

    const rows = await studioMessages(id);
    expect(rows.map((m) => [m.external_id, m.text, m.raw])).toEqual([
      ["m1", null, { withheld: true }],
      ["m2", null, { withheld: true }],
    ]);
  });

  test("personal conversations and messages never leave the hub", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "work-group", 10);
    await conversation(hubId, "private-chat", 10, { personal_owner: "user-1" });
    await message("work-group", "m1", 9);
    await message("work-group", "m2", 9, { personal: true });
    await message("private-chat", "m3", 9);

    await forward(id);

    expect((await studioMessages(id)).map((m) => m.external_id)).toEqual([
      "m1",
    ]);
    const conversations = await database.db
      .selectFrom("channels.conversations")
      .select("external_id")
      .where("connection_id", "=", id)
      .execute();
    expect(conversations).toEqual([{ external_id: "work-group" }]);
  });

  test("a 1:1 chat brings only the messages that went through this number, whoever holds it", async () => {
    const a = await connect();
    const b = await connect();
    // The other number talked to the person first, so the hub's chat is its.
    await conversation(a.hubId, "person-chat", 10, {
      kind: "direct",
      title: "Person",
    });
    await message("person-chat", "via-a", 9, { connection: a.hubId });
    await message("person-chat", "via-b", 8, { connection: b.hubId });
    await message("person-chat", "unknown-number", 7);

    expect(await forward(b.id)).toEqual({ forwarded: 2 });
    expect(
      (await studioMessages(b.id)).map((m) => [
        m.conversation_id,
        m.external_id,
      ]),
    ).toEqual([["person-chat", "via-b"]]);
    const { conversations } = await channels.listConversations(orgId, {
      connectionId: b.id,
      limit: 10,
    });
    expect(conversations.map((c) => [c.id, c.title])).toEqual([
      ["person-chat", "Person"],
    ]);

    expect(await forward(a.id)).toEqual({ forwarded: 2 });
    expect((await studioMessages(a.id)).map((m) => m.external_id)).toEqual([
      "via-a",
    ]);

    // A group still follows its primary connection, whatever its messages say.
    await conversation(a.hubId, "shared-group", 6);
    await message("shared-group", "g1", 5, { connection: b.hubId });
    expect(await forward(b.id)).toEqual({ forwarded: 0 });
    expect(await forward(a.id)).toEqual({ forwarded: 2 });
    expect(
      (await studioMessages(a.id))
        .filter((m) => m.conversation_id === "shared-group")
        .map((m) => m.external_id),
    ).toEqual(["g1"]);
  });

  test("a 1:1 chat with no message through this number stays in the hub", async () => {
    const a = await connect();
    const b = await connect();
    // The hub names `a` for the chat, but only `b` talked there.
    await conversation(a.hubId, "their-chat", 10, { kind: "direct" });
    await message("their-chat", "b1", 9, { connection: b.hubId });

    expect(await forward(a.id)).toEqual({ forwarded: 0 });
    expect(await forward(b.id)).toEqual({ forwarded: 2 });
  });

  test("a 1:1 chat is dated by this number's last message, a group by the hub", async () => {
    const a = await connect();
    const b = await connect();
    const day = (d: number) => `2026-11-0${d}T10:00:00.000Z`;
    const dates = async () => {
      const { conversations } = await channels.listConversations(orgId, {
        connectionId: a.id,
        limit: 10,
      });
      return Object.fromEntries(
        conversations.map((c) => [c.id, c.last_message_at]),
      );
    };
    const chat = (minutesAgo: number, last_message_at: string) =>
      conversation(a.hubId, "dated-chat", minutesAgo, {
        kind: "direct",
        last_message_at,
      });
    // The hub keeps one date for the chat, and `b` wrote last.
    await chat(10, day(2));
    await message("dated-chat", "a1", 9, { connection: a.hubId, ts: day(1) });
    await message("dated-chat", "b1", 9, { connection: b.hubId, ts: day(2) });
    await conversation(a.hubId, "dated-group", 9, { last_message_at: day(3) });
    await message("dated-group", "g1", 9, { ts: day(1) });
    expect(await forward(a.id)).toEqual({ forwarded: 4 });
    expect(await dates()).toEqual({
      "dated-chat": day(1),
      "dated-group": day(3),
    });

    // `b` writes again and the hub stamps the chat: the date here stays.
    await chat(7, day(4));
    expect(await forward(a.id)).toEqual({ forwarded: 1 });
    expect((await dates())["dated-chat"]).toBe(day(1));

    await message("dated-chat", "a2", 5, { connection: a.hubId, ts: day(5) });
    await forward(a.id);
    expect((await dates())["dated-chat"]).toBe(day(5));
  });

  test("the hub's copies go through the connection's policy: a 1:1 message counts as addressed, a group's doesn't", async () => {
    const { id, hubId } = await connect();
    await channels.setConnectionPolicy(orgId, id, { addressed_only: true });
    await conversation(hubId, "policy-chat", 10, { kind: "direct" });
    await conversation(hubId, "policy-group", 10);
    await message("policy-chat", "p-direct", 9, { connection: hubId });
    await message("policy-group", "p-group", 9);

    const allowed: string[] = [];
    const deps: ChannelMessageDeps = {
      automations: createAutomationsStorage(database.db),
      segments: new ChannelSegmentsStorage(database.db),
      debounceTurn: async () => {},
      fire: async () => {},
      // Left out: what is let through stays unmarked, what is refused is
      // No `markOffered`: only the policy marks, what it refuses.
      policy: async (messages) => {
        const kept = await allowedMessages({ channels }, messages);
        allowed.push(...kept.map((m) => m.externalId));
        return kept;
      },
    };
    setChannelMessageDispatcher(deps);
    try {
      expect(await forward(id)).toEqual({ forwarded: 4 });
    } finally {
      setChannelMessageDispatcher(null);
    }
    expect(allowed).toEqual(["p-direct"]);
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["external_id", "offered_at"])
      .where("connection_id", "=", id)
      .orderBy("external_id")
      .execute();
    expect(rows.map((r) => [r.external_id, r.offered_at !== null])).toEqual([
      ["p-direct", false],
      ["p-group", true],
    ]);
  });

  test("rows younger than the settle window wait for a later tick", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "fresh-group", 0);
    expect(await forward(id)).toEqual({ forwarded: 0 });
  });

  test("a failed ingest records the error, keeps the cursor and doesn't throw", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "fail-group", 10);
    await message("fail-group", "m1", 9);

    // An org that doesn't exist: the ingest's insert fails on its foreign key.
    const broken = { ...(await syncOf(id)), organizationId: "org_missing" };
    const result = await forwardConnection(channels, source, broken);
    expect(result.forwarded).toBe(0);
    expect(result.error).toBeString();
    expect((await syncOf(id)).cursor).toBeNull();
    expect((await channels.getConnection(orgId, id))?.sync.last_error).toBe(
      result.error ?? "",
    );
    expect(await studioMessages(id)).toEqual([]);

    // The next clean run picks the same rows up and clears the error.
    expect(await forward(id)).toEqual({ forwarded: 2 });
    expect(
      (await channels.getConnection(orgId, id))?.sync.last_error,
    ).toBeNull();
  });

  test("copies only connections an admin linked", async () => {
    const { id } = await connect();
    // Another org connects the same account id: nobody linked it, it gets nothing.
    const other = "org_channels_forwarder_other";
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${other}, ${other}, ${other}, ${new Date().toISOString()})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);
    const mine = await syncOf(id);
    const copy = await channels.createConnection({
      organizationId: other,
      source: "whatsapp",
      externalId: mine.externalId,
    });
    if (!copy) throw new Error("other connection not created");
    let listed = await channels.listSourceSyncs();
    expect(listed.some((c) => c.id === copy.connection.id)).toBe(false);
    expect(listed.some((c) => c.id === id)).toBe(true);

    // Unlinked again: off the list.
    await channels.setSourceLink(orgId, id, null);
    listed = await channels.listSourceSyncs();
    expect(listed.some((c) => c.id === id)).toBe(false);
    await channels.setSourceLink(orgId, id, "admin-1");
  });

  test("leaves the hub's accounts behind; a new conversation is internal whatever the hub says", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "client-group", 10, { visibility: "external" });
    await grant("client-group", "acme");
    await conversation(hubId, "pending-group", 10);
    await forward(id);

    const page = await channels.listConversations(orgId, {
      connectionId: id,
      limit: 10,
    });
    const byId = new Map(page.conversations.map((c) => [c.id, c]));
    // External in the hub, tied to an account there: Studio decides both.
    expect(byId.get("client-group")?.visibility).toBe("internal");
    expect(byId.get("client-group")?.labels).toEqual([]);
    expect(byId.get("pending-group")?.visibility).toBe("internal");
    expect(byId.get("pending-group")?.labels).toEqual([]);
  });

  test("a visibility set in Studio survives the hub's copies", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "opened-here-group", 10, {
      visibility: "internal",
    });
    await conversation(hubId, "external-in-hub-group", 10, {
      visibility: "external",
    });
    await forward(id);
    const visibilityOf = async () =>
      new Map(
        (
          await channels.listConversations(orgId, {
            connectionId: id,
            limit: 10,
          })
        ).conversations.map((c) => [c.id, c.visibility]),
      );
    await channels.labelConversation(orgId, {
      connectionId: id,
      conversationId: "opened-here-group",
      add: [],
      remove: [],
      visibility: "external",
    });

    // The hub sends both again, still saying the opposite of Studio.
    await conversation(hubId, "opened-here-group", 5, {
      visibility: "internal",
    });
    await conversation(hubId, "external-in-hub-group", 5, {
      visibility: "external",
    });
    await forward(id);
    const after = await visibilityOf();
    expect(after.get("opened-here-group")).toBe("external");
    expect(after.get("external-in-hub-group")).toBe("internal");
  });

  test("labels are Studio's: a label removed here stays removed, and older copied ones stay put", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "labelled-group", 10);
    await grant("labelled-group", "acme");
    await forward(id);
    const labelsOf = async () =>
      (
        await channels.listConversations(orgId, { connectionId: id, limit: 10 })
      ).conversations[0]?.labels.map(
        (l) => `${l.key}=${l.value} (${l.source})`,
      );
    expect(await labelsOf()).toEqual([]);

    // A person labels it, the hub re-stamps it: the label stays.
    const { value } = await channels.createLabel(orgId, {
      key: "account",
      value: "acme",
    });
    if (!value) throw new Error("no value");
    await channels.labelConversation(orgId, {
      connectionId: id,
      conversationId: "labelled-group",
      add: [value.id],
      remove: [],
    });
    await conversation(hubId, "labelled-group", 5, { title: "Renamed" });
    expect(await forward(id)).toEqual({ forwarded: 1 });
    expect(await labelsOf()).toEqual(["account=acme (manual)"]);

    // Removed here, it doesn't come back from the hub's account link.
    await channels.labelConversation(orgId, {
      connectionId: id,
      conversationId: "labelled-group",
      add: [],
      remove: [value.id],
    });
    await conversation(hubId, "labelled-group", 4, { title: "Again" });
    expect(await forward(id)).toEqual({ forwarded: 1 });
    expect(await labelsOf()).toEqual([]);

    // One an earlier forwarder set (`ingest`) is left as it is.
    await channels.ingest(orgId, id, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "labelled-group",
          labels: [{ key: "account", value: "acme" }],
        },
      },
    ]);
    await conversation(hubId, "labelled-group", 3, { title: "Once more" });
    expect(await forward(id)).toEqual({ forwarded: 1 });
    expect(await labelsOf()).toEqual(["account=acme (ingest)"]);
  });

  test("a conversation the hub hands to another connection moves in Studio, copied once", async () => {
    const a = await connect();
    const b = await connect();
    await conversation(a.hubId, "handover-group", 10, { title: "Handover" });
    await message("handover-group", "m1", 9);
    await message("handover-group", "m2", 8);
    expect(await forward(a.id)).toEqual({ forwarded: 3 });
    // The other connection is already past those rows in the hub.
    await conversation(b.hubId, "settled-group", 7);
    await message("settled-group", "x1", 6);
    expect(await forward(b.id)).toEqual({ forwarded: 2 });
    const { value } = await channels.createLabel(orgId, {
      key: "topic",
      value: "handover",
    });
    if (!value) throw new Error("no value");
    await channels.labelConversation(orgId, {
      connectionId: a.id,
      conversationId: "handover-group",
      add: [value.id],
      remove: [],
    });

    // The hub re-stamps the conversation, not its messages.
    await admin.query(
      `UPDATE channels.conversations
        SET primary_connection = $1, mirrored_at = now() - interval '4 minutes'
        WHERE id = 'whatsapp:handover-group'`,
      [b.hubId],
    );
    await message("handover-group", "m3", 3);
    expect(await forward(b.id)).toEqual({ forwarded: 2 });

    const moved = async () =>
      (await studioMessages(b.id))
        .filter((m) => m.conversation_id === "handover-group")
        .map((m) => [m.external_id, m.text, m.raw]);
    expect(await moved()).toEqual([
      ["m1", "text of m1", { withheld: false }],
      ["m2", "text of m2", { withheld: false }],
      ["m3", "text of m3", { withheld: false }],
    ]);
    expect(await studioMessages(a.id)).toEqual([]);
    const listed = async (connectionId: string) =>
      (
        await channels.listConversations(orgId, { connectionId, limit: 10 })
      ).conversations.map((c) => ({
        id: c.id,
        title: c.title,
        visibility: c.visibility,
        labels: c.labels.map((l) => `${l.key}=${l.value}`),
      }));
    expect(await listed(a.id)).toEqual([]);
    expect(await listed(b.id)).toContainEqual({
      id: "handover-group",
      title: "Handover",
      visibility: "internal",
      labels: ["topic=handover"],
    });
    const { messages } = await channels.listMessages(orgId, {
      connectionId: b.id,
      conversationId: "handover-group",
      limit: 10,
    });
    expect(messages.map((m) => m.author_name)).toEqual([
      "Member One",
      "Member One",
      "Member One",
    ]);

    // Neither cursor brings anything back, and nothing returns to the first.
    expect(await forward(a.id)).toEqual({ forwarded: 0 });
    expect(await forward(b.id)).toEqual({ forwarded: 0 });
    expect(await studioMessages(a.id)).toEqual([]);

    // Later changes to the messages it brought reach them where they are.
    await message("handover-group", "m1", 2, { text: "edited" });
    await message("handover-group", "m2", 2, { text: null, withheld: true });
    await admin.query(
      `UPDATE channels.conversations SET visibility = 'external' WHERE id = 'whatsapp:handover-group'`,
    );
    expect(await forward(b.id)).toEqual({ forwarded: 2 });
    expect(await moved()).toEqual([
      ["m1", "edited", { withheld: false }],
      ["m2", null, { withheld: true }],
      ["m3", "text of m3", { withheld: false }],
    ]);
    // The hub's visibility doesn't follow: it stays what Studio has.
    expect(await listed(b.id)).toContainEqual(
      expect.objectContaining({ id: "handover-group", visibility: "internal" }),
    );
  });

  describe("the files workers store for its messages", () => {
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const photo = [{ mimetype: "image/png", bytes: 4 }];
    const dirOf = (conv: string, ext: string) =>
      `channels/media/whatsapp/${conv}/${ext}`;
    const copied = (conv: string, ext: string) => ({
      status: "copied" as const,
      conversation_id: conv,
      message_id: ext,
    });
    /** The org's `home` volume, as the workflow builds it. */
    const home = () =>
      new OrgFs(
        new DevObjectStorage(orgId, "http://test"),
        new OrgFsEntryStorage(database.db),
        orgId,
      );
    const store = (path: string) =>
      home().write("home", path, PNG, { actor: "system:channels-media" });
    const there = async (path: string) =>
      (await home().stat("home", path)) !== null;
    /** What a read of the conversation returns (`CHANNELS_MESSAGE_LIST`). */
    const listed = async (id: string, conv: string) =>
      (
        await channels.listMessages(orgId, {
          connectionId: id,
          conversationId: conv,
          limit: 10,
        })
      ).messages.map((m) => [m.id, m.attachments]);
    /** A worker's event for a message whose file it stored at `path`. */
    const pushed = (id: string, conv: string, ext: string, path: string) =>
      channels.ingest(orgId, id, [
        {
          type: "message.upsert",
          message: {
            id: ext,
            conversation_id: conv,
            ts: new Date("2026-11-01T10:00:00Z"),
            attachments: [
              { type: "image/png", size: 4, path, media: copied(conv, ext) },
            ],
          },
        },
      ]);

    test("a path a worker stored is still read after the hub's copy of the message arrives, again and again", async () => {
      const { id, hubId } = await connect();
      const path = `${dirOf("kept-group", "m1")}/0.png`;
      await store(path);
      await pushed(id, "kept-group", "m1", path);
      const kept = [
        [
          "m1",
          [
            {
              type: "image/png",
              size: 4,
              path,
              media: copied("kept-group", "m1"),
            },
          ],
        ],
      ];

      await conversation(hubId, "kept-group", 10);
      await message("kept-group", "m1", 9, { attachments: photo });
      expect(await forward(id, { files: home() })).toEqual({ forwarded: 2 });
      expect(await listed(id, "kept-group")).toEqual(kept);

      // The hub stamps the row again on an edit or a transcript.
      await message("kept-group", "m1", 5, {
        text: "edited",
        attachments: photo,
      });
      expect(await forward(id, { files: home() })).toEqual({ forwarded: 1 });
      expect(await listed(id, "kept-group")).toEqual(kept);

      // And the stored row alone holds on to it, whoever ingests the copy.
      await message("kept-group", "m1", 3, {
        text: "edited twice",
        attachments: photo,
      });
      expect(await forward(id)).toEqual({ forwarded: 1 });
      expect(await listed(id, "kept-group")).toEqual(kept);
      expect((await studioMessages(id))[0]?.text).toBe("edited twice");
    });

    test("a row the hub's copy already overwrote gets its path back on the next pass", async () => {
      const { id, hubId } = await connect();
      const path = `${dirOf("lost-group", "m1")}/0.png`;
      await store(path);
      await conversation(hubId, "lost-group", 10);
      await message("lost-group", "m1", 9, { attachments: photo });
      // As the forwarder left it before it looked for files.
      await forward(id);
      expect(await listed(id, "lost-group")).toEqual([
        ["m1", [{ type: "image/png", size: 4 }]],
      ]);

      await message("lost-group", "m1", 5, { attachments: photo });
      await forward(id, { files: home() });
      expect(await listed(id, "lost-group")).toEqual([
        [
          "m1",
          [
            {
              type: "image/png",
              size: 4,
              path,
              media: copied("lost-group", "m1"),
            },
          ],
        ],
      ]);
    });

    test("a message copied before its file gets the path from the next pass, or from the worker's event", async () => {
      const { id, hubId } = await connect();
      await conversation(hubId, "early-group", 10);
      await message("early-group", "m1", 9, { attachments: photo });
      await message("early-group", "m2", 9, { attachments: photo });
      await forward(id, { files: home() });
      expect(await listed(id, "early-group")).toEqual([
        ["m2", [{ type: "image/png", size: 4 }]],
        ["m1", [{ type: "image/png", size: 4 }]],
      ]);

      const first = `${dirOf("early-group", "m1")}/0.png`;
      const second = `${dirOf("early-group", "m2")}/0.png`;
      await store(first);
      await store(second);
      // m1: the hub stamps it again. m2: its worker sends the event.
      await message("early-group", "m1", 5, { attachments: photo });
      await forward(id, { files: home() });
      await pushed(id, "early-group", "m2", second);
      const both = [
        [
          "m2",
          [
            {
              type: "image/png",
              size: 4,
              path: second,
              media: copied("early-group", "m2"),
            },
          ],
        ],
        [
          "m1",
          [
            {
              type: "image/png",
              size: 4,
              path: first,
              media: copied("early-group", "m1"),
            },
          ],
        ],
      ];
      expect(await listed(id, "early-group")).toEqual(both);

      await message("early-group", "m2", 3, { attachments: photo });
      await forward(id, { files: home() });
      expect(await listed(id, "early-group")).toEqual(both);
    });

    test("a message deleted at the hub loses its folder, and one that becomes withheld its attachments too", async () => {
      const { id, hubId } = await connect();
      const gone = `${dirOf("gone-group", "m1")}/0.png`;
      const secret = `${dirOf("gone-group", "m2")}/0.png`;
      const stays = `${dirOf("gone-group", "m3")}/0.png`;
      for (const path of [gone, secret, stays]) await store(path);
      await conversation(hubId, "gone-group", 10);
      for (const ext of ["m1", "m2", "m3"]) {
        await message("gone-group", ext, 9, { attachments: photo });
      }
      await forward(id, { files: home() });
      expect((await listed(id, "gone-group")).map(([ext]) => ext)).toEqual([
        "m3",
        "m2",
        "m1",
      ]);

      await message("gone-group", "m1", 5, {
        attachments: photo,
        deleted: true,
      });
      await message("gone-group", "m2", 5, { text: null, withheld: true });
      const copies: string[] = [];
      expect(
        await forward(id, {
          files: home(),
          removeCopies: async (dirs) => {
            copies.push(...dirs);
          },
        }),
      ).toEqual({ forwarded: 2 });
      expect(copies.sort()).toEqual([
        dirOf("gone-group", "m1"),
        dirOf("gone-group", "m2"),
      ]);

      expect(await there(dirOf("gone-group", "m1"))).toBe(false);
      expect(await there(gone)).toBe(false);
      expect(await there(dirOf("gone-group", "m2"))).toBe(false);
      expect(await there(secret)).toBe(false);
      expect(await there(stays)).toBe(true);
      const rows = (
        await channels.listMessages(orgId, {
          connectionId: id,
          conversationId: "gone-group",
          limit: 10,
        })
      ).messages.map((m) => [m.id, m.deleted_at !== null, m.withheld]);
      expect(rows).toEqual([
        ["m3", false, false],
        ["m2", false, true],
        ["m1", true, false],
      ]);
      const [kept, withheld] = await listed(id, "gone-group");
      expect(kept).toEqual([
        "m3",
        [
          {
            type: "image/png",
            size: 4,
            path: stays,
            media: copied("gone-group", "m3"),
          },
        ],
      ]);
      expect(withheld).toEqual(["m2", null]);
    });

    test("a folder that can't be removed doesn't hold the cursor", async () => {
      const { id, hubId } = await connect();
      await store(`${dirOf("stuck-group", "m1")}/0.png`);
      await conversation(hubId, "stuck-group", 10);
      await message("stuck-group", "m1", 9, { text: null, withheld: true });
      const fs = home();
      const result = await forward(id, {
        files: {
          entryKinds: (volume, paths) => fs.entryKinds(volume, paths),
          delete: async () => {
            throw new Error("storage down");
          },
        },
      });
      expect(result).toEqual({ forwarded: 2 });
      expect((await syncOf(id)).cursor).not.toBeNull();
      expect(
        (await channels.getConnection(orgId, id))?.sync.last_error,
      ).toBeNull();
      expect(await forward(id, { files: home() })).toEqual({ forwarded: 0 });
    });

    test("more folders than a tick removes are left to the next ticks, none skipped", async () => {
      const { id, hubId } = await connect();
      await conversation(hubId, "many-group", 10);
      for (const [ext, minutesAgo] of [
        ["m1", 9],
        ["m2", 8],
        ["m3", 7],
      ] as const) {
        await store(`${dirOf("many-group", ext)}/0.png`);
        await message("many-group", ext, minutesAgo, {
          text: null,
          withheld: true,
        });
      }
      const left = async () =>
        (
          await Promise.all(
            ["m1", "m2", "m3"].map((ext) => there(dirOf("many-group", ext))),
          )
        ).filter(Boolean).length;

      // The conversation and the first two messages, then the third.
      expect(await forward(id, { files: home(), maxRemovals: 2 })).toEqual({
        forwarded: 3,
      });
      expect(await left()).toBe(1);
      expect(await forward(id, { files: home(), maxRemovals: 2 })).toEqual({
        forwarded: 1,
      });
      expect(await left()).toBe(0);
    });
  });
});
