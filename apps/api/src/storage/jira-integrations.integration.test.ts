import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ChannelsStorage } from "./channels";
import {
  correctJiraConnectionAccount,
  JiraIntegrationStorage,
  jiraConnectionAccount,
} from "./jira-integrations";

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
    over: Partial<Parameters<JiraIntegrationStorage["connectSite"]>[0]> = {},
  ) =>
    jira.connectSite({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      externalId: "acc-bot",
      createdBy: "user_1",
      ...over,
    });

  /** A board picked on the connection (`save_board_selection`). */
  const pick = (organizationId: string, connectionId: string, id: string) =>
    new ChannelsStorage(database.db).ensureConversation(
      organizationId,
      connectionId,
      { id: `board:${id}`, kind: "unknown" },
    );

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

  it("creates the site's connection, linked, with no board", async () => {
    const saved = await save();
    const [connection, ...rest] = await connections();
    expect(rest).toEqual([]);
    expect(connection).toMatchObject({
      organization_id: ORG,
      source: "jira",
      external_id: "acc-bot",
      name: "example.atlassian.net",
      kind: "api_token",
      created_by: "user_1",
    });
    expect(saved.connectionId).toBe(connection?.id ?? "");
    expect(await jira.selectedBoardIds(ORG, saved.connectionId ?? "")).toEqual(
      [],
    );
  });

  it("updates the same site in place, keeping its connection and boards", async () => {
    const first = await save();
    await pick(ORG, first.connectionId ?? "", "42");
    const second = await save({ apiToken: "token-2" });
    expect(second.id).toBe(first.id);
    expect(second.connectionId).toBe(first.connectionId);
    expect(second.apiToken).toBe("token-2");
    expect(await connections()).toHaveLength(1);
    expect(await jira.selectedBoardIds(ORG, second.connectionId ?? "")).toEqual(
      ["42"],
    );
  });

  it("names the connection by the credential's account, and by another's when it is connected again", async () => {
    const id = (await save()).connectionId ?? "";
    const account = () => jiraConnectionAccount(database.db, ORG, id);
    expect(await account()).toEqual({ externalId: "acc-bot", verified: true });
    await save({ email: "other@example.com", externalId: "acc-other" });
    expect(await account()).toEqual({
      externalId: "acc-other",
      verified: true,
    });
    // Read with the credential just replaced: changes nothing.
    await correctJiraConnectionAccount(database.db, ORG, id, {
      from: "acc-bot",
      to: "acc-late",
      credentialSavedAt: new Date().toISOString(),
    });
    expect(await account()).toEqual({
      externalId: "acc-other",
      verified: true,
    });
  });

  it("tells an external_id an earlier release wrote, and corrects it for good", async () => {
    const id = (await save()).connectionId ?? "";
    const account = () => jiraConnectionAccount(database.db, ORG, id);
    const savedAt = async () =>
      (await jira.getByConnection(ORG, id))?.updatedAt ?? "";
    const correct = async (from: string) => {
      await correctJiraConnectionAccount(database.db, ORG, id, {
        from,
        to: "712020:00000000-0000-4000-8000-000000000001",
        credentialSavedAt: await savedAt(),
      });
      expect(await account()).toEqual({
        externalId: "712020:00000000-0000-4000-8000-000000000001",
        verified: true,
      });
    };
    for (const site of [
      "example.atlassian.net",
      "00000000-0000-4000-8000-000000000042",
    ]) {
      await database.db
        .updateTable("channels.connections")
        .set({ external_id: site })
        .where("id", "=", id)
        .execute();
      expect(await account()).toEqual({ externalId: site, verified: false });
      await correct(site);
    }
    // An earlier release connecting again saves only the integration.
    const before = await savedAt();
    await database.db
      .updateTable("org_jira_integrations")
      .set({
        email: "other@example.com",
        updated_at: new Date(Date.now() + 1000),
      })
      .where("connection_id", "=", id)
      .execute();
    const stale = await account();
    expect(stale?.verified).toBe(false);
    // Read with the credential it replaced: changes nothing.
    await correctJiraConnectionAccount(database.db, ORG, id, {
      from: stale?.externalId ?? "",
      to: "acc-late",
      credentialSavedAt: before,
    });
    expect(await account()).toEqual(stale);
    await correct(stale?.externalId ?? "");
  });

  it("keeps one integration under concurrent first saves", async () => {
    const saved = await Promise.all([save(), save(), save()]);
    expect(new Set(saved.map((s) => s.id)).size).toBe(1);
    expect(await connections()).toHaveLength(1);
  });

  it("refuses another site while one is connected", async () => {
    await save();
    await expect(
      save({ siteUrl: "https://other.atlassian.net" }),
    ).rejects.toThrow(/already has Jira connected for example.atlassian.net/);
  });

  it("reads the boards selected on the connection: not a deleted one, nor another conversation", async () => {
    const { connectionId } = await save();
    const id = connectionId ?? "";
    await pick(ORG, id, "43");
    await pick(ORG, id, "42");
    await pick(ORG, id, "7");
    await new ChannelsStorage(database.db).ensureConversation(ORG, id, {
      id: "group-1",
      kind: "group",
    });
    await new ChannelsStorage(database.db).setConversationsDeleted(
      ORG,
      id,
      ["board:7"],
      true,
    );
    expect(await jira.selectedBoardIds(ORG, id)).toEqual(["42", "43"]);
    expect(await jira.selectedBoardIds(OTHER_ORG, id)).toEqual([]);
  });

  it("lists for the sweep only the integrations whose connection has a board", async () => {
    const own = await save();
    const other = await save({ organizationId: OTHER_ORG });
    expect(await jira.listWithBoardsIds()).toEqual([]);
    await pick(OTHER_ORG, other.connectionId ?? "", "42");
    expect(await jira.listWithBoardsIds()).toEqual([other.id]);
    await pick(ORG, own.connectionId ?? "", "42");
    expect((await jira.listWithBoardsIds()).sort()).toEqual(
      [own.id, other.id].sort(),
    );
    await new ChannelsStorage(database.db).setConversationsDeleted(
      OTHER_ORG,
      other.connectionId ?? "",
      ["board:42"],
      true,
    );
    expect(await jira.listWithBoardsIds()).toEqual([own.id]);
  });

  it("makes the webhook's signing secret once, and reads it back", async () => {
    const saved = await save();
    expect(await jira.getWebhookSigningSecret(saved.id)).toBeNull();
    const secret = await jira.ensureWebhookSigningSecret(ORG);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await jira.ensureWebhookSigningSecret(ORG)).toBe(secret);
    expect(await jira.getWebhookSigningSecret(saved.id)).toBe(secret);
  });

  it("gives each org its own connection to the same site", async () => {
    await save();
    await save({ organizationId: OTHER_ORG });
    expect(
      (await connections()).map((c) => [c.organization_id, c.external_id]),
    ).toEqual([
      [ORG, "acc-bot"],
      [OTHER_ORG, "acc-bot"],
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
    const own = await save();
    await pick(ORG, own.connectionId ?? "", "42");
    await save({ organizationId: OTHER_ORG });
    expect(await jira.delete(ORG)).toBe(true);
    expect(await jira.getByOrg(ORG)).toBeNull();
    expect((await connections()).map((c) => c.organization_id)).toEqual([
      OTHER_ORG,
    ]);
    expect(await jira.delete(ORG)).toBe(false);
  });
});
