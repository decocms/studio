/**
 * Migration 328 copies each project's `metadata.releases` into
 * `project_drafts`, whatever shape the list is in, and gives the draft write
 * tools to the custom roles that name the project update. Undone and run again,
 * it ends the same.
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
import { down as down328, up as up328 } from "./328-project-drafts";

const ORG = "org_1";
const USER = "user_1";
const PROJECT_CREATED_AT = "2025-01-01T00:00:00.000Z";
const UPDATE = "COLLECTION_VIRTUAL_MCP_UPDATE";
const WRITES = [
  "PROJECT_DRAFT_ADD",
  "PROJECT_DRAFT_UPDATE",
  "PROJECT_DRAFT_REMOVE",
];

/** What a rollback runs once only pods of the previous release remain. */
const REBUILD_RELEASES = sql`
  UPDATE connections project
  SET metadata = jsonb_set(project.metadata::jsonb, '{releases}', coalesce((
    SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'branch', branch, 'name', name, 'color', color, 'runtime', runtime,
      'preview', preview, 'createdBy', created_by,
      'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )) ORDER BY created_at, branch)
    FROM project_drafts WHERE project_id = project.id
  ), '[]'::jsonb))::text
  WHERE project.connection_type = 'VIRTUAL'
    AND (project.metadata LIKE '%"releases"%'
      OR EXISTS (SELECT 1 FROM project_drafts WHERE project_id = project.id))
`;

describe("migration 328 — project drafts", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  // The test database has it applied: undo it first.
  const migrate = async () => {
    const db = database.db as unknown as Kysely<unknown>;
    await down328(db);
    await up328(db);
  };

  const project = async (id: string, metadata: unknown, type = "VIRTUAL") => {
    await sql`
      INSERT INTO connections
        (id, organization_id, created_by, title, connection_type,
          connection_url, status, metadata, created_at, updated_at)
      VALUES (${id}, ${ORG}, ${USER}, ${id}, ${type}, 'virtual://x', 'active',
        ${JSON.stringify(metadata)}, ${PROJECT_CREATED_AT}, now())
    `.execute(database.db);
  };
  const metadataOf = async (id: string) => {
    const { metadata } = await database.db
      .selectFrom("connections")
      .select("metadata")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return JSON.parse(String(metadata));
  };
  const draftsOf = async (id: string) =>
    database.db
      .selectFrom("project_drafts")
      .selectAll()
      .where("project_id", "=", id)
      .orderBy("branch")
      .execute();

  it("copies every draft of a list, leaves it in place and can rebuild it", async () => {
    const releases = [
      {
        branch: "a",
        name: "Black Friday",
        color: "violet",
        createdBy: USER,
        createdAt: "2026-05-02T10:20:30.123Z",
        runtime: "cms",
        preview: "pull-request",
      },
      {
        branch: "b",
        name: "Draft 2",
        color: "blue",
        createdAt: "2026-06-01T00:00:00.000Z",
        runtime: "sandbox",
      },
    ];
    await project("vir_1", { siteSlug: "acme", releases });

    await migrate();
    await migrate();

    expect(await draftsOf("vir_1")).toEqual([
      {
        project_id: "vir_1",
        branch: "a",
        name: "Black Friday",
        color: "violet",
        runtime: "cms",
        preview: "pull-request",
        created_by: USER,
        created_at: new Date("2026-05-02T10:20:30.123Z"),
      },
      {
        project_id: "vir_1",
        branch: "b",
        name: "Draft 2",
        color: "blue",
        runtime: "sandbox",
        preview: null,
        created_by: null,
        created_at: new Date("2026-06-01T00:00:00.000Z"),
      },
    ]);
    expect(await metadataOf("vir_1")).toEqual({ siteSlug: "acme", releases });

    // A tab saved a shorter list through an old pod, and then a rollback.
    await sql`
      UPDATE connections SET metadata = '{"siteSlug":"acme","releases":[]}'
      WHERE id = 'vir_1'
    `.execute(database.db);
    await REBUILD_RELEASES.execute(database.db);
    expect(await metadataOf("vir_1")).toEqual({ siteSlug: "acme", releases });
  });

  it("takes what it can from a list in another shape", async () => {
    await project("vir_messy", {
      releases: [
        { name: "No branch", color: "blue" },
        { branch: "", name: "Empty branch", color: "blue" },
        "not an object",
        null,
        { branch: "a", name: "First", color: "blue", runtime: "docker" },
        { branch: "a", name: "Same branch", color: "pink" },
        { branch: "b", preview: "production", createdAt: "yesterday-ish" },
      ],
    });
    await project("vir_object", { releases: { branch: "a", name: "x" } });
    await project(
      "conn_http",
      { releases: [{ branch: "a", name: "x", color: "blue" }] },
      "HTTP",
    );

    await migrate();

    // Neither has a date: they are as old as the project.
    const rest = {
      project_id: "vir_messy",
      runtime: null,
      preview: null,
      created_by: null,
      created_at: new Date(PROJECT_CREATED_AT),
    };
    expect(await draftsOf("vir_messy")).toEqual([
      { ...rest, branch: "a", name: "First", color: "blue" },
      { ...rest, branch: "b", name: "b", color: "orange" },
    ]);
    for (const id of ["vir_object", "conn_http"]) {
      expect(await draftsOf(id)).toEqual([]);
    }
  });

  it("gives the write tools to roles that name the project update", async () => {
    const roles: Record<string, unknown> = {
      named: { self: ["SIDEBAR_GET", UPDATE], other: ["x"] },
      half: { self: [UPDATE, "PROJECT_DRAFT_ADD"] },
      everything: { self: ["*"] },
      denied: { self: ["*", `!${UPDATE}`] },
      // The name under a connection is that connection's tool.
      elsewhere: { self: ["SIDEBAR_GET"], conn_1: [UPDATE] },
      text: `not json ${UPDATE}`,
    };
    for (const [id, permission] of Object.entries(roles)) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (${id}, ${ORG}, ${id},
          ${typeof permission === "string" ? permission : JSON.stringify(permission)}, now())
      `.execute(database.db);
    }

    await migrate();
    await migrate();

    const { rows } = await sql<{ id: string; permission: string }>`
      SELECT id, permission FROM "organizationRole"
    `.execute(database.db);
    const after = Object.fromEntries(
      rows.map((row) => [
        row.id,
        row.id === "text" ? row.permission : JSON.parse(row.permission),
      ]),
    );
    expect(after).toEqual({
      ...roles,
      named: { self: ["SIDEBAR_GET", UPDATE, ...WRITES], other: ["x"] },
      half: { self: [UPDATE, ...WRITES] },
      denied: {
        self: ["*", `!${UPDATE}`, ...WRITES.map((tool) => `!${tool}`)],
      },
    });
  });
});
