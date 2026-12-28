import { type Kysely, sql } from "kysely";

/**
 * `project_drafts`: a project's named drafts, one row each. They were a JSON
 * array in the project's metadata (`releases`), so every read of a project
 * carried all of them and every edit rewrote the whole list.
 *
 * The array stays for the previous release, until a later migration drops it.
 * It can end up shorter than it was here: a tab open during the deploy reads
 * the project without it and saves a new list through an old pod. So a rollback
 * rebuilds it from the table once only old pods remain; this migration's
 * integration test has the statement.
 *
 * Naming a draft was an update of the project. A custom role that names that
 * tool gets the ones that write drafts, and one that denies it is denied them.
 */

const PROJECT_UPDATE = "COLLECTION_VIRTUAL_MCP_UPDATE";
const DRAFT_WRITES = [
  "PROJECT_DRAFT_ADD",
  "PROJECT_DRAFT_UPDATE",
  "PROJECT_DRAFT_REMOVE",
];

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("project_drafts")
    .addColumn("project_id", "text", (col) => col.notNull())
    .addColumn("branch", "text", (col) => col.notNull())
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("color", "text", (col) => col.notNull())
    .addColumn("runtime", "text", (col) =>
      col.check(sql`runtime IN ('cms', 'sandbox')`),
    )
    .addColumn("preview", "text", (col) =>
      col.check(sql`preview IN ('pull-request')`),
    )
    .addColumn("created_by", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("project_drafts_pkey", ["project_id", "branch"])
    .execute();

  // `createdAt` came from the browser as text: one that doesn't parse must not
  // stop the migration. A draft without a date gets the project's: it is an
  // old one, and the list shows the newest first.
  await sql`
    CREATE OR REPLACE FUNCTION project_drafts_try_timestamptz(value text)
    RETURNS timestamptz LANGUAGE plpgsql AS $$
    BEGIN
      RETURN value::timestamptz;
    EXCEPTION WHEN others THEN
      RETURN NULL;
    END;
    $$
  `.execute(db);
  await sql`
    INSERT INTO project_drafts
      (project_id, branch, name, color, runtime, preview, created_by, created_at)
    SELECT
      project.id,
      draft.value ->> 'branch',
      coalesce(nullif(draft.value ->> 'name', ''), draft.value ->> 'branch'),
      coalesce(nullif(draft.value ->> 'color', ''), 'orange'),
      CASE WHEN draft.value ->> 'runtime' IN ('cms', 'sandbox')
        THEN draft.value ->> 'runtime' END,
      CASE WHEN draft.value ->> 'preview' = 'pull-request'
        THEN 'pull-request' END,
      draft.value ->> 'createdBy',
      coalesce(
        project_drafts_try_timestamptz(draft.value ->> 'createdAt'),
        project_drafts_try_timestamptz(project.created_at),
        now())
    FROM connections project
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(project.metadata::jsonb -> 'releases') = 'array'
        THEN project.metadata::jsonb -> 'releases' ELSE '[]'::jsonb END
    ) AS draft(value)
    WHERE project.connection_type = 'VIRTUAL'
      AND project.metadata LIKE '%"releases"%'
      AND draft.value ->> 'branch' <> ''
    ON CONFLICT DO NOTHING
  `.execute(db);
  await sql`DROP FUNCTION project_drafts_try_timestamptz(text)`.execute(db);

  const { rows } = await sql<{ id: string; permission: string | null }>`
    SELECT id, permission FROM "organizationRole"
    WHERE permission LIKE ${`%${PROJECT_UPDATE}%`}
  `.execute(db);
  for (const row of rows) {
    let permission: Record<string, unknown>;
    try {
      permission = JSON.parse(row.permission ?? "");
    } catch {
      continue;
    }
    const self = permission.self;
    if (!Array.isArray(self)) continue;
    const entries = self.includes(`!${PROJECT_UPDATE}`)
      ? DRAFT_WRITES.map((tool) => `!${tool}`)
      : self.includes(PROJECT_UPDATE) && !self.includes("*")
        ? DRAFT_WRITES
        : [];
    const missing = entries.filter((entry) => !self.includes(entry));
    if (missing.length === 0) continue;
    await sql`
      UPDATE "organizationRole"
      SET permission = ${JSON.stringify({ ...permission, self: [...self, ...missing] })}
      WHERE id = ${row.id}
    `.execute(db);
  }

  // Last, because it locks `connections` against writes until the migrations
  // commit. It waits 5 seconds at most for that lock, so writes don't queue
  // behind it. When it fails, for that or for a project deleted since the copy,
  // the deploy retries.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await db.schema
    .alterTable("project_drafts")
    .addForeignKeyConstraint(
      "project_drafts_project_id_fkey",
      ["project_id"],
      "connections",
      ["id"],
    )
    .onDelete("cascade")
    .execute();
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The roles keep the tools: taking them away could cut what a role relies on.
  await db.schema.dropTable("project_drafts").ifExists().execute();
}
