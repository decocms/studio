import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { DraftStorage } from "./cms-drafts";
import { ProjectDraftStorage } from "./project-drafts";

const ORG = "org_1";
const USER = "user_1";
const PROJECT = "vir_1";

describe("ProjectDraftStorage", () => {
  let database: StudioDatabase;
  let drafts: ProjectDraftStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    drafts = new ProjectDraftStorage(database.db);
    await insertProject(PROJECT);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const insertProject = (id: string, metadata: object | null = null) =>
    sql`
      INSERT INTO connections
        (id, organization_id, created_by, title, connection_type,
          connection_url, status, metadata, created_at, updated_at)
      VALUES (${id}, ${ORG}, ${USER}, ${id}, 'VIRTUAL', 'virtual://x', 'active',
        ${metadata && JSON.stringify(metadata)}, now(), now())
    `.execute(database.db);

  const add = (
    branch: string,
    how: { name?: string; autoName?: string; preview?: "pull-request" },
  ) => drafts.add(PROJECT, { branch, createdBy: USER, ...how });

  /** A row with the exact `created_at` Postgres stores, microseconds too. */
  const insertDraft = (
    branch: string,
    createdAt: string,
    runtime: "cms" | "sandbox" | null = null,
  ) =>
    sql`
      INSERT INTO project_drafts
        (project_id, branch, name, color, runtime, created_at)
      VALUES (${PROJECT}, ${branch}, ${branch}, 'orange', ${runtime}, ${createdAt})
    `.execute(database.db);

  test("numbers and colors drafts added at once one by one", async () => {
    await add("named", { name: "Draft 7" });
    await add("post", { name: "Blog Draft 20" });

    const added = await Promise.all(
      ["a", "b", "c", "d", "e"].map((branch) =>
        add(branch, { autoName: "Draft" }),
      ),
    );

    expect(
      Object.fromEntries(added.map((draft) => [draft.name, draft.color])),
    ).toEqual({
      "Draft 8": "blue",
      "Draft 9": "pink",
      "Draft 10": "amber",
      "Draft 11": "teal",
      "Draft 12": "orange",
    });
  });

  test("adding a branch that is a draft returns it unchanged", async () => {
    const first = await add("a", { name: "Black Friday" });

    expect(await add("a", { autoName: "Draft" })).toEqual(first);
    expect(await add("a", { name: "Other" })).toEqual(first);
  });

  test("a pull request draft keeps the name and color of the draft it was", async () => {
    await add("first", { name: "First" });
    const before = await add("fix/header", { name: "Header" });
    await drafts.update(PROJECT, "fix/header", { runtime: "sandbox" });

    const after = await add("fix/header", {
      name: "Fix the header",
      preview: "pull-request",
    });

    expect(after).toEqual({
      ...before,
      runtime: "cms",
      preview: "pull-request",
    });
    // Its code is the pull request's: a coding session doesn't change it.
    expect(
      await drafts.update(PROJECT, "fix/header", {
        name: "Header fix",
        runtime: "sandbox",
      }),
    ).toEqual({ ...after, name: "Header fix" });
  });

  test("pages through content drafts, then code drafts, newest first", async () => {
    // The same millisecond, told apart by microseconds, and two exact ties.
    await insertDraft("tie-b", "2026-05-01T00:00:00.000200Z");
    await insertDraft("tie-a", "2026-05-01T00:00:00.000200Z");
    await insertDraft("earlier", "2026-05-01T00:00:00.000100Z");
    await insertDraft("later", "2026-05-01T00:00:00.000300Z", "cms");
    await insertDraft("code-old", "2026-04-01T00:00:00Z", "sandbox");
    await insertDraft("code-new", "2026-06-01T00:00:00Z", "sandbox");

    const pages = async (
      limit: number,
      defaultRuntime: "cms" | "sandbox" = "cms",
      search?: string,
    ) => {
      const branches: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await drafts.list(PROJECT, {
          defaultRuntime,
          search,
          cursor,
          limit,
        });
        expect(page.drafts.length).toBeLessThanOrEqual(limit);
        branches.push(...page.drafts.map((draft) => draft.branch));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return branches;
    };

    for (const limit of [1, 2, 3, 4, 6]) {
      expect(await pages(limit)).toEqual([
        "later",
        "tie-b",
        "tie-a",
        "earlier",
        "code-new",
        "code-old",
      ]);
    }
    // A draft without a runtime opens in the project's default.
    expect(await pages(2, "sandbox")).toEqual([
      "later",
      "code-new",
      "tie-b",
      "tie-a",
      "earlier",
      "code-old",
    ]);
    // What a search finds comes in the same order and pages.
    for (const limit of [1, 3, 4]) {
      expect(await pages(limit, "cms", "e-")).toEqual([
        "tie-b",
        "tie-a",
        "code-new",
        "code-old",
      ]);
    }
    await expect(
      drafts.list(PROJECT, { defaultRuntime: "cms", cursor: "x", limit: 1 }),
    ).rejects.toThrow("cursor");
  });

  test("filters by kind, and looks up branches", async () => {
    await insertDraft("blog-draft-1", "2026-05-01T00:00:00Z");
    await insertDraft("site-1", "2026-05-02T00:00:00Z");
    await insertDraft("site-2", "2026-05-03T00:00:00Z");
    const list = async (opts: {
      kind?: "blog" | "site";
      branches?: string[];
    }) => {
      const page = await drafts.list(PROJECT, {
        defaultRuntime: "cms",
        limit: 1,
        ...opts,
      });
      return [page.drafts.map((draft) => draft.branch), !!page.nextCursor];
    };

    expect(await list({ kind: "blog" })).toEqual([["blog-draft-1"], false]);
    expect(await list({ kind: "site" })).toEqual([["site-2"], true]);
    expect(
      await list({ branches: ["site-1", "blog-draft-1", "gone"] }),
    ).toEqual([["site-1", "blog-draft-1"], false]);
  });

  test("searches by the draft's name or its author's", async () => {
    await insertProject("vir_2");
    await sql`UPDATE "user" SET name = 'Joao Prado' WHERE id = 'user_123'`.execute(
      database.db,
    );
    for (const [projectId, branch, name, createdBy] of [
      [PROJECT, "promo", "Promoção 100%", USER],
      [PROJECT, "price", "Price 1000", USER],
      [PROJECT, "auto-1", "Draft 1", "user_123"],
      [PROJECT, "auto-2", "Draft 2", null],
      ["vir_2", "theirs", "Promoção 100%", "user_123"],
    ] as const) {
      await drafts.add(projectId, { branch, name, createdBy });
    }
    const search = async (term: string) =>
      (
        await drafts.list(PROJECT, {
          defaultRuntime: "cms",
          limit: 50,
          search: term,
        })
      ).drafts.map((draft) => draft.branch);

    expect(await search("PRICE")).toEqual(["price"]);
    // With or without accents, on either side.
    expect(await search("promocao")).toEqual(["promo"]);
    expect(await search("joão")).toEqual(["auto-1"]);
    // `%` is only a character. The branch isn't searched.
    expect(await search("100%")).toEqual(["promo"]);
    expect(await search("auto-")).toEqual([]);
  });

  test("a removed draft can be added again, and goes with its project", async () => {
    await add("a", { name: "A" });
    expect(await drafts.remove(PROJECT, "a")).toBe(true);
    expect(await drafts.remove(PROJECT, "a")).toBe(false);
    expect(await drafts.update(PROJECT, "a", { name: "B" })).toBeNull();
    await add("a", { name: "C" });
    expect((await drafts.get(PROJECT, "a"))?.name).toBe("C");

    await database.db
      .deleteFrom("connections")
      .where("id", "=", PROJECT)
      .execute();
    expect(await drafts.get(PROJECT, "a")).toBeNull();
  });

  test("finds a project only in its organization", async () => {
    await insertProject("vir_v8", { blocksV8: true, releases: [] });

    expect(await drafts.findProject(ORG, PROJECT)).toEqual({
      defaultRuntime: "sandbox",
      blocksV8: false,
    });
    expect(await drafts.findProject(ORG, "vir_v8")).toMatchObject({
      blocksV8: true,
    });
    expect(await drafts.findProject("org_123", PROJECT)).toBeNull();
    expect(await drafts.findProject(ORG, "gone")).toBeNull();
  });

  test("lists the CMS's own drafts that have no name here", async () => {
    await insertProject("vir_2");
    await sql`
      INSERT INTO org_sites
        (slug, organization_id, project_id, created_by, updated_by)
      VALUES ('acme', ${ORG}, ${PROJECT}, ${USER}, ${USER}),
        ('other', ${ORG}, 'vir_2', ${USER}, ${USER})
    `.execute(database.db);
    const cms = new DraftStorage(database.db);
    for (const [site, name, via] of [
      ["acme", "pushed", "cli"],
      ["acme", "blog-draft-9", "token"],
      ["acme", "named", "cli"],
      ["acme", "removed-in-studio", "studio"],
      ["acme", "from-agent", "studio-agent"],
      ["other", "theirs", "cli"],
    ] as const) {
      await cms.insertIfAbsent({
        site,
        name,
        slug: `slug-${name}`,
        createdBy: USER,
        via,
      });
    }
    await add("named", { name: "Black Friday" });

    const all = await drafts.listUnlistedCmsDrafts(ORG, PROJECT, {});
    expect(all.map((draft) => [draft.name, draft.color, draft.via])).toEqual([
      ["from-agent", "orange", "studio-agent"],
      ["blog-draft-9", "violet", "token"],
      ["pushed", "blue", "cli"],
    ]);
    // The same color looked up alone as in the list.
    expect(
      await drafts.listUnlistedCmsDrafts(ORG, PROJECT, {
        branches: ["pushed", "named"],
      }),
    ).toEqual([all[2]!]);
    expect(
      await drafts.listUnlistedCmsDrafts(ORG, PROJECT, { kind: "blog" }),
    ).toEqual([all[1]!]);
    expect(
      await drafts.listUnlistedCmsDrafts(ORG, PROJECT, { search: "PÚSH" }),
    ).toEqual([all[2]!]);
    expect(
      await drafts.listUnlistedCmsDrafts(ORG, PROJECT, { search: "test user" }),
    ).toEqual(all);
    expect(await drafts.listUnlistedCmsDrafts("org_123", PROJECT, {})).toEqual(
      [],
    );

    // The CMS's own list says which of them have a name.
    const rows = await cms.list("acme");
    expect(rows).toHaveLength(5);
    expect(rows.find((row) => row.name === "named")).toMatchObject({
      label: "Black Friday",
      color: "orange",
    });
    expect(rows.find((row) => row.name === "pushed")).toMatchObject({
      label: null,
      color: null,
    });
  });
});
