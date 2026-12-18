import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { createAutomationsStorage } from "./automations";
import { JiraIntegrationStorage } from "./jira-integrations";

const ORG = "org_1";
const OTHER_ORG = "org_123";
const SITE = "https://example.atlassian.net";

describe("JiraIntegrationStorage and its channel connection", () => {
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

  const save = (
    over: Partial<Parameters<JiraIntegrationStorage["upsert"]>[0]> = {},
  ) =>
    jira.upsert({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      boardId: null,
      boardName: null,
      enabled: false,
      createdBy: "user_1",
      ...over,
    });

  const connections = () =>
    database.db
      .selectFrom("channels.connections")
      .select([
        "id",
        "organization_id",
        "source",
        "external_id",
        "name",
        "kind",
        "created_by",
        "source_linked_by",
      ])
      .orderBy("organization_id")
      .execute();

  const conversations = () =>
    database.db
      .selectFrom("channels.conversations")
      .select(["connection_id", "external_id", "kind", "title", "visibility"])
      .orderBy("external_id")
      .execute();

  it("creates the site's connection, linked, and the board's conversation", async () => {
    const saved = await save({ boardId: "42", boardName: "Example board" });
    const [connection, ...rest] = await connections();
    expect(rest).toEqual([]);
    expect(connection).toMatchObject({
      organization_id: ORG,
      source: "jira",
      external_id: "example.atlassian.net",
      name: "example.atlassian.net",
      kind: "api_token",
      created_by: "user_1",
      source_linked_by: "user_1",
    });
    expect(saved.connectionId).toBe(connection?.id ?? "");
    expect(await conversations()).toEqual([
      {
        connection_id: connection?.id ?? "",
        external_id: "board:42",
        kind: "unknown",
        title: "Example board",
        visibility: "internal",
      },
    ]);
  });

  it("updates on a second save instead of duplicating", async () => {
    const first = await save();
    const second = await save({ boardId: "42", enabled: true });
    expect(second.id).toBe(first.id);
    expect(second.connectionId).toBe(first.connectionId);
    expect(second.enabled).toBe(true);
    expect(await connections()).toHaveLength(1);
    expect((await conversations()).map((c) => c.external_id)).toEqual([
      "board:42",
    ]);
    const rows = await database.db
      .selectFrom("org_jira_integrations")
      .select("id")
      .execute();
    expect(rows).toHaveLength(1);
  });

  it("keeps one integration under concurrent first saves", async () => {
    const saved = await Promise.all([save(), save(), save()]);
    expect(new Set(saved.map((s) => s.id)).size).toBe(1);
    expect(await connections()).toHaveLength(1);
  });

  it("moves to a new connection when the site changes", async () => {
    const first = await save({ boardId: "42" });
    const moved = await save({ siteUrl: "https://other.atlassian.net" });
    expect(moved.connectionId).not.toBe(first.connectionId);
    expect((await connections()).map((c) => c.external_id)).toEqual([
      "other.atlassian.net",
    ]);
    // The old site's board went with its connection.
    expect(await conversations()).toEqual([]);
  });

  it("recreates a connection someone deleted", async () => {
    const first = await save();
    await database.db.deleteFrom("channels.connections").execute();
    expect((await jira.getByOrg(ORG))?.connectionId).toBeNull();
    const again = await save();
    expect(again.connectionId).not.toBeNull();
    expect(again.connectionId).not.toBe(first.connectionId);
  });

  it("gives each org its own connection to the same site", async () => {
    await save();
    await save({ organizationId: OTHER_ORG });
    expect(
      (await connections()).map((c) => [c.organization_id, c.external_id]),
    ).toEqual([
      [ORG, "example.atlassian.net"],
      [OTHER_ORG, "example.atlassian.net"],
    ]);
  });

  it("finds the credential behind a connection only in that connection's org", async () => {
    const own = await save();
    const other = await save({ organizationId: OTHER_ORG });
    const connectionId = own.connectionId ?? "";
    expect((await jira.getByConnection(ORG, connectionId))?.id).toBe(own.id);
    expect(await jira.getByConnection(OTHER_ORG, connectionId)).toBeNull();
    expect(
      (await jira.getByConnection(OTHER_ORG, other.connectionId ?? ""))
        ?.apiToken,
    ).toBe("token");
  });

  it("deletes its connection with it, and only its own", async () => {
    await save({ boardId: "42" });
    await save({ organizationId: OTHER_ORG });
    expect(await jira.delete(ORG)).toBe(true);
    expect(await jira.getByOrg(ORG)).toBeNull();
    expect((await connections()).map((c) => c.organization_id)).toEqual([
      OTHER_ORG,
    ]);
    expect(await conversations()).toEqual([]);
    expect(await jira.delete(ORG)).toBe(false);
  });

  it("finds an integration by its connection, in its org only", async () => {
    const saved = await save({ boardId: "42" });
    const connectionId = saved.connectionId ?? "";
    expect((await jira.getByConnection(ORG, connectionId))?.id).toBe(saved.id);
    expect(await jira.getByConnection(OTHER_ORG, connectionId)).toBeNull();
    expect(await jira.listChannelBoards(ORG)).toEqual([
      { connectionId, boardId: "42" },
    ]);
    await save({ organizationId: OTHER_ORG });
    expect(await jira.listChannelBoards(OTHER_ORG)).toEqual([]);
  });

  it("takes the previous board's triggers to the new board, and leaves others", async () => {
    const saved = await save({ boardId: "42" });
    const connectionId = saved.connectionId ?? "";
    const automations = createAutomationsStorage(database.db);
    const automation = await automations.create({
      organization_id: ORG,
      name: "review",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${ORG}`,
    });
    const add = (conversation: string) =>
      automations.addTrigger({
        automation_id: automation.id,
        type: "jira_transition",
        column_key: "Review",
        from_kind: "any",
        channel_connection_id: connectionId,
        channel_conversation_id: conversation,
      });
    const onOld = await add("board:42");
    const elsewhere = await add("board:7");
    const boardOf = async (id: string) =>
      (await automations.findTriggerById(id))?.channel_conversation_id;

    await save({ boardId: "43" });
    expect(await boardOf(onOld.id)).toBe("board:43");
    expect(await boardOf(elsewhere.id)).toBe("board:7");
    // Cleared, it follows whatever board the integration gets next.
    await save({ boardId: null });
    expect(await boardOf(onOld.id)).toBeNull();
  });
});
