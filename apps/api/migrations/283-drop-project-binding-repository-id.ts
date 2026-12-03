import { type Kysely, sql } from "kysely";

/**
 * A project's repository reference lives in `connections.repository_id`. Its
 * binding in `metadata` used to carry the same id as `repositoryId`; reads
 * and writes stopped using that copy in earlier releases, and this removes it
 * from the rows written before.
 *
 * Only the project's own binding is touched: `githubRepo`, and `repository`
 * on a row that carries the canonical key. Additional repositories
 * (`githubRepos`) keep their ids because no column holds them, and so do
 * thread metadata and connections that are not projects.
 *
 * - Column set and equal to the id in the binding: the id leaves the binding.
 * - Column empty and the binding names a repository of the same organization:
 *   the id moves to the column, as a metadata write would move it.
 * - Column empty and the binding names no such repository, or column and
 *   binding disagree: the row is left as it is and counted in the log line.
 *   Reads take the id from the column, so such a binding reads as the column
 *   says.
 *
 * Running it again changes nothing. Rewritten metadata comes back as
 * normalized JSON text.
 */

const TRY_JSONB = sql`
  CREATE OR REPLACE FUNCTION project_binding_try_jsonb(t text)
  RETURNS jsonb AS $fn$
  BEGIN
    RETURN t::jsonb;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  $fn$ LANGUAGE plpgsql IMMUTABLE;
`;

export async function up(db: Kysely<unknown>): Promise<void> {
  // `metadata` is TEXT holding JSON; a row that never parsed is skipped.
  await TRY_JSONB.execute(db);

  // A row that carries the canonical key is read through it, so that key
  // decides which id the binding names.
  const moved = await sql`
    UPDATE connections c
    SET repository_id = r.id
    FROM connections src
    CROSS JOIN LATERAL (
      SELECT project_binding_try_jsonb(src.metadata) AS m
    ) parsed
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN parsed.m -> 'repository' IS NOT NULL THEN parsed.m -> 'repository'
        ELSE parsed.m -> 'githubRepo'
      END AS value
    ) binding
    JOIN repositories r
      ON r.id = binding.value ->> 'repositoryId'
     AND r.organization_id = src.organization_id
    WHERE c.id = src.id
      AND src.connection_type = 'VIRTUAL'
      AND src.repository_id IS NULL
      AND src.metadata LIKE '%repositoryId%'
      AND jsonb_typeof(binding.value -> 'repositoryId') = 'string'
  `.execute(db);

  const stripped = await sql`
    UPDATE connections c
    SET metadata = (canonical.m)::text
    FROM connections src
    CROSS JOIN LATERAL (
      SELECT project_binding_try_jsonb(src.metadata) AS m
    ) parsed
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN parsed.m #>> '{githubRepo,repositoryId}' = src.repository_id
          THEN parsed.m #- '{githubRepo,repositoryId}'
        ELSE parsed.m
      END AS m
    ) stored
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN stored.m #>> '{repository,repositoryId}' = src.repository_id
          THEN stored.m #- '{repository,repositoryId}'
        ELSE stored.m
      END AS m
    ) canonical
    WHERE c.id = src.id
      AND src.connection_type = 'VIRTUAL'
      AND src.repository_id IS NOT NULL
      AND src.metadata LIKE '%repositoryId%'
      AND canonical.m IS DISTINCT FROM parsed.m
  `.execute(db);

  const left = await sql<{ mismatched: string; unresolved: string }>`
    SELECT
      count(*) FILTER (WHERE c.repository_id IS NOT NULL) AS mismatched,
      count(*) FILTER (WHERE c.repository_id IS NULL) AS unresolved
    FROM connections c
    CROSS JOIN LATERAL (
      SELECT project_binding_try_jsonb(c.metadata) AS m
    ) parsed
    WHERE c.connection_type = 'VIRTUAL'
      AND c.metadata LIKE '%repositoryId%'
      AND (
        parsed.m #> '{githubRepo,repositoryId}' IS NOT NULL
        OR parsed.m #> '{repository,repositoryId}' IS NOT NULL
      )
  `.execute(db);

  await sql`DROP FUNCTION IF EXISTS project_binding_try_jsonb(text)`.execute(
    db,
  );

  const { mismatched = "0", unresolved = "0" } = left.rows[0] ?? {};
  console.log(
    `[283] project bindings: removed the repository id from ${stripped.numAffectedRows ?? 0n}, ` +
      `moved ${moved.numAffectedRows ?? 0n} to repository_id; left untouched: ` +
      `${mismatched} whose binding and column disagree, ` +
      `${unresolved} whose binding names no repository of the organization`,
  );
}

/**
 * Nothing to undo. The removed ids equalled `repository_id`, which is where
 * every release that can run on this schema reads them, and a moved id stays
 * valid in the column.
 */
export async function down(_db: Kysely<unknown>): Promise<void> {}
