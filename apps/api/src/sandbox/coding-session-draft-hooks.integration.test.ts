/** `branchStillInUse` against real Postgres: which chats still share a sandbox. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { branchStillInUse } from "./coding-session-draft-hooks";

const ORG = "org_csdraft_1";
const USER = "user_csdraft_1";
const OTHER_USER = "user_csdraft_2";
const PROJECT = "vmcp_csdraft_1";
const BRANCH = "dev-abc123";

describe("branchStillInUse", () => {
  let database: StudioDatabase;

  const thread = (id: string) => ({
    id,
    organization_id: ORG,
    virtual_mcp_id: PROJECT,
    branch: BRANCH,
    created_by: USER,
  });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const now = new Date().toISOString();
    await database.db
      .insertInto("organization")
      .values([{ id: ORG, name: ORG, slug: "org-csdraft-1", createdAt: now }])
      .execute();
    for (const [id, email] of [
      [USER, "one@csdraft.test"],
      [OTHER_USER, "two@csdraft.test"],
    ]) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${id}, ${email}, false, ${id}, ${now}, ${now})
      `.execute(database.db);
    }
    const row = (
      id: string,
      over: Partial<{
        branch: string;
        created_by: string;
        virtual_mcp_id: string;
        hidden: boolean | null;
      }> = {},
    ) => ({
      id,
      organization_id: ORG,
      created_by: USER,
      title: id,
      status: "completed" as const,
      virtual_mcp_id: PROJECT,
      branch: BRANCH,
      hidden: null,
      created_at: now,
      updated_at: now,
      ...over,
    });
    await database.db
      .insertInto("threads")
      .values([
        row("thr_alone"),
        row("thr_pair_a", { branch: "dev-pair" }),
        row("thr_pair_b", { branch: "dev-pair", hidden: false }),
        row("thr_archived_a", { branch: "dev-archived" }),
        row("thr_archived_b", { branch: "dev-archived", hidden: true }),
        row("thr_teammate_a", { branch: "dev-teammate" }),
        row("thr_teammate_b", {
          branch: "dev-teammate",
          created_by: OTHER_USER,
        }),
        row("thr_project_a", { branch: "dev-project" }),
        row("thr_project_b", {
          branch: "dev-project",
          virtual_mcp_id: "vmcp_csdraft_2",
        }),
      ])
      .execute();
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("a chat alone on its branch frees it", async () => {
    expect(await branchStillInUse(database, thread("thr_alone"))).toBe(false);
  });

  it("another open chat of the same person keeps it", async () => {
    expect(
      await branchStillInUse(database, {
        ...thread("thr_pair_a"),
        branch: "dev-pair",
      }),
    ).toBe(true);
  });

  it("an archived chat, a teammate's or another project's does not", async () => {
    for (const [id, branch] of [
      ["thr_archived_a", "dev-archived"],
      ["thr_teammate_a", "dev-teammate"],
      ["thr_project_a", "dev-project"],
    ] as const) {
      expect(await branchStillInUse(database, { ...thread(id), branch })).toBe(
        false,
      );
    }
  });

  it("no branch, nothing to share", async () => {
    expect(
      await branchStillInUse(database, {
        ...thread("thr_alone"),
        branch: null,
      }),
    ).toBe(false);
  });
});
