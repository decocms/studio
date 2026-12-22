/**
 * Migration 301 gives each Jira integration its site's native channel
 * connection and its board's conversation.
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
import { up as up301 } from "./301-jira-channel-connections";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

describe("migration 301 — Jira channel connections", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    // The schema before migration 326, which this migration ran on.
    await restoreLegacySchema(database.db as unknown as Kysely<unknown>);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    // Two orgs on the same site: org_1 with a board, org_123 without one,
    // saved by a user since deleted. org_456 on another site, as typed.
    for (const [orgId, site, board, boardName, createdBy] of [
      [
        "org_1",
        "https://example.atlassian.net",
        "42",
        "Example board",
        "user_1",
      ],
      ["org_123", "https://example.atlassian.net", null, null, "user_gone"],
      ["org_456", " HTTPS://Other.Atlassian.net/ ", null, null, "user_123"],
    ] as const) {
      await sql`
        INSERT INTO org_jira_integrations
          (organization_id, site_url, email, api_token, board_id, board_name, created_by)
        VALUES (${orgId}, ${site}, 'bot@example.com', 'encrypted', ${board}, ${boardName}, ${createdBy})
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  const migrate = () => up301(database.db as unknown as Kysely<unknown>);

  const state = async () => {
    const { rows: connections } = await sql<{
      id: string;
      organization_id: string;
      source: string;
      external_id: string;
      name: string;
      kind: string;
      created_by: string | null;
      linked: boolean;
      source_linked_by: string | null;
      token_hash: string;
    }>`
      SELECT id, organization_id, source, external_id, name, kind, created_by,
        source_linked_at IS NOT NULL AS linked, source_linked_by, token_hash
      FROM channels.connections ORDER BY organization_id
    `.execute(database.db);
    const { rows: integrations } = await sql<{
      organization_id: string;
      connection_id: string | null;
    }>`
      SELECT organization_id, connection_id FROM org_jira_integrations
      ORDER BY organization_id
    `.execute(database.db);
    const { rows: conversations } = await sql<{
      connection_id: string;
      organization_id: string;
      external_id: string;
      kind: string;
      title: string | null;
      visibility: string;
    }>`
      SELECT connection_id, organization_id, external_id, kind, title, visibility
      FROM channels.conversations ORDER BY organization_id
    `.execute(database.db);
    const { rows: messages } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM channels.messages
    `.execute(database.db);
    return { connections, integrations, conversations, messages };
  };

  it("connects each integration to its site, linked, with its board", async () => {
    await migrate();
    const { connections, integrations, conversations, messages } =
      await state();

    expect(
      connections.map(({ id: _, token_hash: __, ...rest }) => rest),
    ).toEqual([
      {
        organization_id: "org_1",
        source: "jira",
        external_id: "example.atlassian.net",
        name: "example.atlassian.net",
        kind: "api_token",
        created_by: "user_1",
        linked: true,
        source_linked_by: "user_1",
      },
      {
        organization_id: "org_123",
        source: "jira",
        external_id: "example.atlassian.net",
        name: "example.atlassian.net",
        kind: "api_token",
        created_by: null,
        linked: true,
        source_linked_by: "user_gone",
      },
      {
        organization_id: "org_456",
        source: "jira",
        external_id: "other.atlassian.net",
        name: "other.atlassian.net",
        kind: "api_token",
        created_by: "user_123",
        linked: true,
        source_linked_by: "user_123",
      },
    ]);
    for (const c of connections) expect(c.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(connections.map((c) => c.token_hash)).size).toBe(3);

    expect(integrations).toEqual(
      connections.map((c) => ({
        organization_id: c.organization_id,
        connection_id: c.id,
      })),
    );
    expect(conversations).toEqual([
      {
        connection_id: connections[0]?.id ?? "",
        organization_id: "org_1",
        external_id: "board:42",
        kind: "unknown",
        title: "Example board",
        visibility: "internal",
      },
    ]);
    expect(messages).toEqual([{ n: 0 }]);
  });

  it("adds nothing when run again", async () => {
    await migrate();
    const before = await state();
    await migrate();
    expect(await state()).toEqual(before);
  });

  it("reuses a connection the org already has to that site", async () => {
    await sql`
      INSERT INTO channels.connections
        (id, organization_id, source, external_id, name, kind, token_hash)
      VALUES ('chan_existing', 'org_1', 'jira', 'example.atlassian.net', 'Example', 'api_token', 'hash-existing')
    `.execute(database.db);
    await migrate();
    const { connections, integrations, conversations } = await state();
    expect(connections.filter((c) => c.organization_id === "org_1")).toEqual([
      expect.objectContaining({ id: "chan_existing", name: "Example" }),
    ]);
    expect(integrations[0]).toEqual({
      organization_id: "org_1",
      connection_id: "chan_existing",
    });
    expect(conversations[0]?.connection_id).toBe("chan_existing");
  });

  it("leaves the channels flag off", async () => {
    await migrate();
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM organization_settings
      WHERE flags ->> 'channels_enabled' = 'true'
    `.execute(database.db);
    expect(rows).toEqual([{ n: 0 }]);
  });
});
