/**
 * A Jira issue into its site's channel connection, against real Postgres,
 * with Jira faked at its HTTP boundary: which board conversations get the
 * issue's thread, which lose it, and what a delete takes away.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { invalidateOrgNoticeCache } from "../core/org-notice-gate";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ChannelsStorage } from "../storage/channels";
import { JiraIntegrationStorage } from "../storage/jira-integrations";
import { OrganizationNoticeStorage } from "../storage/organization-notices";
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import {
  ingestInBatches,
  ingestJiraIssue,
  planJiraIssue,
  planJiraIssueDelete,
  planJiraMessageDelete,
} from "./channel-ingest";
import { JiraClient, jiraRetryDelayMs } from "./client";
import { jiraChannelJob, type parseChannelWebhook } from "./dbos-jira-channel";
import fixture from "./fixtures/channel-issue.json";

type JiraChannelEvent = NonNullable<ReturnType<typeof parseChannelWebhook>>;

/** One delivery's outcome in place, as the `channelEvent` run would leave it. */
type JiraChannelOutcome =
  | { status: "done"; on: number; removed: number; errors: string[] }
  | { status: "skipped"; reason: string }
  | { status: "retry"; delayMs: number; error: string }
  | { status: "error"; error: string };

/** A delivery's channel work in one call: its plan, stored in place. */
async function runJiraChannelEvent(
  rt: Parameters<typeof jiraChannelJob>[0],
  integrationId: string,
  event: JiraChannelEvent,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraChannelOutcome> {
  try {
    const job = await jiraChannelJob(rt, integrationId, opts);
    if ("skipped" in job) return { status: "skipped", reason: job.skipped };
    const { deps, target } = job;
    const plan =
      event.kind === "issue"
        ? await planJiraIssue(deps, target, event.issueId)
        : {
            ...(event.kind === "issue_deleted"
              ? await planJiraIssueDelete(deps, target, event.issueId)
              : await planJiraMessageDelete(deps, target, event.messageId)),
            on: [],
            errors: [],
            people: false,
          };
    await ingestInBatches(deps, target, plan.events);
    if (plan.people) await deps.afterPeople?.();
    return {
      status: "done",
      on: plan.on.length,
      removed: plan.removed.length,
      errors: plan.errors,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const delayMs = jiraRetryDelayMs(err);
    return delayMs === null
      ? { status: "error", error }
      : { status: "retry", delayMs, error };
  }
}

const ORG = "org_1";
const KEY = "0".repeat(64);
const SITE = "https://example.atlassian.net";

/** Each board's filter; an issue is on it while `onBoards` says so. */
const FILTERS: Record<string, { id: string; jql: string; type: string }> = {
  "42": { id: "77", jql: 'project = "EX"', type: "scrum" },
  "43": { id: "78", jql: 'project = "EX" AND labels = "ops"', type: "kanban" },
};

function fakeJira() {
  const state = {
    onBoards: new Set(["42", "43"]),
    deleted: false,
    unreadableFilter: null as string | null,
    comments: structuredClone(fixture.comments) as unknown[],
    /** The credential's own account, as `/myself` answers. */
    me: "acc-ana",
  };
  const calls: string[] = [];
  const handle = (url: URL): unknown => {
    const path = url.pathname;
    const board = path.match(/^\/rest\/agile\/1\.0\/board\/(\d+)(\/.*)?$/);
    if (board?.[1] && FILTERS[board[1]]) {
      const filter = FILTERS[board[1]]!;
      if (board[2] === "/configuration") {
        return {
          filter: { id: filter.id },
          columnConfig: {
            columns: [{ name: "To Do", statuses: [{ id: "10000" }] }],
          },
        };
      }
      if (board[2] === "/project") {
        return { values: [{ key: "EX" }], isLast: true };
      }
      return {
        name: `Board ${board[1]}`,
        type: filter.type,
        location: { projectKey: "EX" },
      };
    }
    const filter = path.match(/^\/rest\/api\/3\/filter\/(\d+)$/)?.[1];
    if (filter) {
      if (filter === state.unreadableFilter) {
        return new Response("no", { status: 403 });
      }
      const entry = Object.values(FILTERS).find((f) => f.id === filter);
      return { jql: `${entry?.jql} ORDER BY Rank ASC` };
    }
    if (path === "/rest/api/3/myself") {
      return { accountId: state.me, displayName: "Me" };
    }
    if (path === "/rest/api/3/search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      const [boardId] =
        Object.entries(FILTERS)
          .filter(([, f]) => jql.startsWith(`(${f.jql})`))
          .map(([id]) => id) ?? [];
      const on =
        jql.endsWith("AND (id = 10001)") &&
        boardId !== undefined &&
        state.onBoards.has(boardId);
      return { issues: on ? [{ id: "10001" }] : [] };
    }
    if (path === "/rest/api/3/issue/10001") {
      if (state.deleted) {
        return new Response("Issue does not exist", { status: 404 });
      }
      return {
        ...fixture.issue,
        fields: {
          ...fixture.issue.fields,
          comment: { comments: state.comments, total: state.comments.length },
        },
        changelog: {
          histories: fixture.changelog,
          total: fixture.changelog.length,
        },
      };
    }
    return new Response(`not stubbed: ${path}`, { status: 404 });
  };
  const fetchMock = mock(async (input: unknown) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const out = handle(url);
    return out instanceof Response ? out : Response.json(out);
  });
  return { state, calls, fetchMock };
}

describe("Jira issue → channel (real Postgres)", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let jira: ReturnType<typeof fakeJira>;
  let integrationId: string;
  let connectionId: string;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    const integration = await new JiraIntegrationStorage(
      database.db,
      new CredentialVault(KEY),
    ).connectSite({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      externalId: "acc-bot",
      createdBy: "user_1",
    });
    integrationId = integration.id;
    connectionId = integration.connectionId ?? "";
    await channels.ensureConversation(ORG, connectionId, {
      id: "board:42",
      kind: "unknown",
      title: "Board 42",
    });
    await channels.ensureConversation(ORG, connectionId, {
      id: "board:43",
      kind: "unknown",
    });
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });
    jira = fakeJira();
    globalThis.fetch = jira.fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const run = (
    event: Parameters<typeof runJiraChannelEvent>[2] = {
      kind: "issue",
      issueId: "10001",
    },
  ) =>
    runJiraChannelEvent(
      { db: database.db, encryptionKey: KEY },
      integrationId,
      event,
    );

  /** Every stored message of the issue's threads, per board. */
  const threads = async () => {
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["conversation_id", "external_id", "deleted_at"])
      .where("connection_id", "=", connectionId)
      .where("thread_id", "=", "issue:10001")
      .orderBy("conversation_id")
      .orderBy("external_id")
      .execute();
    const out: Record<string, string[]> = {};
    for (const row of rows) {
      const list = (out[row.conversation_id] ??= []);
      list.push(`${row.external_id}${row.deleted_at ? " (deleted)" : ""}`);
    }
    return out;
  };

  const ISSUE_MESSAGES = [
    "attachment:20001",
    "change:30001",
    "comment:40001",
    "comment:40002",
    "issue:10001",
  ];
  const deleted = (ids: string[]) => ids.map((id) => `${id} (deleted)`);

  it("gives an issue on two boards a thread in each", async () => {
    expect(await run()).toEqual({
      status: "done",
      on: 2,
      removed: 0,
      errors: [],
    });
    expect(await threads()).toEqual({
      "board:42": ISSUE_MESSAGES,
      "board:43": ISSUE_MESSAGES,
    });
    const boards = await database.db
      .selectFrom("channels.conversations")
      .select(["external_id", "kind", "title", "space", "raw"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();
    expect(boards).toEqual([
      expect.objectContaining({
        external_id: "board:42",
        kind: "scrum",
        title: "Board 42",
        space: "EX",
        raw: expect.objectContaining({
          scopeJql: 'project = "EX"',
          projectKeys: ["EX"],
        }),
      }),
      expect.objectContaining({ external_id: "board:43", kind: "kanban" }),
    ]);
    const labels = await database.db
      .selectFrom("channels.conversation_labels as l")
      .innerJoin("channels.label_values as v", "v.id", "l.label_value_id")
      .innerJoin("channels.label_keys as k", "k.id", "v.key_id")
      .select(["k.key", "v.value"])
      .where("l.connection_id", "=", connectionId)
      .where("l.conversation_id", "=", "board:42")
      .orderBy("k.key")
      .execute();
    expect(labels).toEqual([
      { key: "jira_project", value: "EX" },
      { key: "jira_site", value: "example.atlassian.net" },
    ]);
    const people = await database.db
      .selectFrom("channels.people")
      .select("external_id")
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();
    expect(people.map((p) => p.external_id)).toEqual([
      "acc-ana",
      "acc-bea",
      "acc-bot",
      "acc-cid",
    ]);
  });

  it("addresses a comment that mentions the connection's account, read once from Jira when external_id names the site", async () => {
    // A connection an earlier release made.
    await database.db
      .updateTable("channels.connections")
      .set({ external_id: new URL(SITE).host })
      .where("id", "=", connectionId)
      .execute();
    const addressed = () =>
      database.db
        .selectFrom("channels.messages")
        .select(["conversation_id", "external_id", "addressed_connection_id"])
        .where("connection_id", "=", connectionId)
        .where("addressed", "=", true)
        .orderBy("conversation_id")
        .execute();
    // Comment 40001 mentions acc-ana, the credential's account here.
    expect((await run()).status).toBe("done");
    expect(
      (await channels.connectionAccounts(ORG, [connectionId])).get(connectionId)
        ?.externalId,
    ).toBe("acc-ana");
    expect(await addressed()).toEqual(
      ["board:42", "board:43"].map((conversation_id) => ({
        conversation_id,
        external_id: "comment:40001",
        addressed_connection_id: connectionId,
      })),
    );
    expect(jira.calls.filter((c) => c === "/rest/api/3/myself")).toHaveLength(
      1,
    );
    // Recorded: not asked again.
    await run();
    expect(jira.calls.filter((c) => c === "/rest/api/3/myself")).toHaveLength(
      1,
    );
  });

  it("addresses no comment that doesn't mention the connection's account", async () => {
    expect((await run()).status).toBe("done");
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["external_id", "addressed"])
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", "board:42")
      .where("kind", "=", "comment")
      .orderBy("external_id")
      .execute();
    expect(rows).toEqual([
      { external_id: "comment:40001", addressed: false },
      { external_id: "comment:40002", addressed: false },
    ]);
    expect(jira.calls).not.toContain("/rest/api/3/myself");
  });

  it("reads a board's scope again only once its cache is an hour old", async () => {
    const configReads = () =>
      jira.calls.filter((c) => c.endsWith("/configuration")).length;
    await run();
    expect(configReads()).toBe(2);
    await run();
    expect(configReads()).toBe(2);
    const deps = {
      channels,
      db: database.db,
      client: new JiraClient(SITE, "bot@example.com", "token"),
      now: () => new Date(Date.now() + 61 * 60 * 1000),
    };
    await ingestJiraIssue(
      deps,
      {
        organizationId: ORG,
        connectionId,
        siteUrl: SITE,
        credentialSavedAt: new Date().toISOString(),
      },
      "10001",
    );
    expect(configReads()).toBe(4);
  });

  it("removes the thread from a board the issue left, only there, and restores it when it comes back", async () => {
    await run();
    jira.state.onBoards.delete("43");
    expect(await run()).toMatchObject({ on: 1, removed: 1 });
    expect(await threads()).toEqual({
      "board:42": ISSUE_MESSAGES,
      "board:43": deleted(ISSUE_MESSAGES),
    });
    jira.state.onBoards.add("43");
    expect(await run()).toMatchObject({ on: 2, removed: 0 });
    expect(await threads()).toEqual({
      "board:42": ISSUE_MESSAGES,
      "board:43": ISSUE_MESSAGES,
    });
  });

  it("deletes a deleted issue's threads in every board", async () => {
    await run();
    jira.state.deleted = true;
    expect(await run()).toMatchObject({ removed: 2 });
    expect(await threads()).toEqual({
      "board:42": deleted(ISSUE_MESSAGES),
      "board:43": deleted(ISSUE_MESSAGES),
    });
    // The webhook's own event for it does the same, without reading Jira.
    jira.state.deleted = false;
    await run();
    expect(await run({ kind: "issue_deleted", issueId: "10001" })).toEqual({
      status: "done",
      on: 0,
      removed: 2,
      errors: [],
    });
    expect(await threads()).toEqual({
      "board:42": deleted(ISSUE_MESSAGES),
      "board:43": deleted(ISSUE_MESSAGES),
    });
  });

  it("deletes a deleted comment where it is, and drops it on the next read too", async () => {
    await run();
    const dropComment = (id: string) => {
      jira.state.comments = jira.state.comments.filter(
        (c) => (c as { id: string }).id !== id,
      );
    };
    dropComment("40002");
    expect(
      await run({
        kind: "message_deleted",
        messageId: "comment:40002",
        issueId: "10001",
      }),
    ).toMatchObject({ removed: 2 });
    const without = ISSUE_MESSAGES.map((id) =>
      id === "comment:40002" ? `${id} (deleted)` : id,
    );
    expect(await threads()).toEqual({
      "board:42": without,
      "board:43": without,
    });
    // Missed the webhook: the next read finds it gone from Jira.
    dropComment("40001");
    await run();
    const both = without.map((id) =>
      id === "comment:40001" ? `${id} (deleted)` : id,
    );
    expect(await threads()).toEqual({ "board:42": both, "board:43": both });
  });

  it("leaves a board whose filter it can't read as it is", async () => {
    await run();
    // The cache is stale, the filter now unreadable, and the issue off the
    // board: guessing a scope would delete the thread.
    await database.db
      .updateTable("channels.conversations")
      .set({ raw: null })
      .where("connection_id", "=", connectionId)
      .execute();
    jira.state.unreadableFilter = "78";
    jira.state.onBoards.delete("43");
    const outcome = await run();
    expect(outcome).toMatchObject({ status: "done", on: 1, removed: 0 });
    expect(outcome.status === "done" && outcome.errors).toEqual([
      expect.stringContaining("board:43: Jira board 43 is driven by filter 78"),
    ]);
    expect(await threads()).toEqual({
      "board:42": ISSUE_MESSAGES,
      "board:43": ISSUE_MESSAGES,
    });
  });

  it("ingests nothing for an org without channels on", async () => {
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: false },
    });
    expect(await run()).toEqual({
      status: "skipped",
      reason: "channels not enabled",
    });
    expect(await threads()).toEqual({});
    expect(jira.calls).toEqual([]);
  });

  it("writes nothing for a blocked org, as a worker's post isn't taken", async () => {
    await new OrganizationNoticeStorage(database.db).setActive({
      organizationId: ORG,
      notice: { severity: "block", title: "Blocked", message: "Blocked" },
      by: "user_1",
    });
    invalidateOrgNoticeCache(ORG);
    try {
      expect(await run()).toEqual({
        status: "error",
        error: "The organization is blocked: nothing is ingested.",
      });
      expect(await threads()).toEqual({});
    } finally {
      invalidateOrgNoticeCache(ORG);
    }
  });
});
