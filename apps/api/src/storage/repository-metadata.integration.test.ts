import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ConnectionStorage } from "./connection";
import { VirtualMCPStorage } from "./virtual";
import { SqlThreadStorage } from "./threads";
import { RepositoryStorage } from "./repositories";
import { findRepositoryForBinding } from "../git-providers/repository-binding";

const org = "org_123";
const user = "user_123";
const binding = (host: string) => ({
  owner: "example",
  name: "site",
  url: `https://${host}/example/site`,
});

describe("repository binding persistence", () => {
  let database: StudioDatabase;
  let projects: VirtualMCPStorage;
  let connections: ConnectionStorage;
  let threads: SqlThreadStorage;
  let repositories: RepositoryStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    projects = new VirtualMCPStorage(database.db);
    connections = new ConnectionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
    );
    threads = new SqlThreadStorage(database.db);
    repositories = new RepositoryStorage(database.db);
  });
  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  test("project create, generic connection reads, updates, and unlink use one stored representation", async () => {
    const repository = await repositories.upsert({
      organizationId: org,
      ref: { provider: "gitlab", host: "gitlab.com", path: "example/site" },
    });
    const repo = { ...binding("gitlab.com"), repositoryId: repository.id };
    const project = await projects.create(org, user, {
      title: "Synthetic site",
      status: "active",
      pinned: false,
      connections: [],
      metadata: { repository: repo },
    });
    expect(project.metadata?.repository).toEqual(repo);
    expect(
      (await connections.findById(project.id, org))?.metadata,
    ).toMatchObject({ repository: repo });
    const stored = await database.db
      .selectFrom("connections")
      .select(["metadata", "repository_id"])
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .executeTakeFirstOrThrow();
    // Compatibility: inspect stored bytes, not just the decoded application object.
    expect(JSON.parse(String(stored.metadata))).toEqual({
      githubRepo: binding("gitlab.com"),
    });
    expect(stored.metadata).not.toContain('"repository":');
    expect(stored.repository_id).toBe(repository.id);
    const updated = await connections.update(project.id, {
      metadata: { repository: repo, marker: true },
    });
    expect(updated.metadata).toEqual({ repository: repo, marker: true });
    expect(
      (await projects.findById(project.id, org))?.metadata?.repository,
    ).toEqual(repo);
    await projects.update(project.id, user, {
      metadata: { repository: null, marker: true },
    });
    expect(
      (await connections.findById(project.id, org))?.metadata,
    ).toMatchObject({ repository: null });
    const cleared = await database.db
      .selectFrom("connections")
      .select(["metadata", "repository_id"])
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(String(cleared.metadata))).toEqual({
      githubRepo: null,
      marker: true,
    });
    expect(cleared.repository_id).toBeNull();
  });

  test("the drafts in a project's metadata are kept, and no read returns them", async () => {
    const releases = [{ branch: "a", name: "Black Friday", color: "blue" }];
    const project = await projects.create(org, user, {
      title: "Synthetic site with drafts",
      status: "active",
      pinned: false,
      connections: [],
      metadata: { instructions: null, releases },
    });
    const stored = async () => {
      const row = await database.db
        .selectFrom("connections")
        .select("metadata")
        .where("id", "=", project.id)
        .executeTakeFirstOrThrow();
      return JSON.parse(String(row.metadata)) as Record<string, unknown>;
    };
    expect(project.metadata).not.toHaveProperty("releases");

    const renamed = await projects.update(project.id, user, {
      metadata: { instructions: "Be brief" },
    });
    expect(renamed.metadata).toEqual({ instructions: "Be brief" });
    expect(await stored()).toEqual({ instructions: "Be brief", releases });
    await projects.update(project.id, user, { metadata: null });
    expect(await stored()).toEqual({ releases });

    const updated = await connections.update(project.id, {
      metadata: { marker: true },
    });
    expect(updated.metadata).toEqual({ marker: true });
    expect(await stored()).toEqual({ marker: true, releases });
  });

  test("outdated client metadata cannot erase an existing repository binding", async () => {
    const repository = await repositories.upsert({
      organizationId: org,
      ref: { provider: "github", host: "github.com", path: "example/legacy" },
    });
    const repo = { ...binding("github.com"), repositoryId: repository.id };
    const project = await projects.create(org, user, {
      title: "Legacy-shaped input",
      status: "active",
      pinned: false,
      connections: [],
      metadata: { repository: repo },
    });
    // Compatibility keys are accepted only when reading database rows.
    await expect(
      connections.update(project.id, {
        metadata: { githubRepo: repo },
      }),
    ).rejects.toThrow("database compatibility key");
    const stored = await database.db
      .selectFrom("connections")
      .select(["metadata", "repository_id"])
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(String(stored.metadata))).toEqual({
      githubRepo: binding("github.com"),
    });
    expect(stored.repository_id).toBe(repository.id);
  });

  test("patching mixed-format rows replaces or clears both binding spellings", async () => {
    const repository = await repositories.upsert({
      organizationId: org,
      ref: {
        provider: "gitlab",
        host: "gitlab.com",
        path: "example/replacement",
      },
    });
    const replacement = {
      ...binding("gitlab.com"),
      repositoryId: repository.id,
    };
    const project = await projects.create(org, user, {
      title: "Mixed-format site",
      status: "active",
      pinned: false,
      connections: [],
    });
    for (const clear of [false, true]) {
      // Compatibility: mixed physical rows must not revive stale canonical keys.
      await database.db
        .updateTable("connections")
        .set({
          metadata: JSON.stringify({
            repository: binding("github.com"),
            githubRepo: binding("github.com"),
            additionalRepositories: [binding("github.com")],
            githubRepos: [binding("github.com")],
            marker: true,
          }),
        })
        .where("id", "=", project.id)
        .where("organization_id", "=", org)
        .execute();
      await projects.patchMetadata({
        id: project.id,
        organizationId: org,
        by: user,
        set: clear
          ? {}
          : { repository: replacement, additionalRepositories: [replacement] },
        unset: clear ? ["repository", "additionalRepositories"] : [],
      });
      const stored = await database.db
        .selectFrom("connections")
        .select(["metadata", "repository_id"])
        .where("id", "=", project.id)
        .where("organization_id", "=", org)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(String(stored.metadata))).toEqual(
        clear
          ? { marker: true }
          : {
              githubRepo: binding("gitlab.com"),
              githubRepos: [replacement],
              marker: true,
            },
      );
      expect(stored.repository_id).toBe(clear ? null : repository.id);
      expect(
        (await projects.findById(project.id, org))?.metadata?.repository,
      ).toEqual(clear ? undefined : replacement);
    }
  });

  const storedProject = async (id: string) => {
    const row = await database.db
      .selectFrom("connections")
      .select(["metadata", "repository_id"])
      .where("id", "=", id)
      .where("organization_id", "=", org)
      .executeTakeFirstOrThrow();
    return {
      metadata: JSON.parse(String(row.metadata)),
      repositoryId: row.repository_id,
    };
  };
  const linkedProject = async (path: string) => {
    const repository = await repositories.upsert({
      organizationId: org,
      ref: { provider: "github", host: "github.com", path },
    });
    const [owner = "", name = ""] = path.split("/");
    const unlinked = { owner, name, url: `https://github.com/${path}` };
    const repo = { ...unlinked, repositoryId: repository.id };
    const project = await projects.create(org, user, {
      title: `Project for ${path}`,
      status: "active",
      pinned: false,
      connections: [],
      metadata: { repository: repo, additionalRepositories: [repo] },
    });
    return { repository, repo, unlinked, project };
  };

  test("unlinking a repository strips its id from project and thread bindings", async () => {
    const { repository, repo, unlinked, project } =
      await linkedProject("example/unlinked");
    const other = await linkedProject("example/kept");
    const thread = await threads.create({
      organization_id: org,
      created_by: user,
      title: "Synthetic task",
      metadata: {
        repository: repo,
        additionalRepositories: [other.repo, repo],
        marker: 1,
      },
    });

    expect(await repositories.delete(repository.id, "org_456")).toBe(false);
    expect((await storedProject(project.id)).repositoryId).toBe(repository.id);
    expect(await repositories.delete(repository.id, org)).toBe(true);

    expect(await storedProject(project.id)).toEqual({
      metadata: { githubRepo: unlinked, githubRepos: [unlinked] },
      repositoryId: null,
    });
    expect(await storedProject(other.project.id)).toEqual({
      metadata: { githubRepo: other.unlinked, githubRepos: [other.repo] },
      repositoryId: other.repository.id,
    });
    expect((await threads.get(thread.id, org))?.metadata).toEqual({
      repository: unlinked,
      additionalRepositories: [other.repo, unlinked],
      marker: 1,
    });
  });

  test("metadata writes that name a missing repository store no reference", async () => {
    const foreign = await repositories.upsert({
      organizationId: "org_456",
      ref: { provider: "github", host: "github.com", path: "example/foreign" },
    });
    for (const deadId of ["repo_missing", foreign.id]) {
      const { repository, repo, unlinked, project } = await linkedProject(
        `example/dead-${deadId === foreign.id ? "foreign" : "missing"}`,
      );
      // A row written while the binding still carried the id, whose
      // repository was deleted before unlinking cleaned the JSON.
      await database.db
        .updateTable("connections")
        .set({ metadata: JSON.stringify({ githubRepo: repo }) })
        .where("id", "=", project.id)
        .where("organization_id", "=", org)
        .execute();
      await database.db
        .deleteFrom("repositories")
        .where("id", "=", repository.id)
        .execute();
      expect(await storedProject(project.id)).toMatchObject({
        metadata: { githubRepo: repo },
        repositoryId: null,
      });
      const dead = { ...unlinked, repositoryId: deadId };
      const expected = {
        metadata: { githubRepo: unlinked },
        repositoryId: null,
      };

      await projects.update(project.id, user, {
        metadata: { repository: repo },
      });
      expect(await storedProject(project.id)).toEqual(expected);
      await connections.update(project.id, { metadata: { repository: dead } });
      expect(await storedProject(project.id)).toEqual(expected);
      await projects.patchMetadata({
        id: project.id,
        organizationId: org,
        by: user,
        set: { repository: dead },
        unset: [],
      });
      expect(await storedProject(project.id)).toEqual(expected);
      const created = await projects.create(org, user, {
        title: "Created against a missing repository",
        status: "active",
        pinned: false,
        connections: [],
        metadata: { repository: dead },
      });
      expect(await storedProject(created.id)).toEqual(expected);
    }
  });

  test("a binding saved without its id keeps the reference while it names the same repository", async () => {
    const { repository, unlinked, project } =
      await linkedProject("example/resaved");
    const sameRepository = {
      ...unlinked,
      url: "https://github.com/Example/Resaved.git",
    };
    const linked = (binding: object) => ({
      metadata: { githubRepo: binding },
      repositoryId: repository.id,
    });

    await projects.update(project.id, user, {
      metadata: { repository: unlinked },
    });
    expect(await storedProject(project.id)).toEqual(linked(unlinked));
    await connections.update(project.id, {
      metadata: { repository: sameRepository },
    });
    expect(await storedProject(project.id)).toEqual(linked(sameRepository));
    await projects.patchMetadata({
      id: project.id,
      organizationId: org,
      by: user,
      set: { repository: unlinked },
      unset: [],
    });
    expect(await storedProject(project.id)).toEqual(linked(unlinked));

    const elsewhere = { ...unlinked, url: "https://github.com/example/other" };
    await projects.update(project.id, user, {
      metadata: { repository: elsewhere },
    });
    expect(await storedProject(project.id)).toEqual({
      metadata: { githubRepo: elsewhere },
      repositoryId: null,
    });
    // Nothing to keep once the reference is gone.
    await projects.update(project.id, user, {
      metadata: { repository: unlinked },
    });
    expect((await storedProject(project.id)).repositoryId).toBeNull();
  });

  test("project reads take the repository id from the reference column and fall back to the binding", async () => {
    const { repository, repo, unlinked, project } = await linkedProject(
      "example/read-reference",
    );
    const stale = { ...unlinked, repositoryId: "repo_stale" };
    const store = (githubRepo: object | null, repositoryId: string | null) =>
      database.db
        .updateTable("connections")
        .set({
          metadata: JSON.stringify(githubRepo ? { githubRepo } : {}),
          repository_id: repositoryId,
        })
        .where("id", "=", project.id)
        .where("organization_id", "=", org)
        .execute();
    const read = async () => {
      const listed = await projects.list(org);
      const generic = await connections.list(org, { includeVirtual: true });
      const publicList = await connections.listPublic(org, {
        includeVirtual: true,
      });
      return [
        await projects.findById(project.id, org),
        listed.find((item) => item.id === project.id),
        await connections.findById(project.id, org),
        await connections.findPublicById(project.id, org),
        generic.items.find((item) => item.id === project.id),
        publicList.items.find((item) => item.id === project.id),
      ].map((entity) => entity?.metadata?.repository);
    };
    const all = (binding: object | undefined) => Array(6).fill(binding);

    await store(unlinked, repository.id);
    expect(await read()).toEqual(all(repo));
    await store(stale, repository.id);
    expect(await read()).toEqual(all(repo));
    await store(stale, null);
    expect(await read()).toEqual(all(stale));
    await store(unlinked, null);
    expect(await read()).toEqual(all(unlinked));
    // The column alone names no repository to clone.
    await store(null, repository.id);
    expect(await read()).toEqual(all(undefined));
  });

  test("saving a project as read leaves the id in the reference column only", async () => {
    const { repository, repo, unlinked, project } = await linkedProject(
      "example/read-then-save",
    );
    // A row written while the binding still carried the id.
    await database.db
      .updateTable("connections")
      .set({ metadata: JSON.stringify({ githubRepo: repo }) })
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .execute();

    const read = await projects.findById(project.id, org);
    expect(read?.metadata?.repository).toEqual(repo);
    await projects.update(project.id, user, { metadata: read?.metadata });
    // The entity read adds `instructions`, so compare the binding alone.
    const saved = await storedProject(project.id);
    expect(saved.metadata.githubRepo).toEqual(unlinked);
    expect(saved.repositoryId).toBe(repository.id);
    expect(
      (await projects.findById(project.id, org))?.metadata?.repository,
    ).toEqual(repo);
  });

  test("a write to a row whose id is only in its binding moves the id to the reference column", async () => {
    const { repository, repo, unlinked, project } =
      await linkedProject("example/json-only");
    const jsonOnly = () =>
      database.db
        .updateTable("connections")
        .set({
          metadata: JSON.stringify({ githubRepo: repo }),
          repository_id: null,
        })
        .where("id", "=", project.id)
        .where("organization_id", "=", org)
        .execute();
    const moved = {
      metadata: { githubRepo: unlinked },
      repositoryId: repository.id,
    };
    const read = () => projects.findById(project.id, org);

    await jsonOnly();
    expect((await read())?.metadata?.repository).toEqual(repo);
    // A patch of another key does not rewrite the binding.
    await projects.patchMetadata({
      id: project.id,
      organizationId: org,
      by: user,
      set: { marker: true },
      unset: [],
    });
    expect(await storedProject(project.id)).toEqual({
      metadata: { githubRepo: repo, marker: true },
      repositoryId: null,
    });
    expect((await read())?.metadata?.repository).toEqual(repo);

    await jsonOnly();
    await projects.update(project.id, user, {
      metadata: (await read())?.metadata,
    });
    const roundTrip = await storedProject(project.id);
    expect(roundTrip.metadata.githubRepo).toEqual(unlinked);
    expect(roundTrip.repositoryId).toBe(repository.id);

    // Clients that rebuild the binding without its id.
    await jsonOnly();
    await projects.update(project.id, user, {
      metadata: { repository: unlinked },
    });
    expect(await storedProject(project.id)).toEqual(moved);
    await jsonOnly();
    await connections.update(project.id, {
      metadata: { repository: unlinked },
    });
    expect(await storedProject(project.id)).toEqual(moved);
    await jsonOnly();
    await projects.patchMetadata({
      id: project.id,
      organizationId: org,
      by: user,
      set: { repository: unlinked },
      unset: [],
    });
    expect(await storedProject(project.id)).toEqual(moved);
    expect((await read())?.metadata?.repository).toEqual(repo);

    // A different repository is not the one the stored id names.
    await jsonOnly();
    const elsewhere = { ...unlinked, url: "https://github.com/example/other" };
    await projects.update(project.id, user, {
      metadata: { repository: elsewhere },
    });
    expect(await storedProject(project.id)).toEqual({
      metadata: { githubRepo: elsewhere },
      repositoryId: null,
    });
  });

  test("repository resolution uses the full host and path and never falls back from a foreign ID", async () => {
    const path = "group/subgroup/project";
    const local = await repositories.upsert({
      organizationId: org,
      ref: { provider: "gitlab", host: "git.example.net", path },
    });
    const foreign = await repositories.upsert({
      organizationId: "org_456",
      ref: { provider: "gitlab", host: "git.example.net", path },
    });
    const ref = { url: `https://git.example.net/${path}.git` };
    expect(
      (await findRepositoryForBinding({ repositories }, org, ref))?.id,
    ).toBe(local.id);
    expect(
      await findRepositoryForBinding({ repositories }, org, {
        ...ref,
        repositoryId: foreign.id,
      }),
    ).toBeNull();
    expect(
      await findRepositoryForBinding({ repositories }, org, {
        url: `https://github.com/${path}`,
      }),
    ).toBeNull();
  });

  test("reads old rows and observes an old writer removing a binding", async () => {
    const project = await projects.create(org, user, {
      title: "Historical site",
      status: "active",
      pinned: false,
      connections: [],
    });
    // Compatibility: simulate the physical metadata an older replica writes.
    await database.db
      .updateTable("connections")
      .set({
        metadata: JSON.stringify({
          githubRepo: binding("bitbucket.org"),
          marker: 1,
        }),
      })
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .execute();
    expect(
      (await projects.findById(project.id, org))?.metadata?.repository,
    ).toEqual(binding("bitbucket.org"));
    await database.db
      .updateTable("connections")
      .set({ metadata: JSON.stringify({ marker: 2 }) })
      .where("id", "=", project.id)
      .where("organization_id", "=", org)
      .execute();
    expect(
      (await projects.findById(project.id, org))?.metadata?.repository,
    ).toBeUndefined();
  });

  test("does not reinterpret arbitrary non-project connection metadata", async () => {
    const metadata = { repository: { custom: "integration-owned" } };
    const connection = await connections.create({
      title: "Synthetic connector",
      organization_id: org,
      created_by: user,
      connection_type: "HTTP",
      connection_url: "https://example.com/mcp",
      metadata,
    });
    expect(connection.metadata).toEqual(metadata);
    expect(
      (await connections.update(connection.id, { metadata }))?.metadata,
    ).toEqual(metadata);
  });

  test("thread bindings round-trip and explicit removal persists", async () => {
    const thread = await threads.create({
      organization_id: org,
      created_by: user,
      title: "Synthetic task",
      metadata: { repository: binding("gitlab.com"), marker: 1 },
    });
    expect(thread.metadata?.repository).toEqual(binding("gitlab.com"));
    expect(thread.metadata).not.toHaveProperty("githubRepo");
    const stored = await database.db
      .selectFrom("threads")
      .select("metadata")
      .where("id", "=", thread.id)
      .where("organization_id", "=", org)
      .executeTakeFirstOrThrow();
    expect(stored.metadata).toEqual({
      githubRepo: binding("gitlab.com"),
      marker: 1,
    });
    await threads.update(thread.id, org, { metadata: { marker: 2 } });
    expect((await threads.get(thread.id, org))?.metadata).toEqual({
      marker: 2,
    });
  });

  test("concurrent secondary checkouts with identical namespaces retain both hosts", async () => {
    const thread = await threads.create({
      organization_id: org,
      created_by: user,
      title: "Multi-provider task",
    });
    await Promise.all([
      threads.appendThreadRepository(thread.id, org, binding("github.com")),
      threads.appendThreadRepository(thread.id, org, binding("gitlab.com")),
    ]);
    const result = await threads.appendThreadRepository(thread.id, org, {
      ...binding("gitlab.com"),
      url: "https://gitlab.com/EXAMPLE/SITE.git",
    });
    expect(result).toHaveLength(2);
    expect(result.map((repo) => new URL(repo.url).host).sort()).toEqual([
      "github.com",
      "gitlab.com",
    ]);
    expect((await threads.get(thread.id, org))?.metadata).toHaveProperty(
      "additionalRepositories",
    );
  });

  test("a foreign repository cannot mutate either persistence destination", async () => {
    const thread = await threads.create({
      organization_id: org,
      created_by: user,
      title: "Isolated task",
    });
    const foreign = await repositories.upsert({
      organizationId: "org_456",
      ref: { provider: "gitlab", host: "gitlab.com", path: "example/private" },
    });
    await expect(
      threads.appendThreadRepository(thread.id, org, {
        ...binding("gitlab.com"),
        repositoryId: foreign.id,
      }),
    ).rejects.toThrow();
    expect(
      (await threads.get(thread.id, org))?.metadata.additionalRepositories,
    ).toBeUndefined();
    expect(
      await database.db
        .selectFrom("thread_repositories")
        .selectAll()
        .where("thread_id", "=", thread.id)
        .where("organization_id", "=", org)
        .execute(),
    ).toHaveLength(0);
  });
});
