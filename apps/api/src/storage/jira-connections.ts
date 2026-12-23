import { randomBytes } from "node:crypto";
import { type Kysely, sql } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import { ChannelsStorage } from "./channels";
import { CredentialStorage, inTransaction } from "./credentials";
import type { Database, JiraConnection } from "./types";

/** The issue a run's anchor item stands for. */
export interface JiraIssueLink {
  itemId: string;
  jiraIssueId: string;
  jiraIssueKey: string;
}

/** The site's host, which names its connection. */
function siteHost(siteUrl: string): string {
  return new URL(siteUrl).host.toLowerCase();
}

/** The org's Jira connection. A virtual one reads another org's: no row. */
const siteOf = (db: Kysely<Database>, organizationId: string) =>
  db
    .selectFrom("channels.jira_connections as j")
    .innerJoin("channels.connections as c", "c.id", "j.connection_id")
    .select(["connection_id", "webhook_verified_at", "site_url", "email"])
    .where("c.organization_id", "=", organizationId)
    .executeTakeFirst();

/** One writer per org at a time, until the transaction ends. */
const lockOrg = (trx: Kysely<Database>, organizationId: string) =>
  sql`select pg_advisory_xact_lock(hashtext(${`jira-connection:${organizationId}`})::bigint)`.execute(
    trx,
  );

/**
 * An org's Jira site, at most one: a channel connection, whose API token
 * (`api`) and webhook signing secret (`webhook`) are in `credentials`. The
 * boards it reads are its board conversations (`board:<id>`).
 */
export class JiraConnectionStorage {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  /** Null, too, when its token can't be read. */
  async getByOrg(organizationId: string): Promise<JiraConnection | null> {
    const site = await siteOf(this.db, organizationId);
    if (!site) return null;
    const token = await new CredentialStorage(this.db, this.vault).read({
      organizationId,
      connectionId: site.connection_id,
      purpose: "api",
    });
    if (!token) return null;
    return {
      organizationId,
      connectionId: site.connection_id,
      siteUrl: site.site_url,
      email: site.email,
      apiToken: token.secret,
      webhookVerified: site.webhook_verified_at !== null,
    };
  }

  /**
   * Connects a site with a credential the caller checked, or updates the
   * credential when the org has that site already, whose boards stay.
   * `externalId` is the credential's account (`/myself`). Another site is
   * refused. Returns the connection's id.
   */
  async connectSite(params: {
    organizationId: string;
    siteUrl: string;
    email: string;
    apiToken: string;
    externalId: string;
    createdBy: string;
  }): Promise<string> {
    const host = siteHost(params.siteUrl);
    return this.db.transaction().execute(async (trx) => {
      await lockOrg(trx, params.organizationId);
      const existing = await siteOf(trx, params.organizationId);
      if (existing && siteHost(existing.site_url) !== host) {
        throw new Error(
          `This organization already has Jira connected for ${siteHost(existing.site_url)}: disconnect it before connecting another site.`,
        );
      }
      const connectionId =
        existing?.connection_id ??
        (
          await new ChannelsStorage(trx).createNativeConnection(
            params.organizationId,
            {
              source: "jira",
              externalId: params.externalId,
              name: host,
              kind: "api_token",
              createdBy: params.createdBy,
            },
          )
        ).id;
      await trx
        .updateTable("channels.connections")
        .set({
          external_id: params.externalId,
          source_error: null,
          updated_at: new Date(),
        })
        .where("organization_id", "=", params.organizationId)
        .where("id", "=", connectionId)
        .execute();
      const site = { site_url: params.siteUrl, email: params.email };
      await trx
        .insertInto("channels.jira_connections")
        .values({ connection_id: connectionId, ...site })
        .onConflict((oc) => oc.column("connection_id").doUpdateSet(site))
        .execute();
      const { organizationId, apiToken: secret, createdBy } = params;
      await new CredentialStorage(trx, this.vault).save(
        { organizationId, connectionId, purpose: "api" },
        { type: "token", secret, createdBy },
      );
      await new JiraConnectionStorage(trx, this.vault).ensureWebhookSecret(
        organizationId,
        connectionId,
      );
      return connectionId;
    });
  }

  async getByConnection(
    organizationId: string,
    connectionId: string,
  ): Promise<JiraConnection | null> {
    const site = await this.getByOrg(organizationId);
    return site?.connectionId === connectionId ? site : null;
  }

  /** The secret Jira signs the connection's deliveries with, made if missing. */
  async ensureWebhookSecret(
    organizationId: string,
    connectionId: string,
  ): Promise<string> {
    return inTransaction(this.db, async (trx) => {
      await lockOrg(trx, organizationId);
      const credentials = new CredentialStorage(trx, this.vault);
      const use = { organizationId, connectionId, purpose: "webhook" };
      const saved = await credentials.read(use);
      if (saved) return saved.secret;
      const secret = randomBytes(32).toString("hex");
      const made = { type: "webhook" as const, secret, createdBy: null };
      if (!(await credentials.save(use, made))) {
        throw new Error("Jira is not connected for this organization");
      }
      return secret;
    });
  }

  /** What a delivery's signature is checked against; null until made. */
  async getWebhookSecret(
    organizationId: string,
    connectionId: string,
  ): Promise<string | null> {
    const saved = await new CredentialStorage(this.db, this.vault).read({
      organizationId,
      connectionId,
      purpose: "webhook",
    });
    return saved?.secret ?? null;
  }

  /**
   * The boards a channel connection reads: its `board:<id>` conversations
   * not deleted (the board selection), as Jira board ids, in id order.
   */
  async selectedBoardIds(
    organizationId: string,
    connectionId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("channels.conversations")
      .select("external_id")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .where("external_id", "like", "board:%")
      .where("deleted_at", "is", null)
      .orderBy("external_id")
      .execute();
    return rows.flatMap((row) => {
      const id = /^board:(\d+)$/.exec(row.external_id)?.[1];
      return id ? [id] : [];
    });
  }

  async getLinkByIssueId(
    organizationId: string,
    jiraIssueId: string,
  ): Promise<JiraIssueLink | null> {
    const row = await this.db
      .selectFrom("task_board_item_jira_links")
      .select(["item_id", "jira_issue_id", "jira_issue_key"])
      .where("organization_id", "=", organizationId)
      .where("jira_issue_id", "=", jiraIssueId)
      .executeTakeFirst();
    return row ? linkFromRow(row) : null;
  }

  async getLinkByItemId(
    itemId: string,
    organizationId: string,
  ): Promise<JiraIssueLink | null> {
    const row = await this.db
      .selectFrom("task_board_item_jira_links")
      .select(["item_id", "jira_issue_id", "jira_issue_key"])
      .where("item_id", "=", itemId)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    return row ? linkFromRow(row) : null;
  }

  /** Idempotent on the issue: a second caller for the same issue changes
   *  nothing, so both read the same anchor back. */
  async createLink(params: {
    itemId: string;
    organizationId: string;
    jiraIssueId: string;
    jiraIssueKey: string;
  }): Promise<void> {
    await this.db
      .insertInto("task_board_item_jira_links")
      .values({
        item_id: params.itemId,
        organization_id: params.organizationId,
        jira_issue_id: params.jiraIssueId,
        jira_issue_key: params.jiraIssueKey,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /**
   * Claim one transition for dispatch. Exactly one caller gets `true` per
   * (issue, changelog entry) — the webhook and its redelivery can both see the
   * same entry, and only the winner may start the run.
   */
  async claimTrigger(
    organizationId: string,
    jiraIssueId: string,
    changelogId: string,
  ): Promise<boolean> {
    const result = await this.db
      .insertInto("jira_trigger_claims")
      .values({
        organization_id: organizationId,
        jira_issue_id: jiraIssueId,
        changelog_id: changelogId,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();
    return (result.numInsertedOrUpdatedRows ?? 0n) > 0n;
  }
}

function linkFromRow(row: {
  item_id: string;
  jira_issue_id: string;
  jira_issue_key: string;
}): JiraIssueLink {
  return {
    itemId: row.item_id,
    jiraIssueId: row.jira_issue_id,
    jiraIssueKey: row.jira_issue_key,
  };
}
