import { describe, expect, test } from "bun:test";
import type { Kysely } from "kysely";
import {
  readProjectRepositoryMetadata,
  readRepositoryMetadata,
  resolveRepositoryLink,
  writeRepositoryMetadata,
} from "./repository-metadata";
import type { Database } from "./types";

const repo = {
  owner: "group/subgroup",
  name: "site",
  url: "https://gitlab.com/group/subgroup/site",
  repositoryId: "repo_example",
};

describe("repository metadata database compatibility", () => {
  test("exposes only canonical keys from historical rows", () => {
    expect(
      readRepositoryMetadata({
        githubRepo: repo,
        githubRepos: [repo],
        source: "example",
      }),
    ).toEqual({
      repository: repo,
      additionalRepositories: [repo],
      source: "example",
    });
  });

  test("writes only the physical keys understood by older replicas", () => {
    const bytes = JSON.stringify(
      writeRepositoryMetadata({
        repository: repo,
        additionalRepositories: [repo],
        source: "example",
      }),
    );
    expect(JSON.parse(bytes)).toEqual({
      githubRepo: repo,
      githubRepos: [repo],
      source: "example",
    });
    expect(bytes).not.toContain('"repository":');
    expect(bytes).not.toContain('"additionalRepositories":');
    expect(readRepositoryMetadata(JSON.parse(bytes))?.repository).toEqual(repo);
  });

  test("clears a binding without reviving stale alternate keys", () => {
    const metadata = {
      repository: null,
      additionalRepositories: [],
      githubRepo: repo,
      githubRepos: [repo],
    };
    expect(readRepositoryMetadata(metadata)).toEqual({
      repository: null,
      additionalRepositories: [],
    });
    expect(writeRepositoryMetadata(readRepositoryMetadata(metadata))).toEqual({
      githubRepo: null,
      githubRepos: [],
    });
    expect(() =>
      writeRepositoryMetadata({ source: "example", githubRepo: repo }),
    ).toThrow("database compatibility key");
  });

  test("observes an older replica's replacement and removal", () => {
    const stored = writeRepositoryMetadata({ repository: repo })!;
    const replacement = {
      ...repo,
      url: "https://bitbucket.org/workspace/site",
      owner: "workspace",
    };
    stored.githubRepo = replacement;
    expect(readRepositoryMetadata(stored)?.repository).toEqual(replacement);
    delete stored.githubRepo;
    expect(readRepositoryMetadata(stored)).toEqual({});
  });

  test("a project's repository id comes from its reference column only", () => {
    const { repositoryId: _id, ...unlinked } = repo;
    const read = (githubRepo: unknown, column: string | null) =>
      readProjectRepositoryMetadata({ githubRepo, source: "example" }, column);

    expect(read(unlinked, "repo_column")).toEqual({
      repository: { ...unlinked, repositoryId: "repo_column" },
      source: "example",
    });
    expect(read(repo, "repo_column")?.repository?.repositoryId).toBe(
      "repo_column",
    );
    // An id left in the stored binding is not a reference.
    expect(read(repo, null)?.repository).toEqual(unlinked);
    expect(read(repo, "")?.repository).toEqual(unlinked);
    expect(read(unlinked, null)?.repository).toEqual(unlinked);
    expect(read(null, "repo_column")?.repository).toBeNull();
    expect(
      readProjectRepositoryMetadata({ source: "example" }, "repo_column"),
    ).toEqual({ source: "example" });
    expect(readProjectRepositoryMetadata(null, "repo_column")).toBeNull();
  });

  test("rejects malformed shapes without inventing a binding", () => {
    for (const value of [null, undefined, [], "invalid", 2])
      expect(readRepositoryMetadata(value)).toBeNull();
    expect(
      readRepositoryMetadata({
        githubRepo: { owner: "group/subgroup", name: "site" },
        githubRepos: [null, {}, repo],
      }),
    ).toEqual({ repository: null, additionalRepositories: [repo] });
    expect(readRepositoryMetadata({ githubRepos: null })).toEqual({
      additionalRepositories: null,
    });
  });

  test("recovers old GitHub bindings that predate URLs at the database boundary", () => {
    expect(
      readRepositoryMetadata({ githubRepo: { owner: "example", name: "site" } })
        ?.repository,
    ).toEqual({
      owner: "example",
      name: "site",
      url: "https://github.com/example/site",
    });
  });
  test("strips embedded credentials from persisted bytes and refuses malformed URLs", () => {
    const bytes = JSON.stringify(
      writeRepositoryMetadata({
        repository: {
          ...repo,
          url: "https://user:synthetic-secret@gitlab.com/group/site?token=synthetic-token#private",
        },
      }),
    );
    expect(bytes).not.toContain("synthetic-secret");
    expect(bytes).not.toContain("synthetic-token");
    expect(JSON.parse(bytes).githubRepo.url).toBe(
      "https://gitlab.com/group/site",
    );
    expect(() =>
      writeRepositoryMetadata({ repository: { ...repo, url: "not a URL" } }),
    ).toThrow();
  });
});

describe("project repository reference on write", () => {
  const org = "org_example";
  const unlinked = {
    owner: "example",
    name: "site",
    url: "https://github.com/example/site",
  };
  const linked = { ...unlinked, repositoryId: "repo_example" };
  // Answers the one query the resolver makes: `repositories` by id and org.
  const database = (repositories: Record<string, string>) => {
    const filters: Record<string, unknown> = {};
    const query = {
      select: () => query,
      where: (column: string, _op: string, value: unknown) => {
        filters[column] = value;
        return query;
      },
      executeTakeFirst: async () => {
        const id = String(filters.id);
        return repositories[id] === filters.organization_id
          ? { id }
          : undefined;
      },
    };
    return { selectFrom: () => query } as unknown as Kysely<Database>;
  };
  const db = database({ repo_example: org, repo_foreign: "org_other" });
  const storedBytes = (metadata: Record<string, unknown> | null | undefined) =>
    JSON.parse(JSON.stringify(writeRepositoryMetadata(metadata)));

  test("stores the id in the column and not in the binding", async () => {
    const link = await resolveRepositoryLink(db, org, {
      repository: linked,
      additionalRepositories: [linked],
      marker: 1,
    });
    expect(link.repositoryId).toBe("repo_example");
    expect(storedBytes(link.metadata)).toEqual({
      githubRepo: unlinked,
      githubRepos: [linked],
      marker: 1,
    });
    expect(
      readProjectRepositoryMetadata(
        storedBytes(link.metadata),
        link.repositoryId,
      )?.repository,
    ).toEqual(linked);
  });

  test("stores no id that names a missing or foreign repository", async () => {
    for (const repositoryId of ["repo_missing", "repo_foreign", ""]) {
      const link = await resolveRepositoryLink(db, org, {
        repository: { ...unlinked, repositoryId },
      });
      expect(link.repositoryId).toBeNull();
      expect(storedBytes(link.metadata)).toEqual({ githubRepo: unlinked });
    }
  });

  test("keeps the row's reference when the binding comes back without a usable id", async () => {
    const stored = {
      metadata: JSON.stringify({ githubRepo: unlinked }),
      repositoryId: "repo_example",
    };
    for (const repository of [
      unlinked,
      { ...unlinked, url: "https://github.com/Example/Site.git" },
      { ...unlinked, repositoryId: "repo_missing" },
    ]) {
      const link = await resolveRepositoryLink(db, org, { repository }, stored);
      expect(link.repositoryId).toBe("repo_example");
      expect(link.metadata.repository).not.toHaveProperty("repositoryId");
    }
    const moved = await resolveRepositoryLink(
      db,
      org,
      { repository: { ...unlinked, url: "https://github.com/example/other" } },
      stored,
    );
    expect(moved.repositoryId).toBeNull();
  });

  test("moves an id held only by the stored binding to the column", async () => {
    const jsonOnly = (repositoryId: string) => ({
      metadata: JSON.stringify({ githubRepo: { ...unlinked, repositoryId } }),
      repositoryId: null,
    });
    const link = await resolveRepositoryLink(
      db,
      org,
      { repository: unlinked },
      jsonOnly("repo_example"),
    );
    expect(link.repositoryId).toBe("repo_example");
    expect(storedBytes(link.metadata)).toEqual({ githubRepo: unlinked });

    for (const dead of ["repo_missing", "repo_foreign"]) {
      const none = await resolveRepositoryLink(
        db,
        org,
        { repository: unlinked },
        jsonOnly(dead),
      );
      expect(none.repositoryId).toBeNull();
    }
    const elsewhere = await resolveRepositoryLink(
      db,
      org,
      { repository: { ...unlinked, url: "https://github.com/example/other" } },
      jsonOnly("repo_example"),
    );
    expect(elsewhere.repositoryId).toBeNull();
  });

  test("leaves metadata without a binding untouched", async () => {
    for (const metadata of [
      null,
      undefined,
      { marker: 1 },
      { repository: null },
    ]) {
      expect(await resolveRepositoryLink(db, org, metadata)).toEqual({
        metadata,
        repositoryId: null,
      });
    }
  });
});
