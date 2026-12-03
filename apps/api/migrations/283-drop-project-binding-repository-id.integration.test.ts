/**
 * Real-Postgres coverage for migration 283.
 *
 * The migration is SQL over a TEXT column holding JSON, so only the database
 * can say which rows it rewrites. What has to hold: the id leaves a project's
 * own binding only where the reference column already holds it, an id held
 * only by the binding moves to the column when it names a repository of the
 * same organization, every other row keeps its bytes, and a second run
 * changes nothing.
 */

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../src/database/test-db-pg";
import { down, up } from "./283-drop-project-binding-repository-id";

setDefaultTimeout(30_000);

const USER = "user_283";
const ORG = "org_283";
const OTHER_ORG = "org_283_other";
const REPO = "repo_283";
const SECOND_REPO = "repo_283_second";
const FOREIGN_REPO = "repo_283_foreign";

const unlinked = {
  owner: "example",
  name: "site",
  url: "https://github.com/example/site",
};
const bound = (repositoryId: unknown) => ({ ...unlinked, repositoryId });

interface Seed {
  type?: "HTTP" | "VIRTUAL";
  column: string | null;
  metadata: string;
}

const json = (value: unknown) => JSON.stringify(value);

/** Each row's state before the migration, by connection id. */
const seeds: Record<string, Seed> = {
  matching: {
    column: REPO,
    metadata: json({
      githubRepo: bound(REPO),
      githubRepos: [bound(REPO), bound(SECOND_REPO)],
      marker: 1,
    }),
  },
  already_clean: {
    column: REPO,
    // Spacing a rewrite would normalize, to prove the row is not rewritten.
    metadata: `{"githubRepo":  ${json(unlinked)}, "githubRepos": [${json(bound(REPO))}]}`,
  },
  mismatched: {
    column: REPO,
    metadata: json({ githubRepo: bound(SECOND_REPO) }),
  },
  json_only: {
    column: null,
    metadata: json({ githubRepo: bound(REPO), marker: 2 }),
  },
  json_only_foreign: {
    column: null,
    metadata: json({ githubRepo: bound(FOREIGN_REPO) }),
  },
  json_only_missing: {
    column: null,
    metadata: json({ githubRepo: bound("repo_283_missing") }),
  },
  json_only_empty: {
    column: null,
    metadata: json({ githubRepo: bound("") }),
  },
  json_only_number: {
    column: null,
    metadata: json({ githubRepo: bound(283) }),
  },
  canonical_matching: {
    column: REPO,
    metadata: json({ repository: bound(REPO), githubRepo: bound(REPO) }),
  },
  canonical_json_only: {
    column: null,
    metadata: json({
      repository: bound(SECOND_REPO),
      githubRepo: bound(REPO),
    }),
  },
  canonical_cleared: {
    column: null,
    metadata: json({ repository: null, githubRepo: bound(REPO) }),
  },
  additional_only: {
    column: null,
    metadata: json({ githubRepos: [bound(REPO)] }),
  },
  unparsable: {
    column: REPO,
    metadata: '{"githubRepo": {"repositoryId": ',
  },
  not_a_project: {
    type: "HTTP",
    column: null,
    metadata: json({ repositoryId: REPO, githubRepo: bound(REPO) }),
  },
};

describe("283 drop the repository id from project bindings", () => {
  let database: StudioDatabase;

  const stored = async () => {
    const result = await sql<{
      id: string;
      repository_id: string | null;
      metadata: string;
    }>`
      SELECT id, repository_id, metadata FROM connections
      WHERE organization_id = ${ORG}
    `.execute(database.db);
    return Object.fromEntries(
      result.rows.map((row) => [
        row.id,
        { column: row.repository_id, metadata: row.metadata },
      ]),
    );
  };
  let after: Awaited<ReturnType<typeof stored>>;

  const parsed = (id: string) => ({
    column: after[id]?.column,
    metadata: JSON.parse(after[id]?.metadata ?? "null"),
  });
  const untouched = (id: string) =>
    expect(after[id]).toEqual({
      column: seeds[id]?.column ?? null,
      metadata: seeds[id]?.metadata ?? "",
    });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const db = database.db;

    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${USER}, 'u283@e2e.local', true, 'u283', now(), now())
    `.execute(db);
    for (const org of [ORG, OTHER_ORG]) {
      await sql`
        INSERT INTO organization (id, name, slug, "createdAt")
        VALUES (${org}, ${org}, ${org.replace(/_/g, "-")}, now())
      `.execute(db);
    }
    for (const [id, org, path] of [
      [REPO, ORG, "example/site"],
      [SECOND_REPO, ORG, "example/second"],
      [FOREIGN_REPO, OTHER_ORG, "example/site"],
    ] as const) {
      await sql`
        INSERT INTO repositories (id, organization_id, provider, host, path, web_url)
        VALUES (${id}, ${org}, 'github', 'github.com', ${path},
                ${"https://github.com/" + path})
      `.execute(db);
    }
    for (const [id, seed] of Object.entries(seeds)) {
      await sql`
        INSERT INTO connections (
          id, organization_id, title, connection_type, connection_url,
          metadata, repository_id, status, pinned,
          created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${id}, ${ORG}, ${id}, ${seed.type ?? "VIRTUAL"},
          ${"https://project.example/" + id},
          ${seed.metadata}, ${seed.column}, 'active', false,
          ${USER}, ${USER}, now(), now()
        )
      `.execute(db);
    }

    await up(db as never);
    after = await stored();
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("removes the id where the reference column already holds it", () => {
    expect(parsed("matching")).toEqual({
      column: REPO,
      metadata: {
        githubRepo: unlinked,
        githubRepos: [bound(REPO), bound(SECOND_REPO)],
        marker: 1,
      },
    });
    expect(parsed("canonical_matching")).toEqual({
      column: REPO,
      metadata: { repository: unlinked, githubRepo: unlinked },
    });
  });

  it("does not rewrite a binding that carries no id", () => {
    untouched("already_clean");
    untouched("additional_only");
  });

  it("leaves a row whose binding and column disagree", () => {
    untouched("mismatched");
  });

  it("moves an id held only by the binding to the column", () => {
    expect(parsed("json_only")).toEqual({
      column: REPO,
      metadata: { githubRepo: unlinked, marker: 2 },
    });
  });

  it("moves the id of the binding the row is read through", () => {
    // The canonical key wins on read, so its id is the one that moves; the
    // other spelling names a different repository and is left as it is.
    expect(parsed("canonical_json_only")).toEqual({
      column: SECOND_REPO,
      metadata: { repository: unlinked, githubRepo: bound(REPO) },
    });
    untouched("canonical_cleared");
  });

  it("leaves an id that names no repository of the organization", () => {
    untouched("json_only_foreign");
    untouched("json_only_missing");
    untouched("json_only_empty");
    untouched("json_only_number");
  });

  it("leaves rows that are not projects or do not parse", () => {
    untouched("not_a_project");
    untouched("unparsable");
  });

  it("changes nothing when run again, and down is a no-op", async () => {
    await up(database.db as never);
    expect(await stored()).toEqual(after);
    await down(database.db as never);
    expect(await stored()).toEqual(after);
  });
});
