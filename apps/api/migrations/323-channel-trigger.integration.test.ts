/**
 * Migration 323 copies each `channel_message` trigger to a `channel_trigger`
 * on `message` per connection it names, conversation on, keeping the old
 * row, once: a row naming no connection, or whose params don't parse, is
 * left alone.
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
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../src/storage/automations";
import { copiedTriggerId, up as up323 } from "./323-channel-trigger";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

const ORG = "org_1";

describe("migration 323 — channel_message triggers become channel_trigger", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    // The schema before migration 326, which this migration ran on.
    await restoreLegacySchema(database.db as unknown as Kysely<unknown>);
    automations = createAutomationsStorage(database.db);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  const legacy = async (params: string | null) => {
    const automation = await automations.create({
      organization_id: ORG,
      name: "On channel messages",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    // The retired type, as the release before 323 stored it.
    const id = crypto.randomUUID();
    await sql`INSERT INTO automation_triggers (id, automation_id, type, params)
      VALUES (${id}, ${automation.id}, 'channel_message', ${params})`.execute(
      database.db,
    );
    return { id, automation_id: automation.id };
  };

  const migrate = () => up323(database.db as unknown as Kysely<unknown>);

  const rows = () =>
    database.db
      .selectFrom("automation_triggers")
      .select([
        "id",
        "automation_id",
        "type",
        "connection_id",
        "event_type",
        "params",
        "last_run_at",
        "created_at",
      ])
      .orderBy("type")
      .orderBy("connection_id")
      .execute();

  it("copies a row per connection with the rest of its params and the conversation on, keeps it, and adds nothing the second time", async () => {
    const config = {
      conversation_ids: ["group-1"],
      thread_id: "thrd_1",
      segmentation: { idle_gap_s: null },
    };
    const one = await legacy(
      JSON.stringify({ connection_ids: ["chan_a"], ...config }),
    );
    // When it starts taking messages, and when it last fired, carry over.
    await sql`UPDATE automation_triggers
      SET created_at = '2099-01-01T00:00:00.000Z',
        last_run_at = '2026-01-02T00:00:00.000Z'
      WHERE id = ${one.id}`.execute(database.db);
    const two = await legacy(
      JSON.stringify({ connection_ids: ["chan_b", "chan_c"] }),
    );

    await migrate();
    await migrate();

    const all = await rows();
    expect(all.filter((r) => r.type === "channel_message")).toHaveLength(2);
    const copies = all.filter((r) => r.type === "channel_trigger");
    expect(
      copies.map((r) => ({
        id: r.id,
        automation_id: r.automation_id,
        connection_id: r.connection_id,
        event_type: r.event_type,
        params: JSON.parse(r.params ?? "null"),
      })),
    ).toEqual([
      {
        id: copiedTriggerId(one.id, "chan_a"),
        automation_id: one.automation_id,
        connection_id: "chan_a",
        event_type: "message",
        params: { ...config, conversation: true },
      },
      {
        id: copiedTriggerId(two.id, "chan_b"),
        automation_id: two.automation_id,
        connection_id: "chan_b",
        event_type: "message",
        params: { conversation: true },
      },
      {
        id: copiedTriggerId(two.id, "chan_c"),
        automation_id: two.automation_id,
        connection_id: "chan_c",
        event_type: "message",
        params: { conversation: true },
      },
    ]);
    const first = copies[0]!;
    const original = all.find((r) => r.id === one.id)!;
    expect(String(first.created_at)).toBe(String(original.created_at));
    expect(String(first.last_run_at)).toBe(String(original.last_run_at));
  });

  it("leaves a row naming no connection, or whose params don't parse", async () => {
    await legacy(null);
    await legacy("{}");
    await legacy(JSON.stringify({ connection_ids: [] }));
    await legacy("{not json");
    await migrate();
    expect((await rows()).filter((r) => r.type === "channel_trigger")).toEqual(
      [],
    );
  });

  it("makes ids that read as UUIDs, one per row and connection", () => {
    const id = copiedTriggerId("trg_1", "chan_a");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(copiedTriggerId("trg_1", "chan_a")).toBe(id);
    expect(copiedTriggerId("trg_1", "chan_b")).not.toBe(id);
    expect(copiedTriggerId("trg_2", "chan_a")).not.toBe(id);
  });
});
