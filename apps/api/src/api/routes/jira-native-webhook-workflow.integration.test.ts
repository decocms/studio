/**
 * Jira's webhook on the native channel route and `channelEventWorkflow`,
 * against real Postgres and a real DBOS executor, with Jira faked at its
 * HTTP boundary: a signed delivery is recorded as a run named by its body,
 * whose steps start a status change's settle wait, re-read the issue into
 * the board's conversation (keeping `restore`) and offer what is new. The
 * old per-org URL hands its deliveries to the same run.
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
import {
  debounceSegmentTurn,
  registerChannelSegmentTurnWorkflow,
  setChannelSegmentTurnRuntime,
} from "@/automations/channel-segment-turn";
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
import {
  registerJiraTriggerSweepWorkflow,
  setJiraTriggerSweepRuntime,
} from "@/jira/dbos-jira-trigger-sweep";
import { getSettings } from "@/settings";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "@/storage/automations";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { OrgJiraIntegration } from "@/storage/types";
import fixture from "../../jira/fixtures/channel-issue.json";
import { createNativeChannelWebhookRoutes } from "./channels-native-webhook";
import { createJiraWebhookRoutes } from "./jira-webhook";

const ORG = "org_1";
const SITE = "https://example.atlassian.net";
const ISSUE = "10001";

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
  let jira: JiraIntegrationStorage;
  let integration: OrgJiraIntegration;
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
    jira = new JiraIntegrationStorage(database.db, vault);
    const credentials = new ChannelCredentialStorage(database.db, vault);
    const webhooks = new ChannelWebhookStorage(database.db);
    const segments = new ChannelSegmentsStorage(database.db);

    integration = await jira.upsert({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token-example",
      boardId: "42",
      boardName: "Board 42",
      enabled: true,
      createdBy: "user_1",
    });
    connectionId = integration.connectionId ?? "";
    signingSecret = await jira.ensureWebhookSigningSecret(ORG);
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });

    registerChannelEventWorkflow();
    registerChannelSegmentTurnWorkflow();
    registerJiraTriggerSweepWorkflow();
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
    setChannelEventRuntime({ db: database.db, credentials });
    setJiraChannelRuntime({ db: database.db, encryptionKey });
    setJiraTriggerSweepRuntime({ db: database.db, encryptionKey });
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

    app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", {
        db: database.db,
        storage: {
          channels,
          channelCredentials: credentials,
          channelWebhooks: webhooks,
          jiraIntegrations: jira,
        },
      } as unknown as StudioContext);
      await next();
    });
    app.route("/api/_channels", createNativeChannelWebhookRoutes());
    app.route(
      "/api/_jira",
      createJiraWebhookRoutes({ db: database.db, encryptionKey }),
    );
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

  const toNative = (body: string, headers: Record<string, string> = {}) =>
    app.request(`/api/_channels/native/jira/${connectionId}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });

  const toOldUrl = (body: string, headers: Record<string, string> = {}) =>
    app.request(`/api/_jira/webhook/${integration.webhookSecret}`, {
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

  const settleWaits = async () =>
    (await DBOS.listWorkflows({ workflowName: "jiraSettleWorkflow" })).map(
      (w) => w.workflowID,
    );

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
    await database.db
      .updateTable("channels.messages")
      .set({ deleted_at: new Date() })
      .where("connection_id", "=", connectionId)
      .where("external_id", "=", "comment:40001")
      .execute();

    const again = commentUpdated(3);
    expect((await toNative(again, signed(again))).status).toBe(200);
    await finishAll(again);
    const comment = (await thread()).find(
      (m) => m.external_id === "comment:40001",
    );
    expect(comment?.deleted_at).toBeNull();
  }, 60_000);

  it("a redelivery, on either URL, joins the delivery's run", async () => {
    const body = commentUpdated(4);
    const [a, b] = await Promise.all([
      toNative(body, signed(body)),
      toNative(body, signed(body)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await (await toOldUrl(body, signed(body))).json()).toEqual({
      received: true,
      duplicate: true,
    });
    await finishAll(body);
    expect(await runsFor(body)).toHaveLength(1);
  }, 60_000);

  it("the old URL hands a delivery to the same run; once one came signed, an unsigned one is refused", async () => {
    const body = commentUpdated(5);
    const res = await toOldUrl(body, signed(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    const [run] = await runsFor(body);
    expect(run!.workflowID.startsWith(`native:${connectionId}:`)).toBe(true);
    await finish(run!.workflowID);
    expect((await thread()).length).toBeGreaterThan(0);
    // A signed delivery arrived: an unsigned one is refused from now on.
    const unsigned = commentUpdated(6);
    expect((await toOldUrl(unsigned)).status).toBe(401);
    expect(await runsFor(unsigned)).toEqual([]);
  }, 60_000);

  it("refuses a bad signature on both URLs, and an unsigned delivery on the native one", async () => {
    const body = commentUpdated(7);
    const forged = { "x-hub-signature": sign(body, "not-the-secret") };
    expect((await toNative(body, forged)).status).toBe(401);
    expect((await toNative(body)).status).toBe(401);
    expect((await toNative(`${body} `, signed(body))).status).toBe(401);
    expect((await toOldUrl(body, forged)).status).toBe(401);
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
    const wait = `jira-settle:${integration.id}:30009`;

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
    const comment = commentUpdated(8);
    await toNative(comment, signed(comment));
    await finishAll(comment);
    expect(await settleWaits()).toEqual([wait]);

    // The wait ends on its own (Jira's history isn't faked: no fire).
    await finish(wait);
  }, 60_000);

  it("an integration with no channel connection starts no settle wait: its triggers are on the connection", async () => {
    await database.db
      .updateTable("org_jira_integrations")
      .set({ connection_id: null })
      .where("id", "=", integration.id)
      .execute();
    try {
      const body = statusChanged("30010");
      const res = await toOldUrl(body, signed(body));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ received: true, ignored: true });
      expect(await runsFor(body)).toEqual([]);
      expect(await settleWaits()).not.toContain(
        `jira-settle:${integration.id}:30010`,
      );
    } finally {
      await database.db
        .updateTable("org_jira_integrations")
        .set({ connection_id: connectionId })
        .where("id", "=", integration.id)
        .execute();
    }
  }, 60_000);
});
