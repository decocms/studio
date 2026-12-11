/**
 * JIRA_AUTOMATION_UPSERT against real Postgres: which board a new rule
 * watches, and that rules on two boards are two rules.
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { createAutomationsStorage } from "../../storage/automations";
import { ChannelsStorage } from "../../storage/channels";
import { JiraIntegrationStorage } from "../../storage/jira-integrations";
import { JIRA_AUTOMATION_UPSERT } from "./automations";

const ORG = "org_1";
const NO_JIRA_ORG = "org_123";
const USER = "user_1";

type Input = Parameters<typeof JIRA_AUTOMATION_UPSERT.handler>[0];

describe("JIRA_AUTOMATION_UPSERT", () => {
  let database: StudioDatabase;
  let jira: JiraIntegrationStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    jira = new JiraIntegrationStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const ctxFor = (organizationId: string) =>
    ({
      auth: { user: { id: USER } },
      organization: { id: organizationId, slug: organizationId },
      // Inert: what is checked here is the storage the handler writes.
      access: { check: async () => {} },
      storage: {
        automations: createAutomationsStorage(database.db),
        jiraIntegrations: jira,
        channels: new ChannelsStorage(database.db),
      },
    }) as unknown as StudioContext;

  const upsert = (organizationId: string, over: Partial<Input> = {}) =>
    JIRA_AUTOMATION_UPSERT.handler(
      { jiraStatus: "Review", prompt: null, ...over },
      ctxFor(organizationId),
    );

  const connect = async () => {
    const saved = await jira.upsert({
      organizationId: ORG,
      siteUrl: "https://example.atlassian.net",
      email: "bot@example.com",
      apiToken: "token",
      boardId: "42",
      boardName: "Example board",
      enabled: true,
      createdBy: USER,
    });
    return saved.connectionId ?? "";
  };

  const triggerBoards = () =>
    database.db
      .selectFrom("automation_triggers")
      .select(["channel_connection_id", "channel_conversation_id"])
      .where("type", "=", "jira_transition")
      .orderBy("created_at")
      .execute();

  it("watches the org's one board when none is named", async () => {
    const connectionId = await connect();
    const { automation } = await upsert(ORG);
    expect(automation).toMatchObject({
      connection_id: connectionId,
      conversation_id: "board:42",
    });
    expect(await triggerBoards()).toEqual([
      {
        channel_connection_id: connectionId,
        channel_conversation_id: "board:42",
      },
    ]);
  });

  it("leaves the board unset in an org with no Jira board", async () => {
    const { automation } = await upsert(NO_JIRA_ORG);
    expect(automation).toMatchObject({
      connection_id: null,
      conversation_id: null,
    });
  });

  it("keeps a rule per board for the same status and origin", async () => {
    const connectionId = await connect();
    await new ChannelsStorage(database.db).ensureConversation(
      ORG,
      connectionId,
      { id: "board:7", kind: "unknown" },
    );
    const first = await upsert(ORG);
    const other = await upsert(ORG, {
      connection_id: connectionId,
      conversation_id: "board:7",
    });
    expect(other.automation.automationId).not.toBe(
      first.automation.automationId,
    );
    // The same board and origin again is the same rule.
    const again = await upsert(ORG, { prompt: "Review it" });
    expect(again.automation.automationId).toBe(first.automation.automationId);
    expect(await triggerBoards()).toHaveLength(2);
  });

  it("refuses a connection or board the org does not have", async () => {
    const connectionId = await connect();
    await expect(
      upsert(ORG, { connection_id: "chan_unknown" }),
    ).rejects.toThrow("not one of this organization's Jira connections");
    await expect(
      upsert(NO_JIRA_ORG, { connection_id: connectionId }),
    ).rejects.toThrow("not one of this organization's Jira connections");
    await expect(
      upsert(ORG, { connection_id: connectionId, conversation_id: "board:9" }),
    ).rejects.toThrow("is not a board conversation");
    await expect(upsert(ORG, { conversation_id: "board:42" })).rejects.toThrow(
      "Pass connection_id with conversation_id",
    );
  });
});
