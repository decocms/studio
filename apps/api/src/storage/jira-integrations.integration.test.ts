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
    over: Partial<Parameters<JiraIntegrationStorage["connectSite"]>[0]> = {},
  ) =>
    jira.connectSite({
      organizationId: ORG,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      externalId: "example.atlassian.net",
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
      external_id: "example.atlassian.net",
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

  it("lists every connected site for the channel sweeps, but a deleted org's", async () => {
    const own = await save();
    const other = await save({ organizationId: OTHER_ORG });
    expect((await jira.listChannelIds()).sort()).toEqual(
      [own.id, other.id].sort(),
    );
    await database.db
      .updateTable("organization")
      .set({ metadata: JSON.stringify({ archived: true }) })
      .where("id", "=", OTHER_ORG)
      .execute();
    expect(await jira.listChannelIds()).toEqual([own.id]);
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
