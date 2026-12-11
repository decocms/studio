/**
 * The Jira webhook intake against real Postgres: who gets in (path secret,
 * then the signature rule), what each delivery starts, and that the trigger
 * path still starts the settle wait. The two workflows are recorded instead
 * of started: DBOS is not part of this test.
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
import type { JiraChannelEvent } from "../../jira/dbos-jira-channel";
import type { IssueTransition } from "../../jira/trigger";
import { createAutomationsStorage } from "../../storage/automations";
import { JiraIntegrationStorage } from "../../storage/jira-integrations";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { createJiraWebhookRoutes, verifyJiraSignature } from "./jira-webhook";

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

/** The route answers before its work is done: wait for what it starts. */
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
  let channel: Array<{
    integrationId: string;
    deliveryId: string;
    event: JiraChannelEvent;
  }>;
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
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });
    settles = [];
    channel = [];
    app = createJiraWebhookRoutes({
      db: database.db,
      encryptionKey: KEY,
      enqueueSettle: async (integrationId, transition) => {
        settles.push({ integrationId, transition });
      },
      enqueueChannelEvent: async (integrationId, deliveryId, event) => {
        channel.push({ integrationId, deliveryId, event });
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

  it("accepts an unsigned delivery until a signed one arrives, then refuses unsigned ones", async () => {
    const body = issueUpdated();
    expect((await post(body)).status).toBe(202);
    await until(() => channel.length === 1);

    const secret = await jira.ensureWebhookSigningSecret(ORG);
    expect(await jira.ensureWebhookSigningSecret(ORG)).toBe(secret);
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, secret) })).status,
    ).toBe(202);
    expect(
      (await jira.getWebhookSigning(integration.id)).signedAt,
    ).not.toBeNull();

    expect((await post(body)).status).toBe(401);
    expect(
      (await post(body, { "X-Hub-Signature": sign(body, secret) })).status,
    ).toBe(202);
    await until(() => channel.length === 3);
    expect(channel).toHaveLength(3);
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
    expect((await post(body)).status).toBe(202);
    await until(() => channel.length === 1);
    expect(channel).toHaveLength(1);
  });

  it("keys each delivery by Jira's identifier, else by the body", async () => {
    const body = JSON.stringify({
      webhookEvent: "comment_deleted",
      issue: { id: "10001" },
      comment: { id: "40001" },
    });
    const deliver = async (raw: string, headers?: Record<string, string>) => {
      const before = channel.length;
      expect((await post(raw, headers)).status).toBe(202);
      await until(() => channel.length > before);
    };
    await deliver(body, { "X-Atlassian-Webhook-Identifier": "delivery-1" });
    await deliver(body, { "X-Atlassian-Webhook-Identifier": "delivery-1" });
    await deliver(body);
    await deliver(body);
    await deliver(body.replace("40001", "40002"));
    const ids = channel.map((c) => c.deliveryId);
    expect(ids[0]).toBe("delivery-1");
    expect(ids[1]).toBe("delivery-1");
    expect(ids[2]).toMatch(/^[0-9a-f]{64}$/);
    expect(ids[3]).toBe(ids[2]);
    expect(ids[4]).not.toBe(ids[2]);
    expect(channel[0]).toEqual({
      integrationId: integration.id,
      deliveryId: "delivery-1",
      event: {
        kind: "message_deleted",
        messageId: "comment:40001",
        issueId: "10001",
      },
    });
  });

  it("starts nothing on the channel for an org without channels on", async () => {
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: false },
    });
    expect((await post(issueUpdated())).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(channel).toEqual([]);
  });

  it("still starts the settle wait for a status change an automation watches", async () => {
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
    expect((await post(issueUpdated("30009"))).status).toBe(202);
    await until(() => settles.length === 1 && channel.length === 1);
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
    expect(channel[0]?.event).toEqual({ kind: "issue", issueId: "10001" });
  });
});
