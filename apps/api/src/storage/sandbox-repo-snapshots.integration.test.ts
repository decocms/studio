import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { KyselyRepoSnapshotStore } from "./sandbox-repo-snapshots";

describe("KyselyRepoSnapshotStore", () => {
  let database: StudioDatabase;
  let store: KyselyRepoSnapshotStore;
  const orgId = "org_repo_snapshots_a";
  const otherOrg = "org_repo_snapshots_b";
  const repoUrl = "https://github.com/example/site";
  const at = (
    org: string,
    url = repoUrl,
    installCommand: string | null = null,
  ) => ({ orgId: org, repoUrl: url, installCommand });
  const pointer = {
    baseSnapshot: "studio-sandbox-base1",
    slug: "studio-repo-one",
    head: "a".repeat(40),
    lockfileHash: "0123456789abcdef",
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    store = new KyselyRepoSnapshotStore(database.db);
    const now = new Date().toISOString();
    for (const id of [orgId, otherOrg]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${id}, ${id}, ${id}, ${now})
      `.execute(database.db);
    }
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  test("the last put wins, per organization and repository", async () => {
    expect(await store.get(at(orgId))).toBeNull();
    await store.put(at(orgId), pointer);
    const next = {
      ...pointer,
      slug: "studio-repo-two",
      head: "b".repeat(40),
      lockfileHash: null,
    };
    await store.put(at(orgId), next);
    expect(await store.get(at(orgId))).toEqual(next);
    expect(await store.get(at(otherOrg))).toBeNull();
    expect(await store.get(at(orgId, `${repoUrl}-other`))).toBeNull();
  });

  test("an install override has its own pointer", async () => {
    const filtered = at(orgId, repoUrl, "bun install --filter web");
    const own = { ...pointer, slug: "studio-repo-filtered" };
    const before = await store.get(at(orgId));
    expect(await store.get(filtered)).toBeNull();
    await store.put(filtered, own);
    expect(await store.get(filtered)).toEqual(own);
    expect(await store.get(at(orgId))).toEqual(before);
    await store.forget(filtered, own.slug);
    expect(await store.get(filtered)).toBeNull();
    expect(await store.get(at(orgId))).toEqual(before);
  });

  test("forget drops the pointer only while it names that snapshot", async () => {
    await store.put(at(otherOrg), pointer);
    await store.forget(at(otherOrg), "studio-repo-older");
    expect(await store.get(at(otherOrg))).toEqual(pointer);
    await store.forget(at(otherOrg), pointer.slug);
    expect(await store.get(at(otherOrg))).toBeNull();
  });

  test("rows go away with their organization", async () => {
    await store.put(at(otherOrg), pointer);
    await sql`DELETE FROM "organization" WHERE id = ${otherOrg}`.execute(
      database.db,
    );
    expect(await store.get(at(otherOrg))).toBeNull();
  });
});
