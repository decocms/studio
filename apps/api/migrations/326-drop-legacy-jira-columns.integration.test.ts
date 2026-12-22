/**
 * Migration 326 drops the old Jira integration's columns and the two
 * retired trigger types, deleting any row of those types first.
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
import { createAutomationsStorage } from "../src/storage/automations";
import { down, up } from "./326-drop-legacy-jira-columns";

describe("migration 326 — drop the legacy Jira columns and trigger types", () => {
  let database: StudioDatabase;
  const db = () => database.db as unknown as Kysely<unknown>;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await down(db());
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await up(db());
    await closeTestPgDatabase(database);
  });

  const columns = async () => {
    const { rows } = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'org_jira_integrations'
    `.execute(database.db);
    return rows.map((r) => r.column_name);
  };

  const insert = async (type: string) => {
    const { id } = await createAutomationsStorage(database.db).create({
      organization_id: "org_1",
      name: "An automation",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "decopilot_org_1",
    });
    await sql`INSERT INTO automation_triggers (id, automation_id, type, params,
        column_key, from_kind)
      VALUES (${crypto.randomUUID()}, ${id}, ${type}, '{}', 'Doing', 'any')`.execute(
      database.db,
    );
  };

  it("deletes the retired rows, then refuses their types and drops the columns, once", async () => {
    await insert("channel_message");
    await insert("jira_transition");
    await up(db());
    await up(db());

    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM automation_triggers
       WHERE type IN ('channel_message', 'jira_transition')
    `.execute(database.db);
    expect(Number(rows[0]?.n)).toBe(0);
    await expect(insert("channel_message")).rejects.toThrow(/chk_trigger_type/);
    await expect(insert("jira_transition")).rejects.toThrow(/chk_trigger_type/);
    const left = await columns();
    for (const dropped of [
      "webhook_secret",
      "webhook_signed_at",
      "enabled",
      "board_id",
      "board_name",
    ]) {
      expect(left).not.toContain(dropped);
    }
    expect(left).toEqual(
      expect.arrayContaining(["connection_id", "webhook_signing_secret"]),
    );
  });
});
