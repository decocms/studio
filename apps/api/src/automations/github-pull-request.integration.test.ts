/**
 * Real-Postgres coverage for which `github_pull_request` triggers a webhook
 * delivery reaches: the event, the repository, an active automation, and
 * only in an org that has the repository among its `repositories`.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../storage/automations";

const REPO = "acme/storefront";
const REPO_ID = "4242";

describe("findActiveGithubPullRequestTriggers (real Postgres)", () => {
  let database: StudioDatabase;
  let storage: AutomationsStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    storage = createAutomationsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  // A link through an account stores GitHub's id; one by URL alone does not.
  const linkRepo = (
    orgId: string,
    path: string,
    externalId: string | null = REPO_ID,
  ) =>
    sql`
      insert into repositories (organization_id, provider, host, path, web_url, external_id)
      values (${orgId}, 'github', 'github.com', ${path}, ${`https://github.com/${path}`}, ${externalId})
    `.execute(database.db);

  const prTrigger = async (
    orgId: string,
    opts: { eventType: string; repo: string; active?: boolean },
  ) => {
    const automation = await storage.create({
      organization_id: orgId,
      name: `${orgId} ${opts.eventType}`,
      active: opts.active ?? true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `vir_${orgId}`,
    });
    return storage.addTrigger({
      automation_id: automation.id,
      type: "github_pull_request",
      event_type: opts.eventType,
      params: JSON.stringify({ repo: opts.repo }),
    });
  };

  const find = async (repo: string, eventType: string) =>
    (
      await storage.findActiveGithubPullRequestTriggers(
        "github.com",
        repo,
        REPO_ID,
        eventType,
      )
    )
      .map((t) => t.id)
      .sort();

  it("finds the triggers on the event and repository, in orgs that link it", async () => {
    await linkRepo("org_1", REPO);
    const opened = await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    await prTrigger("org_1", {
      eventType: "github.pull_request.merged",
      repo: REPO,
    });
    await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: "acme/other",
    });

    expect(await find(REPO, "github.pull_request.opened")).toEqual([opened.id]);
    const [found] = await storage.findActiveGithubPullRequestTriggers(
      "github.com",
      REPO,
      REPO_ID,
      "github.pull_request.opened",
    );
    expect(found?.automation.organization_id).toBe("org_1");
  });

  it("matches the repository whatever its case", async () => {
    await linkRepo("org_1", "Acme/Storefront");
    const trigger = await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: "Acme/Storefront",
    });
    expect(await find(REPO, "github.pull_request.opened")).toEqual([
      trigger.id,
    ]);
  });

  it("skips an org that does not have the repository among its repositories", async () => {
    await linkRepo("org_1", REPO);
    const mine = await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    // Names the repository in its params, but never linked it.
    await prTrigger("org_123", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    expect(await find(REPO, "github.pull_request.opened")).toEqual([mine.id]);
  });

  it("skips an org that linked the repository by URL only", async () => {
    await linkRepo("org_1", REPO);
    const verified = await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    // No account, so no GitHub id: access to the repository was never shown.
    await linkRepo("org_123", REPO, null);
    await prTrigger("org_123", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    expect(await find(REPO, "github.pull_request.opened")).toEqual([
      verified.id,
    ]);
  });

  it("skips a link whose GitHub id is another repository's", async () => {
    await linkRepo("org_1", REPO, "9999");
    await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: REPO,
    });
    expect(await find(REPO, "github.pull_request.opened")).toEqual([]);
  });

  it("skips an automation that is off", async () => {
    await linkRepo("org_1", REPO);
    await prTrigger("org_1", {
      eventType: "github.pull_request.opened",
      repo: REPO,
      active: false,
    });
    expect(await find(REPO, "github.pull_request.opened")).toEqual([]);
  });

  it("refuses a github_pull_request row without its event or repository", async () => {
    const automation = await storage.create({
      organization_id: "org_1",
      name: "incomplete",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    await expect(
      storage.addTrigger({
        automation_id: automation.id,
        type: "github_pull_request",
        params: JSON.stringify({ repo: REPO }),
      }),
    ).rejects.toThrow();
  });
});
