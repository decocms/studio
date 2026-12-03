import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "kysely";
import { Pool } from "pg";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "@/database/test-db-pg";
import { type ChannelSourceSync, ChannelsStorage } from "@/storage/channels";
import { forwardConnection } from "./hub-forwarder";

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
    opts: { limit?: number; rulesPass?: number } = {},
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
    } = {},
  ) =>
    admin.query(
      `INSERT INTO channels.conversations
        (id, source, external_id, kind, title, primary_connection, personal_owner, visibility, mirrored_at)
        VALUES ($1, 'whatsapp', $2, 'group', $3, $4, $5, $6, now() - make_interval(mins => $7))
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, visibility = excluded.visibility,
          mirrored_at = excluded.mirrored_at`,
      [
        `whatsapp:${ext}`,
        ext,
        extra.title ?? null,
        hubId,
        extra.personal_owner ?? null,
        extra.visibility ?? null,
        minutesAgo,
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
    } = {},
  ) =>
    admin.query(
      `INSERT INTO channels.messages
        (id, source, conversation_id, external_id, author_id, author_name, ts, text,
         content_enc, withheld, personal_owner, mirrored_at)
        VALUES ($1, 'whatsapp', $2, $3, 'whatsapp:person-1', 'Member One',
          '2026-11-01T10:00:00Z', $4, 'sealed', $5, $6, now() - make_interval(mins => $7))
        ON CONFLICT (id) DO UPDATE SET text = excluded.text, withheld = excluded.withheld,
          mirrored_at = excluded.mirrored_at`,
      [
        `whatsapp:${conv}/${ext}`,
        `whatsapp:${conv}`,
        ext,
        extra.text === undefined ? `text of ${ext}` : extra.text,
        extra.withheld ?? false,
        extra.personal ? "user-1" : null,
        minutesAgo,
      ],
    );

  const studioMessages = (connectionId: string) =>
    database.db
      .selectFrom("channels.messages")
      .select(["conversation_id", "external_id", "text", "author_id", "raw"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();

  const setFlag = (org: string, on: boolean) =>
    sql`
      INSERT INTO organization_settings ("organizationId", flags, "createdAt", "updatedAt")
      VALUES (${org}, ${JSON.stringify({ channels_enabled: on })}::jsonb, now(), now())
      ON CONFLICT ("organizationId") DO UPDATE SET flags = excluded.flags
    `.execute(database.db);

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    channels = new ChannelsStorage(database.db);
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${orgId}, ${orgId}, ${orgId}, ${new Date().toISOString()})
    `.execute(database.db);
    await setFlag(orgId, true);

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
        id text PRIMARY KEY, source text NOT NULL, external_id text NOT NULL);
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
        content_enc text);
      CREATE TABLE channels.people (
        id text PRIMARY KEY, source text NOT NULL, external_id text NOT NULL,
        name text, email text, phone text, person_id uuid,
        mirrored_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE channels.persons (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, photo_url text);
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER}') THEN
          CREATE ROLE ${READER} NOLOGIN;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA channels TO ${READER};
      GRANT SELECT ON channels.connections, channels.conversations, channels.people,
        channels.persons, channels.org_access TO ${READER};
      GRANT SELECT (id, source, conversation_id, external_id, author_id, author_name,
        ts, text, derived_text, kind, reply_to, thread_id, attachments, offset_ms,
        duration_ms, edited_at, deleted_at, mirrored_at, withheld, personal_owner)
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

  test("copies only connections an admin linked, and only while their org's flag is on", async () => {
    const { id } = await connect();
    // Another org connects the same account id: nobody linked it, it gets nothing.
    const other = "org_channels_forwarder_other";
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${other}, ${other}, ${other}, ${new Date().toISOString()})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);
    await setFlag(other, true);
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

    // Linked but with the flag off: nothing either.
    await setFlag(orgId, false);
    listed = await channels.listSourceSyncs();
    expect(listed.some((c) => c.id === id)).toBe(false);
    await setFlag(orgId, true);
  });

  test("brings the hub's visibility and accounts along as visibility and labels", async () => {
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
    expect(byId.get("client-group")?.visibility).toBe("external");
    expect(
      byId.get("client-group")?.labels.map((l) => `${l.key}=${l.value}`),
    ).toEqual(["account=acme"]);
    // Pending in the hub is internal here.
    expect(byId.get("pending-group")?.visibility).toBe("internal");
    expect(byId.get("pending-group")?.labels).toEqual([]);
  });

  test("a rules pass picks up changes the hub makes without moving its cursor", async () => {
    const { id, hubId } = await connect();
    await conversation(hubId, "moving-group", 10);
    await forward(id);

    // The hub restamps rules without touching mirrored_at.
    await admin.query(
      `UPDATE channels.conversations SET visibility = 'external' WHERE id = 'whatsapp:moving-group'`,
    );
    await grant("moving-group", "acme");
    await forward(id);
    let [conv] = (
      await channels.listConversations(orgId, { connectionId: id, limit: 10 })
    ).conversations;
    expect(conv?.visibility).toBe("internal");

    await forward(id, { rulesPass: 0 });
    [conv] = (
      await channels.listConversations(orgId, { connectionId: id, limit: 10 })
    ).conversations;
    expect(conv?.visibility).toBe("external");
    expect(conv?.labels.map((l) => l.value)).toEqual(["acme"]);

    // A label a person set survives the source dropping its own.
    const { value } = await channels.createLabel(orgId, {
      key: "topic",
      value: "billing",
    });
    if (!value) throw new Error("no value");
    await channels.labelConversation(orgId, {
      connectionId: id,
      conversationId: "moving-group",
      add: [value.id],
      remove: [],
    });
    await admin.query(
      `DELETE FROM channels.org_access WHERE conversation_id = 'whatsapp:moving-group'`,
    );
    await forward(id, { rulesPass: 0 });
    [conv] = (
      await channels.listConversations(orgId, { connectionId: id, limit: 10 })
    ).conversations;
    expect(conv?.labels.map((l) => `${l.key}=${l.value}`)).toEqual([
      "topic=billing",
    ]);
  });
});
