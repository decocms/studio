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
import { CredentialStorage } from "./credentials";
import { JiraConnectionStorage } from "./jira-connections";

const ORG = "org_1";
const OTHER_ORG = "org_123";
const SITE = "https://example.atlassian.net";
const vault = new CredentialVault("0".repeat(64));

describe("JiraConnectionStorage", () => {
  let database: StudioDatabase;
  let jira: JiraConnectionStorage;
  let channels: ChannelsStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    jira = new JiraConnectionStorage(database.db, vault);
    channels = new ChannelsStorage(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = (
    over: Partial<Parameters<JiraConnectionStorage["connectSite"]>[0]> = {},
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
  const pick = (connectionId: string, id: string) =>
    channels.ensureConversation(ORG, connectionId, {
      id: `board:${id}`,
      kind: "unknown",
    });

  const connections = () =>
    database.db.selectFrom("channels.connections").selectAll().execute();

  const webhookSecret = async (connectionId: string) =>
    (
      await new CredentialStorage(database.db, vault).read({
        organizationId: ORG,
        connectionId,
        purpose: "webhook",
      })
    )?.secret;

  it("connects a site, with its token and signing secret and no board", async () => {
    const connectionId = await connect();
    expect(await connections()).toMatchObject([
      {
        id: connectionId,
        organization_id: ORG,
        source: "jira",
        external_id: "acc-bot",
        name: "example.atlassian.net",
        kind: "api_token",
        created_by: "user_1",
      },
    ]);
    expect(await jira.getByOrg(ORG)).toEqual({
      organizationId: ORG,
      connectionId,
      siteUrl: SITE,
      email: "bot@example.com",
      apiToken: "token",
      webhookVerified: false,
    });
    expect(await webhookSecret(connectionId)).toMatch(/^[0-9a-f]{64}$/);
    expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual([]);
  });

  it("updates the same site in place, keeping its boards and signing secret", async () => {
    const connectionId = await connect();
    const secret = await webhookSecret(connectionId);
    await pick(connectionId, "42");

    const again = await connect({
      email: "new@example.com",
      apiToken: "token-2",
      externalId: "acc-new",
    });

    expect(again).toBe(connectionId);
    expect(await jira.getByConnection(ORG, connectionId)).toMatchObject({
      email: "new@example.com",
      apiToken: "token-2",
    });
    expect(await connections()).toMatchObject([{ external_id: "acc-new" }]);
    expect(await webhookSecret(connectionId)).toBe(secret);
    expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual(["42"]);
  });

  it("keeps one connection under concurrent first saves", async () => {
    const ids = await Promise.all([connect(), connect(), connect()]);
    expect(new Set(ids).size).toBe(1);
    expect(await connections()).toHaveLength(1);
  });

  it("refuses another site until the connection is deleted, which leaves no secret", async () => {
    const connectionId = await connect();
    const other = { siteUrl: "https://other.atlassian.net" };
    await expect(connect(other)).rejects.toThrow(
      /already has Jira connected for example.atlassian.net/,
    );

    await channels.deleteConnection(ORG, connectionId);
    expect(await jira.getByOrg(ORG)).toBeNull();
    expect(
      await database.db.selectFrom("credentials").select("id").execute(),
    ).toEqual([]);

    await connect(other);
    expect((await jira.getByOrg(ORG))?.siteUrl).toBe(other.siteUrl);
  });

  it("makes a missing signing secret once", async () => {
    const connectionId = await connect();
    await new CredentialStorage(database.db, vault).remove({
      organizationId: ORG,
      connectionId,
      purpose: "webhook",
    });
    expect(await webhookSecret(connectionId)).toBeUndefined();

    const make = () => jira.ensureWebhookSecret(ORG, connectionId);
    const [first, second] = await Promise.all([make(), make()]);
    expect(second).toBe(first);
    expect(await webhookSecret(connectionId)).toBe(first);
  });

  it("gives each org its own connection to the same site, which the other can't read", async () => {
    const own = await connect();
    const other = await connect({
      organizationId: OTHER_ORG,
      apiToken: "other-token",
    });
    expect((await jira.getByConnection(ORG, own))?.apiToken).toBe("token");
    expect(await jira.getByConnection(OTHER_ORG, own)).toBeNull();
    expect((await jira.getByConnection(OTHER_ORG, other))?.apiToken).toBe(
      "other-token",
    );
  });

  it("reads the boards selected on the connection: not a deleted one, nor another conversation", async () => {
    const connectionId = await connect();
    for (const id of ["43", "42", "7"]) await pick(connectionId, id);
    await channels.ensureConversation(ORG, connectionId, {
      id: "group-1",
      kind: "group",
    });
    await channels.setConversationsDeleted(
      ORG,
      connectionId,
      ["board:7"],
      true,
    );
    expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual([
      "42",
      "43",
    ]);
    expect(await jira.selectedBoardIds(OTHER_ORG, connectionId)).toEqual([]);
  });
});
