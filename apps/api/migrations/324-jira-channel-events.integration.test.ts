/**
 * Migration 324 moves Jira `message` triggers to `comment_created`, and turns
 * each `jira_transition` row in place into a `channel_trigger` on
 * `issue_transitioned` of the connection its org's Jira integration points
 * at, leaving a row of an org with none as it is.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import { ensureBuiltinAutomations } from "../src/automations/builtin";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { CredentialVault } from "../src/encryption/credential-vault";
import { transitionRuleOf } from "../src/jira/transition-trigger";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../src/storage/automations";
import { ChannelsStorage } from "../src/storage/channels";
import { JiraIntegrationStorage } from "../src/storage/jira-integrations";
import { up as up323 } from "./323-channel-trigger";
import { transitionParamsOf, up as up324 } from "./324-jira-channel-events";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

describe("migration 324 — Jira's channel events", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  /** org_1's Jira connection, its integration's. */
  let jiraConnection: string;
  let whatsapp: string;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    // The schema before migration 326, which this migration ran on.
    await restoreLegacySchema(database.db as unknown as Kysely<unknown>);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const integration = await new JiraIntegrationStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    ).connectSite({
      organizationId: "org_1",
      siteUrl: "https://example.atlassian.net",
      email: "bot@example.com",
      apiToken: "token",
      externalId: "example.atlassian.net",
      createdBy: "user_1",
    });
    jiraConnection = integration.connectionId ?? "";
    expect(jiraConnection).not.toBe("");
    whatsapp = await connection("org_1", "whatsapp", "+550000000001");
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  const connection = async (org: string, source: string, external: string) => {
    const created = await channels.createConnection({
      organizationId: org,
      source,
      externalId: external,
    });
    if (!created) throw new Error("connection not created");
    return created.connection.id;
  };

  const automation = (org: string) =>
    automations.create({
      organization_id: org,
      name: "An automation",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${org}`,
    });

  const jiraTransition = async (
    org: string,
    status: string,
    from: {
      kind: "any" | "earlier" | "later" | "statuses";
      statuses?: string[];
    },
  ) => {
    const { id: automationId } = await automation(org);
    // The retired type, as the release before 324 stored it.
    const id = crypto.randomUUID();
    await sql`INSERT INTO automation_triggers (id, automation_id, type,
        column_key, from_kind, from_statuses, last_run_at, created_at)
      VALUES (${id}, ${automationId}, 'jira_transition', ${status},
        ${from.kind}, ${from.statuses ?? []}, '2026-11-10T19:20:05.000Z',
        '2026-01-02T00:00:00.000Z')`.execute(database.db);
    return { id, automation_id: automationId };
  };

  const messageTrigger = async (connectionId: string) => {
    const { id } = await automation("org_1");
    return automations.addTrigger({
      automation_id: id,
      type: "channel_trigger",
      connection_id: connectionId,
      event_type: "message",
      params: JSON.stringify({
        addressed: "mention_or_reply",
        conversation: true,
      }),
    });
  };

  const row = async (id: string) =>
    database.db
      .selectFrom("automation_triggers")
      .select([
        "id",
        "automation_id",
        "type",
        "connection_id",
        "event_type",
        "params",
        "column_key",
        "from_kind",
        "from_statuses",
        "last_run_at",
        "created_at",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  const migrate = () => up324(database.db as unknown as Kysely<unknown>);

  it("moves a Jira message trigger to comment_created, params as they were, and leaves another source's", async () => {
    const onJira = await messageTrigger(jiraConnection);
    const onWhatsapp = await messageTrigger(whatsapp);
    await migrate();
    await migrate();
    expect(await row(onJira.id)).toMatchObject({
      type: "channel_trigger",
      event_type: "comment_created",
      params: onJira.params,
    });
    expect(await row(onWhatsapp.id)).toMatchObject({
      event_type: "message",
      params: onWhatsapp.params,
    });
  });

  it("moves 323's copy of a channel_message on a Jira connection too", async () => {
    const { id } = await automation("org_1");
    await sql`INSERT INTO automation_triggers (id, automation_id, type, params)
      VALUES (${crypto.randomUUID()}, ${id}, 'channel_message',
        ${JSON.stringify({ connection_ids: [jiraConnection, whatsapp] })})`.execute(
      database.db,
    );
    await up323(database.db as unknown as Kysely<unknown>);
    await migrate();
    const copies = await database.db
      .selectFrom("automation_triggers")
      .select(["connection_id", "event_type"])
      .where("automation_id", "=", id)
      .where("type", "=", "channel_trigger")
      .orderBy("event_type")
      .execute();
    expect(copies).toEqual([
      { connection_id: jiraConnection, event_type: "comment_created" },
      { connection_id: whatsapp, event_type: "message" },
    ]);
  });

  it("turns a jira_transition into an issue_transitioned trigger in place, on the integration's connection", async () => {
    const any = await jiraTransition("org_1", "Code Review", { kind: "any" });
    const listed = await jiraTransition("org_1", "Doing", {
      kind: "statuses",
      statuses: [" Client QA", "backlog", "Backlog"],
    });
    const earlier = await jiraTransition("org_1", "Done", { kind: "earlier" });
    await migrate();
    await migrate();

    const converted = await row(any.id);
    expect(converted).toMatchObject({
      id: any.id,
      automation_id: any.automation_id,
      type: "channel_trigger",
      connection_id: jiraConnection,
      event_type: "issue_transitioned",
      column_key: null,
      from_kind: null,
      from_statuses: [],
    });
    expect(JSON.parse(converted.params ?? "null")).toEqual({
      to_status: "Code Review",
    });
    // Its runs and when it starts taking moves stay its own.
    expect(new Date(converted.last_run_at ?? 0).toISOString()).toBe(
      "2026-11-10T19:20:05.000Z",
    );
    expect(new Date(converted.created_at).toISOString()).toBe(
      "2026-01-02T00:00:00.000Z",
    );
    expect(JSON.parse((await row(listed.id)).params ?? "null")).toEqual({
      to_status: "Doing",
      from: { kind: "statuses", statuses: ["backlog", "Client QA"] },
    });
    // What the transition path reads back.
    expect(transitionRuleOf((await row(earlier.id)).params)).toEqual({
      toStatus: "Done",
      from: { kind: "earlier" },
    });
    expect(
      (
        await automations.listIssueTransitionTriggers("org_1", {
          connectionId: jiraConnection,
        })
      ).map((t) => t.id),
    ).toEqual(expect.arrayContaining([any.id, listed.id, earlier.id]));
  });

  it("leaves a row of an org whose integration has no channel connection, or with no integration, even beside a Jira connection", async () => {
    // A Jira connection but no integration: nothing would read its triggers.
    await connection("org_123", "jira", "one.example.net");
    const noIntegration = await jiraTransition("org_123", "Doing", {
      kind: "any",
    });
    const onNone = await jiraTransition("org_test", "Doing", { kind: "later" });
    await database.db
      .updateTable("org_jira_integrations")
      .set({ connection_id: null })
      .where("organization_id", "=", "org_1")
      .execute();
    const unlinked = await jiraTransition("org_1", "Doing", { kind: "any" });
    await migrate();

    for (const left of [noIntegration, onNone, unlinked]) {
      expect(await row(left.id)).toMatchObject({
        type: "jira_transition",
        connection_id: null,
        event_type: null,
        column_key: "Doing",
      });
    }
  });

  it("indexes a trigger's fires by time", async () => {
    await migrate();
    const { rows } = await sql<{ indexdef: string }>`
      SELECT indexdef FROM pg_indexes
       WHERE indexname = 'automation_trigger_fires_trigger_created'
    `.execute(database.db);
    expect(rows[0]?.indexdef).toContain("(trigger_id, created_at)");
  });

  it("leaves the built-ins' seeding as it was", async () => {
    await jiraTransition("org_1", "Doing", { kind: "any" });
    await migrate();
    await ensureBuiltinAutomations(database.db, {
      id: "org_1",
      createdBy: "user_1",
    });
    const { rows } = await sql<{ system_key: string; type: string }>`
      SELECT a.system_key, t.type FROM automations a
        JOIN automation_triggers t ON t.automation_id = a.id
       WHERE a.organization_id = 'org_1' AND a.system_key IS NOT NULL
    `.execute(database.db);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.type !== "channel_trigger")).toBe(true);
  });

  it("writes params only for a status, origin normalized", () => {
    expect(
      transitionParamsOf({
        column_key: "  ",
        from_kind: "any",
        from_statuses: [],
      }),
    ).toBeNull();
    expect(
      transitionParamsOf({
        column_key: "Doing",
        from_kind: "statuses",
        from_statuses: [],
      }),
    ).toBe('{"to_status":"Doing"}');
    expect(
      transitionParamsOf({
        column_key: "Doing",
        from_kind: null,
        from_statuses: [],
      }),
    ).toBe('{"to_status":"Doing"}');
  });
});
