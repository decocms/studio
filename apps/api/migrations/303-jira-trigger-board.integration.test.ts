/**
 * Migration 303 points each `jira_transition` trigger at its org's Jira
 * channel connection and board conversation.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import type { StudioDatabase } from "../src/database";
import { up as up303 } from "./303-jira-trigger-board";

describe("migration 303 — Jira trigger board", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    // org_1 has a board, org_123 an integration without one, org_456 none.
    for (const [orgId, board] of [
      ["org_1", "42"],
      ["org_123", null],
    ] as const) {
      await sql`
        INSERT INTO channels.connections
          (id, organization_id, source, external_id, name, kind, token_hash)
        VALUES (${`chan_${orgId}`}, ${orgId}, 'jira', 'example.atlassian.net',
          'example.atlassian.net', 'api_token', ${`hash-${orgId}`})
      `.execute(database.db);
      await sql`
        INSERT INTO org_jira_integrations
          (organization_id, site_url, email, api_token, board_id, created_by, connection_id)
        VALUES (${orgId}, 'https://example.atlassian.net', 'bot@example.com',
          'encrypted', ${board}, 'user_1', ${`chan_${orgId}`})
      `.execute(database.db);
    }
    for (const [orgId, type] of [
      ["org_1", "jira_transition"],
      ["org_1", "board_column_transition"],
      ["org_123", "jira_transition"],
      ["org_456", "jira_transition"],
    ] as const) {
      const automation = `auto_${orgId}_${type}`;
      await sql`
        INSERT INTO automations
          (id, organization_id, name, active, created_by, messages, models, virtual_mcp_id)
        VALUES (${automation}, ${orgId}, ${type}, true, 'user_1', '[]', '{}',
          ${`decopilot_${orgId}`})
      `.execute(database.db);
      await sql`
        INSERT INTO automation_triggers (id, automation_id, type, column_key, from_kind)
        VALUES (${`trg_${orgId}_${type}`}, ${automation}, ${type}, 'Doing', 'any')
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const migrate = () => up303(database.db as unknown as Kysely<unknown>);

  const triggers = async () =>
    (
      await sql<{
        id: string;
        channel_connection_id: string | null;
        channel_conversation_id: string | null;
      }>`
        SELECT id, channel_connection_id, channel_conversation_id
        FROM automation_triggers ORDER BY id
      `.execute(database.db)
    ).rows;

  it("points a Jira trigger at its org's connection and board, and nothing else", async () => {
    await migrate();
    expect(await triggers()).toEqual([
      {
        id: "trg_org_123_jira_transition",
        channel_connection_id: null,
        channel_conversation_id: null,
      },
      {
        id: "trg_org_1_board_column_transition",
        channel_connection_id: null,
        channel_conversation_id: null,
      },
      {
        id: "trg_org_1_jira_transition",
        channel_connection_id: "chan_org_1",
        channel_conversation_id: "board:42",
      },
      {
        id: "trg_org_456_jira_transition",
        channel_connection_id: null,
        channel_conversation_id: null,
      },
    ]);
  });

  it("changes nothing when run again", async () => {
    await migrate();
    const before = await triggers();
    await migrate();
    expect(await triggers()).toEqual(before);
  });

  it("lets the trigger go back to the org's integration when its connection goes", async () => {
    await migrate();
    await sql`DELETE FROM channels.connections WHERE id = 'chan_org_1'`.execute(
      database.db,
    );
    const [, , jira] = await triggers();
    expect(jira?.channel_connection_id).toBeNull();
  });
});
