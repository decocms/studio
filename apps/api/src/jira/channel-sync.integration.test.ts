/**
 * The Jira channel's bulk reads against real Postgres, with Jira faked at
 * its HTTP boundary: a board's backfill, the reconciliation sweep, the
 * delete sweep, and attachment files copied into the org's `home` volume.
 * The backfill's workflow runs with its steps called in place and its
 * sleeps recorded (`JiraSyncIO`).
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
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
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
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import { channelOrgFs } from "../tools/channels/channel-org-fs";
import { MEDIA_MAX_BYTES, MEDIA_VOLUME } from "../tools/channels/hub-media";
import { ingestInBatches, loadBoards, planJiraIssue } from "./channel-ingest";
import { backfillJql, sweepJiraDeletes, syncBoardPage } from "./channel-sync";
import { jiraChannelJob } from "./dbos-jira-channel";
import { runJiraBackfill, sweepJiraChannel } from "./dbos-jira-channel-sync";
import fixture from "./fixtures/channel-issue.json";

/** What a webhook delivery about an issue writes: the issue re-read whole,
 *  stored in place. */
async function rereadIssue(
  rt: Parameters<typeof jiraChannelJob>[0],
  integrationId: string,
  issueId: string,
  opts: { media?: boolean } = {},
): Promise<{ on: number; removed: number }> {
  const job = await jiraChannelJob(rt, integrationId, opts);
  if ("skipped" in job) throw new Error(job.skipped);
  const plan = await planJiraIssue(job.deps, job.target, issueId);
  await ingestInBatches(job.deps, job.target, plan.events);
  return { on: plan.on.length, removed: plan.removed.length };
}

const ORG = "org_1";
const KEY = "0".repeat(64);
const SITE = "https://example.atlassian.net";
const SCOPE = 'project = "EX"';
const SPRINT_FIELD = "customfield_10020";
const PNG = new Uint8Array(1234).fill(7);

type Json = Record<string, unknown>;

/** An issue as a search returns it: no `schema`, its comments embedded. */
function searched(
  id: string,
  key: string,
  over: { summary?: string; attachment?: unknown[]; comment?: Json } = {},
): Json {
  const { schema: _schema, ...issue } = fixture.issue as Json & {
    schema?: unknown;
  };
  return {
    ...issue,
    id,
    key,
    fields: {
      ...fixture.issue.fields,
      summary: over.summary ?? `Issue ${key}`,
      attachment: over.attachment ?? [],
      comment: over.comment ?? { comments: [], total: 0 },
    },
  };
}

const commentOf = (id: string, text: string) => ({
  id,
  author: { accountId: "acc-bea", displayName: "Bea Lima" },
  body: {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  },
  created: "2026-11-02T10:00:00.000-0300",
});

const B_COMMENTS = [
  commentOf("50001", "one"),
  commentOf("50002", "two"),
  commentOf("50003", "three"),
];

const attachmentOf = (
  id: string,
  filename: string,
  size: number,
  mimeType: string,
) => ({
  id,
  filename,
  author: { accountId: "acc-bea", displayName: "Bea Lima" },
  created: "2026-11-02T09:05:00.000-0300",
  size,
  mimeType,
  content: `${SITE}/rest/api/3/attachment/content/${id}`,
});

function fakeJira() {
  const state = {
    issueA: searched("10001", "EX-1", {
      summary: fixture.issue.fields.summary,
      attachment: fixture.issue.fields.attachment,
      comment: { comments: fixture.comments, total: fixture.comments.length },
    }),
    issueB: searched("10002", "EX-2", {
      comment: { comments: B_COMMENTS.slice(0, 1), total: 3 },
    }),
    issueC: searched("10003", "EX-3", {
      attachment: [
        attachmentOf(
          "20003",
          "dump.zip",
          MEDIA_MAX_BYTES + 1,
          "application/zip",
        ),
        attachmentOf("20004", "diagram.svg", 900, "image/svg+xml"),
      ],
    }),
    /** The next request for the backfill's second page answers 429. */
    limitOnce: false,
    sweep: [] as Json[],
    scopeIds: ["10001", "10002", "10003"],
    idsEndless: false,
  };
  const calls: string[] = [];
  const downloads: string[] = [];
  const handle = (url: URL, init?: RequestInit): unknown => {
    const path = url.pathname;
    const board = path.match(/^\/rest\/agile\/1\.0\/board\/42(\/.*)?$/);
    if (board) {
      if (board[1] === "/configuration") {
        return {
          filter: { id: "77" },
          columnConfig: {
            columns: [{ name: "To Do", statuses: [{ id: "10000" }] }],
          },
        };
      }
      if (board[1] === "/project")
        return { values: [{ key: "EX" }], isLast: true };
      return {
        name: "Board 42",
        type: "scrum",
        location: { projectKey: "EX" },
      };
    }
    if (path === "/rest/api/3/filter/77")
      return { jql: `${SCOPE} ORDER BY Rank ASC` };
    if (path === "/rest/api/3/field") {
      return [
        { id: "summary", schema: { type: "string" } },
        {
          id: SPRINT_FIELD,
          schema: { custom: "com.pyxis.greenhopper.jira:gh-sprint" },
        },
      ];
    }
    if (path === "/rest/api/3/search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      const token = url.searchParams.get("nextPageToken");
      if (url.searchParams.get("fields") === "id") {
        return {
          issues: state.scopeIds.map((id) => ({ id })),
          ...(state.idsEndless ? { nextPageToken: "more" } : {}),
        };
      }
      const single = jql.match(/AND \(id = (\d+)\)$/)?.[1];
      if (single) {
        return {
          issues: state.scopeIds.includes(single) ? [{ id: single }] : [],
        };
      }
      if (jql.includes("updated >= -")) {
        if (!token) {
          return {
            issues: [state.issueA, state.issueB],
            nextPageToken: "page-2",
          };
        }
        if (state.limitOnce) {
          state.limitOnce = false;
          return new Response("Rate limited", {
            status: 429,
            headers: {
              "Retry-After": "30",
              "RateLimit-Reason": "jira-burst-based",
            },
          });
        }
        return { issues: [state.issueC] };
      }
      if (jql.includes('updated >= "-')) return { issues: state.sweep };
      return new Response(`unexpected jql: ${jql}`, { status: 400 });
    }
    if (path === "/rest/api/3/changelog/bulkfetch") {
      const body = JSON.parse(String(init?.body)) as {
        issueIdsOrKeys: string[];
      };
      return {
        issueChangeLogs: body.issueIdsOrKeys.includes("10001")
          ? [
              {
                issueId: "10001",
                changeHistories: fixture.changelog.map((h) => ({
                  ...h,
                  id: Number(h.id),
                  created: Date.parse(
                    h.created.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"),
                  ),
                })),
              },
            ]
          : [],
      };
    }
    if (path === "/rest/api/3/issue/10002/comment") {
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      return { comments: B_COMMENTS.slice(startAt, startAt + 2), total: 3 };
    }
    if (path === "/rest/api/3/issue/10001") {
      return {
        ...fixture.issue,
        fields: {
          ...fixture.issue.fields,
          comment: {
            comments: fixture.comments,
            total: fixture.comments.length,
          },
        },
        changelog: {
          histories: fixture.changelog,
          total: fixture.changelog.length,
        },
      };
    }
    const content = path.match(
      /^\/rest\/api\/3\/attachment\/content\/(\d+)$/,
    )?.[1];
    if (content) {
      downloads.push(content);
      return content === "20001"
        ? new Response(PNG, { headers: { "content-type": "image/png" } })
        : new Response("gone", { status: 404 });
    }
    return new Response(`not stubbed: ${path}`, { status: 404 });
  };
  const fetchMock = mock(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const out = handle(url, init);
    return out instanceof Response ? out : Response.json(out);
  });
  return { state, calls, downloads, fetchMock };
}

describe("Jira channel bulk reads (real Postgres)", () => {
  let database: StudioDatabase;
  let jira: ReturnType<typeof fakeJira>;
  let integrationId: string;
  let connectionId: string;
  let sleeps: number[];
  const originalFetch = globalThis.fetch;

  const rt = () => ({ db: database.db, encryptionKey: KEY });
  const io = {
    runStep: <T>(_name: string, fn: () => Promise<T>) => fn(),
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
  const backfill = (opts: { media?: boolean } = { media: false }) =>
    runJiraBackfill(
      rt(),
      { integrationId, conversationId: "board:42", days: 90 },
      io,
      opts,
    );

  /** The board's stored messages, `<id>` or `<id> (deleted)`. */
  const messages = async () => {
    const rows = await database.db
      .selectFrom("channels.messages")
      .select(["external_id", "deleted_at"])
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", "board:42")
      .orderBy("external_id")
      .execute();
    return rows.map(
      (r) => `${r.external_id}${r.deleted_at ? " (deleted)" : ""}`,
    );
  };

  const message = (id: string) =>
    database.db
      .selectFrom("channels.messages")
      .selectAll()
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", "board:42")
      .where("external_id", "=", id)
      .executeTakeFirstOrThrow();

  const boardRaw = async () =>
    (
      await database.db
        .selectFrom("channels.conversations")
        .select("raw")
        .where("connection_id", "=", connectionId)
        .where("external_id", "=", "board:42")
        .executeTakeFirstOrThrow()
    ).raw as Json & { cursor?: Json };

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const integration = await new JiraIntegrationStorage(
      database.db,
      new CredentialVault(KEY),
    ).connectSite({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      externalId: "example.atlassian.net",
      createdBy: "user_1",
    });
    integrationId = integration.id;
    connectionId = integration.connectionId ?? "";
    await new ChannelsStorage(database.db).ensureConversation(
      ORG,
      connectionId,
      { id: "board:42", kind: "unknown", title: "Board 42" },
    );
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });
    jira = fakeJira();
    sleeps = [];
    globalThis.fetch = jira.fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
    // Where the dev object storage behind `channelOrgFs` wrote the files.
    await rm(join("./data/assets", ORG), { recursive: true, force: true });
  });

  describe("the backfill", () => {
    it("reads every page, comments past the embedded ones, and waits out a 429", async () => {
      jira.state.limitOnce = true;
      const outcome = await backfill();
      expect(outcome).toEqual({
        status: "page",
        nextPageToken: null,
        issues: 3,
        sprintFieldId: SPRINT_FIELD,
      });
      // The 429 asked for 30 s: more than the in-place retries wait.
      expect(sleeps).toEqual([30_000]);
      expect(await messages()).toEqual([
        "attachment:20001",
        "attachment:20003",
        "attachment:20004",
        "change:30001",
        "comment:40001",
        "comment:40002",
        "comment:50001",
        "comment:50002",
        "comment:50003",
        "issue:10001",
        "issue:10002",
        "issue:10003",
      ]);
      const searches = jira.calls.filter((c) =>
        c.startsWith("/rest/api/3/search/jql"),
      );
      const first = new URL(`http://x${searches[0]}`).searchParams;
      expect(first.get("jql")).toBe(backfillJql(SCOPE, 90));
      expect(first.get("fields")?.split(",")).toContain(SPRINT_FIELD);
      // The sprint field the search named reaches the thread's root.
      expect((await message("issue:10001")).raw).toMatchObject({
        sprint: { id: 7, name: "Sprint 7", state: "active" },
        key: "EX-1",
      });
      const raw = await boardRaw();
      expect(raw.cursor).toEqual({
        at: expect.any(String),
        backfill: {
          days: 90,
          startedAt: raw.cursor?.at,
          finishedAt: expect.any(String),
          issues: 3,
        },
      });
      // The board's scope stayed cached beside the cursor.
      expect(raw.scopeJql).toBe(SCOPE);
    });

    it("writes what the webhook would: a re-read of an issue changes nothing", async () => {
      await backfill();
      const before = await messages();
      const outcome = await rereadIssue(rt(), integrationId, "10001", {
        media: false,
      });
      expect(outcome).toEqual({ on: 1, removed: 0 });
      expect(await messages()).toEqual(before);
    });

    it("leaves alone an issue whose thread was written after the page was read", async () => {
      await backfill();
      jira.state.issueA = searched("10001", "EX-1", { summary: "Stale read" });
      const job = await jiraChannelJob(rt(), integrationId, { media: false });
      if ("skipped" in job) throw new Error(job.skipped);
      const deps = {
        ...job.deps,
        channels: job.channels,
        now: () => new Date(Date.now() - 60 * 60 * 1000),
      };
      const { boards } = await loadBoards(deps, job.target, new Date());
      const page = await syncBoardPage(deps, job.target, boards[0]!, {
        jql: backfillJql(SCOPE, 90),
        sprintFieldId: SPRINT_FIELD,
      });
      expect(page).toMatchObject({ read: 2, written: 0, skipped: 2 });
      expect((await message("issue:10001")).text).toContain(
        fixture.issue.fields.summary,
      );
    });
  });

  describe("the reconciliation sweep", () => {
    it("picks up an update past the board's cursor, and the overlap writes nothing twice", async () => {
      // A cursor 30 minutes old, on a board whose scope is read already.
      await backfill();
      const cursorAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      await sql`
        UPDATE channels.conversations
        SET raw = jsonb_set(raw, '{cursor}', ${JSON.stringify({ at: cursorAt })}::jsonb)
        WHERE connection_id = ${connectionId} AND external_id = 'board:42'
      `.execute(database.db);
      const before = await messages();
      jira.state.sweep = [
        searched("10002", "EX-2", {
          summary: "Renamed",
          comment: { comments: B_COMMENTS.slice(0, 1), total: 3 },
        }),
      ];
      jira.calls.length = 0;

      expect(
        await sweepJiraChannel(rt(), integrationId, { media: false }),
      ).toEqual({
        integrationId,
        written: 1,
      });
      const jql = jira.calls
        .map((c) => new URL(`http://x${c}`).searchParams.get("jql") ?? "")
        .find((q) => q.includes('updated >= "-'));
      // 30 minutes since the cursor, plus the 10-minute overlap.
      expect(jql).toMatch(
        /^\(project = "EX"\) AND updated >= "-4[01]m" ORDER BY updated ASC$/,
      );
      expect((await message("issue:10002")).text).toContain("Renamed");
      const at = String((await boardRaw()).cursor?.at);
      expect(at > cursorAt).toBe(true);
      const connection = await database.db
        .selectFrom("channels.connections")
        .select(["source_synced_at", "source_cursor_at", "source_error"])
        .where("id", "=", connectionId)
        .executeTakeFirstOrThrow();
      expect(connection.source_synced_at).not.toBeNull();
      expect(connection.source_cursor_at?.toISOString()).toBe(at);
      expect(connection.source_error).toBeNull();

      // The next tick reads the same issue again in its overlap.
      jira.calls.length = 0;
      await sweepJiraChannel(rt(), integrationId, { media: false });
      const again = jira.calls
        .map((c) => new URL(`http://x${c}`).searchParams.get("jql") ?? "")
        .find((q) => q.includes('updated >= "-'));
      expect(again).toMatch(/updated >= "-1[01]m"/);
      expect(await messages()).toEqual(before);
    });
  });

  describe("the delete sweep", () => {
    const sweep = async (now: Date) => {
      const job = await jiraChannelJob(rt(), integrationId, { media: false });
      if ("skipped" in job) throw new Error(job.skipped);
      return sweepJiraDeletes(
        { ...job.deps, channels: job.channels, now: () => now },
        job.target,
      );
    };
    const later = () => new Date(Date.now() + 2 * 60 * 60 * 1000);

    it("deletes the thread of an issue the board's scope no longer returns", async () => {
      await backfill();
      jira.state.scopeIds = ["10001", "10003"];
      expect(await sweep(later())).toMatchObject({
        removed: 1,
        stoppedEarly: [],
      });
      const rows = await messages();
      expect(rows.filter((r) => r.includes("deleted")).sort()).toEqual([
        "comment:50001 (deleted)",
        "comment:50002 (deleted)",
        "comment:50003 (deleted)",
        "issue:10002 (deleted)",
      ]);
      expect(rows).toContain("issue:10001");
      expect(rows).toContain("issue:10003");
    });

    it("keeps a thread written in the last hour: Jira's index may lag", async () => {
      await backfill();
      jira.state.scopeIds = [];
      expect(await sweep(new Date())).toMatchObject({ removed: 0 });
      expect((await messages()).some((r) => r.includes("deleted"))).toBe(false);
    });

    it("removes nothing from a board whose ids it couldn't read to the end", async () => {
      await backfill();
      jira.state.scopeIds = [];
      jira.state.idsEndless = true;
      expect(await sweep(later())).toMatchObject({
        removed: 0,
        stoppedEarly: ["board:42"],
      });
      expect((await messages()).some((r) => r.includes("deleted"))).toBe(false);
    });
  });

  describe("attachment files", () => {
    const attachmentsOf = async (id: string) =>
      (await message(id)).attachments as Array<Json & { media?: Json }>;

    it("copies a file under the limit; leaves one over it, or a page, at the source", async () => {
      await backfill({ media: true });
      const [png] = await attachmentsOf("attachment:20001");
      const path = String(png?.path);
      expect(png).toMatchObject({
        name: "screen.png",
        path: expect.stringMatching(/^channels\/media\/jira\/.+\/screen\.png$/),
        media: {
          status: "copied",
          conversation_id: "board:42",
          message_id: "attachment:20001",
        },
      });
      const bytes = await channelOrgFs(database.db, ORG).read(
        MEDIA_VOLUME,
        path,
      );
      expect(bytes).toEqual(PNG);
      const [zip] = await attachmentsOf("attachment:20003");
      expect(zip).toMatchObject({
        url: `${SITE}/rest/api/3/attachment/content/20003`,
        media: { status: "at_source" },
      });
      expect(zip?.path).toBeUndefined();
      const [svg] = await attachmentsOf("attachment:20004");
      expect(svg).toMatchObject({ media: { status: "at_source" } });
      expect(svg?.path).toBeUndefined();
      // Only the one that fits was downloaded.
      expect(jira.downloads).toEqual(["20001"]);
    });

    it("a re-read of the issue keeps the copy and its path, without downloading again", async () => {
      await backfill({ media: true });
      const [copied] = await attachmentsOf("attachment:20001");
      await rereadIssue(rt(), integrationId, "10001");
      expect(await attachmentsOf("attachment:20001")).toEqual([copied!]);
      expect(jira.downloads).toEqual(["20001"]);
    });
  });
});
