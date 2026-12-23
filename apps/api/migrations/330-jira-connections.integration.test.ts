/**
 * Migration 330 copies each `org_jira_integrations` row that has a connection
 * to the connection's own tables: its site and account, its API token and,
 * when there is one, its webhook signing secret.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { CredentialVault } from "../src/encryption/credential-vault";
import { ChannelsStorage } from "../src/storage/channels";
import { CredentialStorage } from "../src/storage/credentials";
import { JiraConnectionStorage } from "../src/storage/jira-connections";
import { up } from "./330-jira-connections";

const vault = new CredentialVault("0".repeat(64));

describe("migration 330 — Jira connections", () => {
  let database: StudioDatabase;
  let jira: JiraConnectionStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    jira = new JiraConnectionStorage(database.db, vault);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const migrate = () => up(database.db as unknown as Kysely<unknown>);

  /** An org's integration as the release before 330 stored it. */
  const integration = async (
    org: string,
    secrets: { token: string; webhook: string | null },
    connected = true,
  ) => {
    const connectionId = connected
      ? (
          await new ChannelsStorage(database.db).createNativeConnection(org, {
            source: "jira",
            externalId: `account-${org}`,
            name: "example.atlassian.net",
            kind: "api_token",
            createdBy: "user_1",
          })
        ).id
      : null;
    await sql`
      INSERT INTO org_jira_integrations
        (organization_id, site_url, email, api_token, created_by,
         connection_id, webhook_signing_secret)
      VALUES (${org}, 'https://example.atlassian.net', 'bot@example.com',
        ${await vault.encrypt(secrets.token)}, 'user_1', ${connectionId},
        ${secrets.webhook && (await vault.encrypt(secrets.webhook))})
    `.execute(database.db);
    return connectionId ?? "";
  };

  const webhookSecret = async (organizationId: string, connectionId: string) =>
    (
      await new CredentialStorage(database.db, vault).read({
        organizationId,
        connectionId,
        purpose: "webhook",
      })
    )?.secret;

  const copied = async () => ({
    sites: await database.db
      .selectFrom("channels.jira_connections")
      .selectAll()
      .orderBy("connection_id")
      .execute(),
    credentials: await database.db
      .selectFrom("credentials")
      .selectAll()
      .orderBy("id")
      .execute(),
    links: await database.db
      .selectFrom("channels.credential_links")
      .selectAll()
      .orderBy("connection_id")
      .orderBy("purpose")
      .execute(),
  });

  it("copies the site, the token and the signing secret, when there is one, once", async () => {
    const signed = await integration("org_1", { token: "t1", webhook: "s1" });
    const unsigned = await integration("org_123", {
      token: "t2",
      webhook: null,
    });
    await migrate();

    expect(await jira.getByOrg("org_1")).toEqual({
      organizationId: "org_1",
      connectionId: signed,
      siteUrl: "https://example.atlassian.net",
      email: "bot@example.com",
      apiToken: "t1",
      webhookVerified: false,
    });
    expect(await webhookSecret("org_1", signed)).toBe("s1");
    expect((await jira.getByOrg("org_123"))?.apiToken).toBe("t2");
    expect(await webhookSecret("org_123", unsigned)).toBeUndefined();

    // Run again after a token was replaced: nothing changes.
    await jira.connectSite({
      organizationId: "org_1",
      siteUrl: "https://example.atlassian.net",
      email: "bot@example.com",
      apiToken: "t3",
      externalId: "account-org_1",
      createdBy: "user_1",
    });
    const before = await copied();
    await migrate();
    expect(await copied()).toEqual(before);
    expect((await jira.getByOrg("org_1"))?.apiToken).toBe("t3");
  });

  it("leaves an integration with no connection where it is", async () => {
    await integration("org_1", { token: "t1", webhook: "s1" }, false);
    await migrate();
    expect(await copied()).toEqual({ sites: [], credentials: [], links: [] });
  });
});
