/**
 * Jira's old per-org webhook URL against real Postgres, without DBOS: who
 * gets in (path secret, then the signature rule), that a delivery is handed
 * to the native recording (here in the request, as before DBOS is up), and
 * that an integration with no channel connection still starts the settle
 * wait. Its run on `channelEventWorkflow` is
 * `jira-native-webhook-workflow.integration.test.ts`'s.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { setJiraChannelRuntime } from "../../jira/dbos-jira-channel";
import type { IssueTransition } from "../../jira/webhook-transition";
import { createAutomationsStorage } from "../../storage/automations";
import { JiraIntegrationStorage } from "../../storage/jira-integrations";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { verifyJiraSignature } from "../../tools/channels/native/jira";
import { createJiraWebhookRoutes } from "./jira-webhook";

const ORG = "org_1";
const KEY = "0".repeat(64);

const issueUpdated = (changelogId = "30001") =>
  JSON.stringify({
    webhookEvent: "jira:issue_updated",
    issue: { id: "10001", key: "EX-1" },
    changelog: {
      id: changelogId,
      items: [{ field: "status", fromString: "To Do", toString: "Doing" }],
    },
  });

const sign = (body: string, secret: string) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** The settle wait is started after the answer: wait for it. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("verifyJiraSignature", () => {
  const body = issueUpdated();
  it("accepts the HMAC of the exact bytes, its hex in either case", () => {
    expect(verifyJiraSignature(body, sign(body, "s"), "s")).toBe(true);
    expect(verifyJiraSignature(body, sign(body, "s").toUpperCase(), "s")).toBe(
      false,
    );
    expect(
      verifyJiraSignature(
        body,
        `sha256=${sign(body, "s").slice(7).toUpperCase()}`,
        "s",
      ),
    ).toBe(true);
  });

  it("rejects another body, another secret, or a malformed header", () => {
    expect(verifyJiraSignature(`${body} `, sign(body, "s"), "s")).toBe(false);
    expect(verifyJiraSignature(body, sign(body, "t"), "s")).toBe(false);
    expect(verifyJiraSignature(body, "sha256=abc", "s")).toBe(false);
    expect(verifyJiraSignature(body, sign(body, "s").slice(7), "s")).toBe(
      false,
    );
  });
});

describe("POST /webhook/:secret (real Postgres)", () => {
  let database: StudioDatabase;
  let jira: JiraIntegrationStorage;
  let integration: Awaited<ReturnType<JiraIntegrationStorage["upsert"]>>;
  let settles: Array<{ integrationId: string; transition: IssueTransition }>;
  let app: ReturnType<typeof createJiraWebhookRoutes>;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    jira = new JiraIntegrationStorage(database.db, new CredentialVault(KEY));
    integration = await jira.upsert({
      organizationId: ORG,
      siteUrl: "https://example.atlassian.net",
      email: "bot@example.com",
      apiToken: "token",
      boardId: "42",
      boardName: "Board 42",
      enabled: true,
      createdBy: "user_1",
    });
    // Channels off: the delivery maps to no events, so Jira is never read.
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: false },
    });
    setJiraChannelRuntime({ db: database.db, encryptionKey: KEY });
    settles = [];
    app = createJiraWebhookRoutes({
      db: database.db,
      encryptionKey: KEY,
      enqueueSettle: async (integrationId, transition) => {
        settles.push({ integrationId, transition });
      },
    });
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const post = (
    body: string,
    headers: Record<string, string> = {},
    secret = integration.webhookSecret,
  ) =>
    app.request(`/webhook/${secret}`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
    });

  it("answers 404 for a secret no integration has", async () => {
    const res = await post(issueUpdated(), {}, "not-a-secret");
    expect(res.status).toBe(404);
  });

  it("refuses a body that isn't JSON", async () => {
    expect((await post("{nope")).status).toBe(400);
  });

  it("hands a delivery to the native recording, which ingests it in the request before DBOS is up", async () => {
    const res = await post(issueUpdated());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 0 });
    // The settle wait is the run's; with no run, nothing starts it here.
    expect(settles).toEqual([]);
  });

  it("answers any event but a status change without a run for an org without channels", async () => {
    const res = await post(
      JSON.stringify({
        webhookEvent: "comment_created",
        issue: { id: "10001", key: "EX-1" },
        comment: { id: "40001" },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, ignored: true });
  });

  it("accepts an unsigned delivery until a signed one arrives, then refuses unsigned ones", async () => {
    const body = issueUpdated();
    expect((await post(body)).status).toBe(200);

    const secret = await jira.ensureWebhookSigningSecret(ORG);
    expect(await jira.ensureWebhookSigningSecret(ORG)).toBe(secret);
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, secret) })).status,
    ).toBe(200);
    expect(
      (await jira.getWebhookSigning(integration.id)).signedAt,
    ).not.toBeNull();

    expect((await post(body)).status).toBe(401);
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, secret) })).status,
    ).toBe(200);
  });

  it("refuses a signature that doesn't verify, signed before or not", async () => {
    const body = issueUpdated();
    // No signing secret made yet: nothing to verify against.
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, "guess") })).status,
    ).toBe(401);
    const secret = await jira.ensureWebhookSigningSecret(ORG);
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, "guess") })).status,
    ).toBe(401);
    expect(
      (await post(`${body} `, { "X-Hub-Signature": sign(body, secret) }))
        .status,
    ).toBe(401);
    // A refused delivery doesn't count as the first signed one.
    expect((await jira.getWebhookSigning(integration.id)).signedAt).toBeNull();
    expect((await post(body)).status).toBe(200);
  });

  it("starts the settle wait in the request for an integration with no channel connection", async () => {
    await database.db
      .updateTable("org_jira_integrations")
      .set({ connection_id: null })
      .where("id", "=", integration.id)
      .execute();
    const automations = createAutomationsStorage(database.db);
    const automation = await automations.create({
      organization_id: ORG,
      name: "on doing",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${ORG}`,
    });
    await automations.addTrigger({
      automation_id: automation.id,
      type: "jira_transition",
      column_key: "Doing",
      from_kind: "any",
    });
    expect((await post(`{"webhookEvent":"comment_created"}`)).status).toBe(202);
    expect((await post(issueUpdated("30009"))).status).toBe(202);
    await until(() => settles.length === 1);
    expect(settles).toEqual([
      {
        integrationId: integration.id,
        transition: {
          issueId: "10001",
          issueKey: "EX-1",
          toStatus: "Doing",
          changelogId: "30009",
        },
      },
    ]);
  });
});
