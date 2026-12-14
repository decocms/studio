/**
 * Migration 306 gives the share keys Studio minted for a provisioned
 * account's direct chat the `events` option, and no other key.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { up as up306 } from "./306-share-key-events";

const ORG = "org_1";

describe("migration 306 — share key events", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO channels.label_keys (id, organization_id, key) VALUES
        ('chlk_dm', ${ORG}, 'channel-account'),
        ('chlk_other', ${ORG}, 'customer')
    `.execute(database.db);
    await sql`
      INSERT INTO channels.label_values (id, key_id, organization_id, value) VALUES
        ('chlv_dm', 'chlk_dm', ${ORG}, 'whatsapp:5511999990000'),
        ('chlv_dm2', 'chlk_dm', ${ORG}, 'whatsapp:5511999990001'),
        ('chlv_other', 'chlk_other', ${ORG}, 'whatsapp:5511999990000')
    `.execute(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const scope = (labelValueIds: string[], canSend = true) => ({
    organization: { id: ORG, slug: ORG, name: ORG },
    channelsScope: {
      labelValueIds,
      visibility: "external",
      ...(canSend ? { canSend: true } : {}),
    },
  });

  const key = async (id: string, name: string, metadata: string) => {
    const now = new Date().toISOString();
    await sql`
      INSERT INTO apikey (id, name, key, "userId", "createdAt", "updatedAt", metadata)
      VALUES (${id}, ${name}, ${`hash-${id}`}, 'user_1', ${now}, ${now}, ${metadata})
    `.execute(database.db);
  };

  const metadataOf = async (id: string) => {
    const row = await sql<{ metadata: string }>`
      SELECT metadata FROM apikey WHERE id = ${id}
    `.execute(database.db);
    return row.rows[0]?.metadata ?? "";
  };

  it("gives the direct chats' keys events, keeping their encoding", async () => {
    await key(
      "k_once",
      "DM whatsapp:5511999990000",
      JSON.stringify(scope(["chlv_dm"])),
    );
    await key(
      "k_twice",
      "DM whatsapp:5511999990001",
      JSON.stringify(JSON.stringify(scope(["chlv_dm2"]))),
    );
    await up306(database.db as unknown as Kysely<unknown>);

    const once = JSON.parse(await metadataOf("k_once"));
    expect(once.channelsScope).toEqual({
      labelValueIds: ["chlv_dm"],
      visibility: "external",
      canSend: true,
      events: true,
    });
    expect(once.organization).toEqual({ id: ORG, slug: ORG, name: ORG });
    const twice = JSON.parse(JSON.parse(await metadataOf("k_twice")));
    expect(twice.channelsScope.events).toBe(true);
  });

  it("leaves every other key as it was", async () => {
    const others: [string, string, string][] = [
      // A person's key that happens to be named like one.
      [
        "k_other_label",
        "DM whatsapp:5511999990000",
        JSON.stringify(scope(["chlv_other"])),
      ],
      [
        "k_read_only",
        "DM whatsapp:5511999990000",
        JSON.stringify(scope(["chlv_dm"], false)),
      ],
      ["k_named", "For a partner", JSON.stringify(scope(["chlv_dm"]))],
      [
        "k_wrong_name",
        "DM whatsapp:5511999990001",
        JSON.stringify(scope(["chlv_dm"])),
      ],
      [
        "k_two_labels",
        "DM whatsapp:5511999990000",
        JSON.stringify(scope(["chlv_dm", "chlv_other"])),
      ],
      ["k_plain", "DM plain", JSON.stringify({ organization: { id: ORG } })],
      ["k_garbage", "DM garbage", "{not json"],
    ];
    for (const [id, name, metadata] of others) await key(id, name, metadata);
    await up306(database.db as unknown as Kysely<unknown>);
    for (const [id, , metadata] of others) {
      expect(await metadataOf(id)).toBe(metadata);
    }
  });
});
