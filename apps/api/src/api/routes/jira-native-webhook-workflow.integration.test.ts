/**
 * Jira's webhook on the native channel route and `channelEventWorkflow`,
 * against real Postgres and a real DBOS executor, with Jira faked at its
 * HTTP boundary: a signed delivery is recorded as a run named by its body,
 * whose steps start a status change's settle wait, re-read the issue into
 * the board's conversation (keeping `restore`) and offer what is new. A
 * status change an `issue_transitioned` trigger answers is claimed once the
 * issue settles, on a connection with a board selected. Both wait out a Jira
 * that can't be read.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");
// The settle wait sleeps this and 5s; read when settings first load.
process.env.JIRA_SETTLE_SECONDS = "1";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { createHmac } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Hono } from "hono";
import {
  registerChannelEventWorkflow,
  setChannelEventRuntime,
  setChannelEventStarter,
  startChannelEvent,
} from "@/automations/channel-event-workflow";
import {
  type ChannelMessageDeps,
  setChannelMessageDispatcher,
} from "@/automations/channel-message";
import { setAutomationRuntime } from "@/automations/dbos-workflow";
import {
  debounceSegmentTurn,
  registerChannelSegmentTurnWorkflow,
  setChannelSegmentTurnRuntime,
} from "@/automations/channel-segment-turn";
import { ContextFactory } from "@/core/context-factory";
import type { StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { buildDbosConfig } from "@/dbos/config";
import {
  CHANNEL_EVENTS_QUEUE,
  CHANNEL_EVENTS_SERIAL_QUEUE,
  CHANNEL_SEGMENTS_QUEUE,
} from "@/dispatch-queue/queue-names";
import { CredentialVault } from "@/encryption/credential-vault";
import { setJiraChannelRuntime } from "@/jira/dbos-jira-channel";
import { registerJiraSettleWorkflow } from "@/jira/dbos-jira-settle";
import { getSettings } from "@/settings";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "@/storage/automations";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { JiraConnectionStorage } from "@/storage/jira-connections";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import fixture from "../../jira/fixtures/channel-issue.json";
import { createNativeChannelWebhookRoutes } from "./channels-native-webhook";

const ORG = "org_1";
const SITE = "https://example.atlassian.net";
const ISSUE = "10001";
/** The changelog entry of the move Jira's history holds. */
const SETTLED_MOVE = "30011";

/** Jira's answers for one board (42, project EX) and issue 10001. */
function fakeJira(input: unknown): Response {
  const url = new URL(String(input));
  const path = url.pathname;
  if (path === "/rest/agile/1.0/board/42/configuration") {
    return Response.json({
      filter: { id: "77" },
      columnConfig: {
        columns: [{ name: "To Do", statuses: [{ id: "10000" }] }],
      },
    });
  }
  if (path === "/rest/agile/1.0/board/42/project") {
    return Response.json({ values: [{ key: "EX" }], isLast: true });
  }
  if (path === "/rest/agile/1.0/board/42") {
    return Response.json({
      name: "Board 42",
      type: "scrum",
      location: { projectKey: "EX" },
    });
  }
  if (path === "/rest/api/3/filter/77") {
    return Response.json({ jql: 'project = "EX" ORDER BY Rank ASC' });
  }
  if (path === "/rest/api/3/changelog/bulkfetch") {
    // Moved to Doing ten minutes ago, from To Do: it rests there.
    return Response.json({
      issueChangeLogs: [
        {
          issueId: ISSUE,
          changeHistories: [
            {
              id: SETTLED_MOVE,
              created: Date.now() - 10 * 60_000,
              items: [
                {
                  fieldId: "status",
                  from: "10000",
                  fromString: "To Do",
                  to: "10003",
                  toString: "Doing",
                },
              ],
            },
          ],
        },
      ],
    });
  }
  if (path === "/rest/api/3/search/jql") {
    const jql = url.searchParams.get("jql") ?? "";
    return Response.json({
      issues: jql.endsWith(`AND (id = ${ISSUE})`) ? [{ id: ISSUE }] : [],
    });
  }
  if (path === `/rest/api/3/issue/${ISSUE}`) {
    return Response.json({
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
    });
  }
  return new Response(`not stubbed: ${path}`, { status: 404 });
}

/** A delivery Jira would send; `n` keeps each one's body its own. */
const commentUpdated = (n: number) =>
  JSON.stringify({
    timestamp: 1_765_000_000_000 + n,
    webhookEvent: "comment_updated",
    issue: { id: ISSUE, key: "EX-1" },
    comment: { id: "40001" },
  });

const statusChanged = (changelogId: string) =>
  JSON.stringify({
    timestamp: 1_765_100_000_000 + Number(changelogId),
    webhookEvent: "jira:issue_updated",
    issue: { id: ISSUE, key: "EX-1" },
    changelog: {
      id: changelogId,
      items: [{ field: "status", fromString: "To Do", toString: "Doing" }],
    },
  });

const sign = (body: string, secret: string) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("Jira's webhook through channelEventWorkflow (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  const originalFetch = globalThis.fetch;
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let jira: JiraConnectionStorage;
  let connectionId: string;
  let signingSecret: string;
  let app: Hono<{ Variables: { studioContext: StudioContext } }>;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const { encryptionKey } = getSettings();
    const vault = new CredentialVault(encryptionKey);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    jira = new JiraConnectionStorage(database.db, vault);
    const credentials = new ChannelCredentialStorage(database.db, vault);
    const webhooks = new ChannelWebhookStorage(database.db);
    const segments = new ChannelSegmentsStorage(database.db);

    connectionId = await jira.connectSite({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token-example",
      externalId: "acc-bot",
      createdBy: "user_1",
    });
    await channels.ensureConversation(ORG, connectionId, {
      id: "board:42",
      kind: "unknown",
      title: "Board 42",
    });
    signingSecret = await jira.ensureWebhookSecret(ORG, connectionId);
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });

    registerChannelEventWorkflow();
    registerChannelSegmentTurnWorkflow();
    registerJiraSettleWorkflow();
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    await DBOS.registerQueue(CHANNEL_SEGMENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    await DBOS.registerQueue(CHANNEL_EVENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 4,
    });
    await DBOS.registerQueue(CHANNEL_EVENTS_SERIAL_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    setChannelEventStarter(startChannelEvent);
    setChannelEventRuntime({
      db: database.db,
      credentials,
      sourceRetryMs: 10,
      maxWaitingRuns: 1,
    });
    setJiraChannelRuntime({ db: database.db, encryptionKey });
    // Where a settle wait enqueues the fire; nothing here runs it.
    setAutomationRuntime({
      storage: automations,
      studioContextFactory: async () => null,
      systemDatabaseUrl: databaseUrl,
    });
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: async () => null,
    });
    const dispatch: ChannelMessageDeps = {
      automations,
      segments,
      debounceTurn: debounceSegmentTurn,
      // No plain trigger here: nothing to enqueue.
      fire: async () => {},
      markOffered: (messages) => channels.markOffered(messages),
      transaction: (fn) =>
        database.db.transaction().execute((trx) =>
          fn({
            automations: createAutomationsStorage(trx),
            segments: new ChannelSegmentsStorage(trx),
          }),
        ),
    };
    setChannelMessageDispatcher(dispatch);
    // The context a settle wait builds for the org (`buildOrgContext`):
    // what the trigger reads and claims through.
    ContextFactory.set(
      async () =>
        ({
          auth: {},
          baseUrl: "https://studio.example.com",
          storage: {
            threads: { setOrganizationId: () => {} },
            asyncResearchJobs: { setOrganizationId: () => {} },
            automations,
            jiraConnections: jira,
          },
        }) as unknown as StudioContext,
    );

    app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", {
        db: database.db,
        storage: {
          channels,
          channelCredentials: credentials,
          channelWebhooks: webhooks,
          jiraConnections: jira,
        },
      } as unknown as StudioContext);
      await next();
    });
    app.route("/api/_channels", createNativeChannelWebhookRoutes());
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    setChannelEventStarter(null);
    setChannelMessageDispatcher(null);
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  });

  beforeEach(() => {
    globalThis.fetch = (async (input: unknown) =>
      fakeJira(input)) as unknown as typeof fetch;
  });

  /** Rate-limits the first reads of `path`, for longer than the client waits
   *  in place. Returns when each read came. */
  const limitFirst = (path: string, times = 1) => {
    const reads: number[] = [];
    globalThis.fetch = (async (input: unknown) => {
      if (String(input).includes(path) && reads.push(Date.now()) <= times) {
        return new Response("Rate limited", {
          status: 429,
          headers: { "Retry-After": "6" },
        });
      }
      return fakeJira(input);
    }) as unknown as typeof fetch;
    return reads;
  };

  const connection = () =>
    database.db
      .selectFrom("channels.connections")
      .select(["webhook_verified_at", "source_error"])
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();

  const toNative = (body: string, headers: Record<string, string> = {}) =>
    app.request(`/api/_channels/native/jira/${connectionId}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });

  const signed = (body: string) => ({
    "x-hub-signature": sign(body, signingSecret),
  });

  /** The `channelEvent` runs whose delivery is `body`. */
  const runsFor = async (body: string) =>
    (
      await DBOS.listWorkflows({
        workflowName: "channelEventWorkflow",
        loadInput: true,
      })
    ).filter(
      (w) => (w.input as [{ body: string }] | undefined)?.[0]?.body === body,
    );

  const finish = async (workflowID: string) => {
    await DBOS.retrieveWorkflow(workflowID)
      .getResult()
      .catch(() => undefined);
  };

  const finishAll = async (body: string) => {
    for (const run of await runsFor(body)) await finish(run.workflowID);
  };

  /** The board's stored messages of the issue's thread. */
  const thread = () =>
    database.db
      .selectFrom("channels.messages")
      .select(["external_id", "deleted_at", "offered_at"])
      .where("connection_id", "=", connectionId)
      .where("conversation_id", "=", "board:42")
      .where("thread_id", "=", `issue:${ISSUE}`)
      .orderBy("external_id")
      .execute();

  const comment = async () =>
    (await thread()).find((m) => m.external_id === "comment:40001");

  /** Marks the comment deleted: only a delivery stored after shows it. */
  const deleteComment = () =>
    database.db
      .updateTable("channels.messages")
      .set({ deleted_at: new Date() })
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", "comment:40001")
      .execute();

  const settleWaits = async () =>
    (await DBOS.listWorkflows({ workflowName: "jiraSettleWorkflow" })).map(
      (w) => w.workflowID,
    );

  it("verifies the connection on its first signed delivery, even one it ignores, never on an unsigned one", async () => {
    const body = JSON.stringify({
      timestamp: 1_765_300_000_000,
      webhookEvent: "sprint_started",
      sprint: { id: 6 },
    });
    expect((await toNative(body)).status).toBe(401);
    expect((await connection()).webhook_verified_at).toBeNull();

    expect(await (await toNative(body, signed(body))).json()).toEqual({
      received: true,
      ignored: true,
    });
    const first = (await connection()).webhook_verified_at;
    expect(first).not.toBeNull();
    await toNative(body, signed(body));
    expect((await connection()).webhook_verified_at).toEqual(first);
  }, 60_000);

  it("records a signed delivery as a run, one per issue at a time; the run re-reads the issue, stores and offers its thread", async () => {
    const body = commentUpdated(1);
    const res = await toNative(body, signed(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });

    const [run, ...more] = await runsFor(body);
    expect(more).toEqual([]);
    expect(run!.workflowID.startsWith(`native:${connectionId}:`)).toBe(true);
    // One run per issue at a time: an older read never stores last.
    expect(run!.queueName).toBe(CHANNEL_EVENTS_SERIAL_QUEUE);
    expect(run!.queuePartitionKey).toBe(`${connectionId}:issue:${ISSUE}`);
    expect((run!.input as [unknown])[0]).toMatchObject({
      connectionId,
      native: { source: "jira" },
    });
    await finish(run!.workflowID);
    const steps = (await DBOS.listWorkflowSteps(run!.workflowID)) ?? [];
    expect(steps.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        "jiraTransition",
        "parse",
        "store",
        "offer",
        "tidy",
        "afterStore",
      ]),
    );

    const stored = await thread();
    expect(stored.map((m) => m.external_id)).toEqual([
      "attachment:20001",
      "change:30001",
      "comment:40001",
      "comment:40002",
      `issue:${ISSUE}`,
    ]);
    expect(stored.every((m) => m.deleted_at === null)).toBe(true);
    // The `offer` step ran on them (above) and marked what it decided.
    expect(stored.some((m) => m.offered_at !== null)).toBe(true);
  }, 60_000);

  it("stores a native delivery's events with `restore`: a message deleted earlier shows again", async () => {
    const first = commentUpdated(2);
    await toNative(first, signed(first));
    await finishAll(first);
    await deleteComment();

    const again = commentUpdated(3);
    expect((await toNative(again, signed(again))).status).toBe(200);
    await finishAll(again);
    expect((await comment())?.deleted_at).toBeNull();
  }, 60_000);

  it("reads the issue again when Jira rate-limits it, no sooner than Jira asked, and stores it", async () => {
    await deleteComment();
    const reads = limitFirst(`/rest/api/3/issue/${ISSUE}`);
    const body = commentUpdated(5);
    expect((await toNative(body, signed(body))).status).toBe(200);
    await finishAll(body);
    expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(6_000);
    expect((await comment())?.deleted_at).toBeNull();
    expect((await connection()).source_error).toBeNull();
  }, 60_000);

  it("lets only so many runs of the connection wait for Jira", async () => {
    limitFirst("/rest/api/3/issue/", 2);
    const statusOf = async (body: string) => (await runsFor(body))[0]?.status;
    const first = commentUpdated(10);
    await toNative(first, signed(first));
    const { workflowID } = (await runsFor(first))[0]!;
    const waits = async () =>
      (await DBOS.listWorkflowSteps(workflowID))?.some(
        (step) => step.name === "nextTry",
      );
    while (!(await waits())) await Bun.sleep(50);

    // Another issue's, so it runs beside the first, which takes the one place.
    const second = JSON.stringify({
      timestamp: 1_765_400_000_000,
      webhookEvent: "comment_updated",
      issue: { id: "10002", key: "EX-2" },
      comment: { id: "40009" },
    });
    await toNative(second, signed(second));
    await finishAll(second);
    expect(await statusOf(second)).toBe("ERROR");
    expect(await statusOf(first)).toBe("PENDING");
    await finishAll(first);
    expect(await statusOf(first)).toBe("SUCCESS");
  }, 60_000);

  it("shows on the connection that Jira refused the read, until one goes well", async () => {
    globalThis.fetch = (async () =>
      new Response("Unauthorized", {
        status: 401,
      })) as unknown as typeof fetch;
    const refused = commentUpdated(6);
    await toNative(refused, signed(refused));
    await finishAll(refused);
    expect((await connection()).source_error).toContain("(401)");

    globalThis.fetch = (async (input: unknown) =>
      fakeJira(input)) as unknown as typeof fetch;
    const read = commentUpdated(9);
    await toNative(read, signed(read));
    await finishAll(read);
    expect((await connection()).source_error).toBeNull();
  }, 60_000);

  it("a redelivery joins the delivery's run", async () => {
    const body = commentUpdated(4);
    const [a, b] = await Promise.all([
      toNative(body, signed(body)),
      toNative(body, signed(body)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await (await toNative(body, signed(body))).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await finishAll(body);
    expect(await runsFor(body)).toHaveLength(1);
  }, 60_000);

  it("refuses a bad signature, and an unsigned delivery", async () => {
    const body = commentUpdated(7);
    const forged = { "x-hub-signature": sign(body, "not-the-secret") };
    expect((await toNative(body, forged)).status).toBe(401);
    expect((await toNative(body)).status).toBe(401);
    expect((await toNative(`${body} `, signed(body))).status).toBe(401);
    expect(await runsFor(body)).toEqual([]);
    expect(await runsFor(`${body} `)).toEqual([]);
  }, 60_000);

  it("answers an event Jira's channel and trigger have no use for without a run", async () => {
    const body = JSON.stringify({
      timestamp: 1_765_200_000_000,
      webhookEvent: "sprint_started",
      sprint: { id: 7 },
    });
    const res = await toNative(body, signed(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, ignored: true });
    expect(await runsFor(body)).toEqual([]);
  }, 60_000);

  it("a status change starts its settle wait once, from inside the run, and a run started again for it starts none", async () => {
    const automation = await automations.create({
      organization_id: ORG,
      name: "On Doing",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${ORG}`,
    });
    await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: connectionId,
      event_type: "issue_transitioned",
      params: JSON.stringify({ to_status: "Doing" }),
    });
    const wait = `jira-settle:${connectionId}:30009`;

    const body = statusChanged("30009");
    expect((await toNative(body, signed(body))).status).toBe(200);
    expect(await (await toNative(body, signed(body))).json()).toMatchObject({
      duplicate: true,
    });
    const [run, ...more] = await runsFor(body);
    expect(more).toEqual([]);
    await finish(run!.workflowID);
    const steps = (await DBOS.listWorkflowSteps(run!.workflowID)) ?? [];
    expect(steps.filter((s) => s.name === "jiraTransition")).toHaveLength(1);
    expect(await settleWaits()).toEqual([wait]);

    // The same delivery run again (a rerun after a failure): the wait is
    // the move's, so it is the one already there.
    const input = (run!.input as [Parameters<typeof startChannelEvent>[0]])[0];
    await finish(await startChannelEvent(input, `${run!.workflowID}:again`));
    expect(await settleWaits()).toEqual([wait]);

    // A comment on the same issue settles nothing.
    const commented = commentUpdated(8);
    await toNative(commented, signed(commented));
    await finishAll(commented);
    expect(await settleWaits()).toEqual([wait]);

    // The wait ends on its own: Jira's history has a later move, which
    // decides instead (no fire for this one).
    await finish(wait);
  }, 60_000);

  it("fires the trigger the settled move answers, once, reading the move again when Jira rate-limits it", async () => {
    const automation = await automations.create({
      organization_id: ORG,
      name: "Into Doing",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${ORG}`,
    });
    await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: connectionId,
      event_type: "issue_transitioned",
      params: JSON.stringify({ to_status: "Doing" }),
    });
    const claims = () =>
      database.db
        .selectFrom("jira_trigger_claims")
        .select("changelog_id")
        .where("organization_id", "=", ORG)
        .where("jira_issue_id", "=", ISSUE)
        .execute();
    const fires = async () =>
      (
        await DBOS.listWorkflows({ workflowName: "fireAutomationWorkflow" })
      ).filter((w) => w.workflowID.endsWith(`:${SETTLED_MOVE}`));

    const reads = limitFirst("/rest/api/3/changelog/bulkfetch");
    const body = statusChanged(SETTLED_MOVE);
    expect((await toNative(body, signed(body))).status).toBe(200);
    await finishAll(body);
    const wait = `jira-settle:${connectionId}:${SETTLED_MOVE}`;
    expect(await settleWaits()).toContain(wait);
    await finish(wait);
    expect(reads).toHaveLength(2);
    expect(await claims()).toEqual([{ changelog_id: SETTLED_MOVE }]);
    expect(await fires()).toHaveLength(1);

    // Redelivered: the move was claimed, nothing fires again.
    const again = await toNative(body, signed(body));
    expect(await again.json()).toMatchObject({ duplicate: true });
    expect(await claims()).toEqual([{ changelog_id: SETTLED_MOVE }]);
    expect(await fires()).toHaveLength(1);
  }, 60_000);

  it("a connection with no board selected starts no settle wait", async () => {
    await channels.setConversationsDeleted(
      ORG,
      connectionId,
      ["board:42"],
      true,
    );
    try {
      const body = statusChanged("30012");
      expect((await toNative(body, signed(body))).status).toBe(200);
      await finishAll(body);
      expect(await settleWaits()).not.toContain(
        `jira-settle:${connectionId}:30012`,
      );
    } finally {
      await channels.setConversationsDeleted(
        ORG,
        connectionId,
        ["board:42"],
        false,
      );
    }
  }, 60_000);
});
