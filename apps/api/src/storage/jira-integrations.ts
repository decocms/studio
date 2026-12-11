import { type Kysely, sql } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import { ChannelsStorage } from "./channels";
import type { Database, OrgJiraIntegration } from "./types";

/** The issue a run's anchor item stands for. */
export interface JiraIssueLink {
  itemId: string;
  jiraIssueId: string;
  jiraIssueKey: string;
}

/**
 * Per-org Jira Cloud integration configs (see migration 171). One row per
 * org; the API token is vault-encrypted at rest and decrypted on read — the
 * server spends it, tools must never echo it. Each row is the credential of
 * its site's native channel connection (migration 301), which saving keeps
 * in step.
 */

/** The site's channel account id: its host, as migration 301 writes it. */
function siteHost(siteUrl: string): string {
  return new URL(siteUrl).host.toLowerCase();
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

type Row = {
  id: string;
  organization_id: string;
  site_url: string;
  email: string;
  api_token: string;
  board_id: string | null;
  board_name: string | null;
  webhook_secret: string;
  enabled: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  connection_id: string | null;
};

export class JiraIntegrationStorage {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  private async toEntity(row: Row): Promise<OrgJiraIntegration> {
    return {
      id: row.id,
      organizationId: row.organization_id,
      siteUrl: row.site_url,
      email: row.email,
      apiToken: await this.vault.decrypt(row.api_token),
      boardId: row.board_id,
      boardName: row.board_name,
      webhookSecret: row.webhook_secret,
      enabled: row.enabled,
      createdBy: row.created_by,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      connectionId: row.connection_id,
    };
  }

  async getByOrg(organizationId: string): Promise<OrgJiraIntegration | null> {
    const row = await this.db
      .selectFrom("org_jira_integrations")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    return row ? this.toEntity(row as Row) : null;
  }

  /** The credential behind one of the org's Jira channel connections. */
  async getByConnection(
    organizationId: string,
    connectionId: string,
  ): Promise<OrgJiraIntegration | null> {
    const row = await this.db
      .selectFrom("org_jira_integrations")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .executeTakeFirst();
    return row ? this.toEntity(row as Row) : null;
  }

  /** The org's integrations that have a connection and a board, without
   *  decrypting their tokens. */
  async listChannelBoards(
    organizationId: string,
  ): Promise<Array<{ connectionId: string; boardId: string }>> {
    const rows = await this.db
      .selectFrom("org_jira_integrations")
      .select(["connection_id", "board_id"])
      .where("organization_id", "=", organizationId)
      .where("connection_id", "is not", null)
      .where("board_id", "is not", null)
      .orderBy("created_at", "asc")
      .execute();
    return rows.flatMap((r) =>
      r.connection_id && r.board_id
        ? [{ connectionId: r.connection_id, boardId: r.board_id }]
        : [],
    );
  }

  /**
   * Full-value upsert (one integration per org) — callers merge partials.
   * Also ensures the site's channel connection and, with a board, the
   * board's conversation. A new site gets a new connection and the old one
   * goes: a board id names a board of one site only. A new board on the same
   * site takes the triggers that watched the previous one along, as the
   * page that saves it shows one board's automations.
   */
  async upsert(params: {
    organizationId: string;
    siteUrl: string;
    email: string;
    apiToken: string;
    boardId: string | null;
    boardName: string | null;
    enabled: boolean;
    createdBy: string;
  }): Promise<OrgJiraIntegration> {
    const encryptedToken = await this.vault.encrypt(params.apiToken);
    const host = siteHost(params.siteUrl);
    const row = await this.db.transaction().execute(async (trx) => {
      // Before the first save there is no row to lock FOR UPDATE.
      await sql`select pg_advisory_xact_lock(hashtext(${`jira-integration:${params.organizationId}`})::bigint)`.execute(
        trx,
      );
      const existing = await trx
        .selectFrom("org_jira_integrations")
        .select(["id", "connection_id", "board_id"])
        .where("organization_id", "=", params.organizationId)
        .orderBy("created_at", "asc")
        .executeTakeFirst();
      const channels = new ChannelsStorage(trx);
      const connection = await channels.createNativeConnection(
        params.organizationId,
        {
          source: "jira",
          externalId: host,
          name: host,
          kind: "api_token",
          createdBy: params.createdBy,
        },
      );
      if (params.boardId) {
        await channels.ensureConversation(
          params.organizationId,
          connection.id,
          // Ingestion reads the board's type.
          {
            id: `board:${params.boardId}`,
            kind: "unknown",
            title: params.boardName,
          },
        );
      }
      const values = {
        site_url: params.siteUrl,
        email: params.email,
        api_token: encryptedToken,
        board_id: params.boardId,
        board_name: params.boardName,
        enabled: params.enabled,
        connection_id: connection.id,
      };
      const saved = existing
        ? await trx
            .updateTable("org_jira_integrations")
            .set({ ...values, updated_at: new Date() })
            .where("id", "=", existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto("org_jira_integrations")
            .values({
              ...values,
              organization_id: params.organizationId,
              created_by: params.createdBy,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
      if (
        existing?.connection_id === connection.id &&
        existing.board_id &&
        existing.board_id !== params.boardId
      ) {
        await trx
          .updateTable("automation_triggers")
          .set({
            channel_conversation_id: params.boardId
              ? `board:${params.boardId}`
              : null,
          })
          .where("type", "=", "jira_transition")
          .where("channel_connection_id", "=", connection.id)
          .where("channel_conversation_id", "=", `board:${existing.board_id}`)
          .execute();
      }
      if (existing?.connection_id && existing.connection_id !== connection.id) {
        await channels.deleteConnection(
          params.organizationId,
          existing.connection_id,
        );
      }
      return saved;
    });
    return this.toEntity(row as Row);
  }

  /** Webhook-route lookup — the secret IS the authentication, so this is the
   *  only method keyed by something other than the org. */
  async getByWebhookSecret(secret: string): Promise<OrgJiraIntegration | null> {
    const row = await this.db
      .selectFrom("org_jira_integrations")
      .selectAll()
      .where("webhook_secret", "=", secret)
      .executeTakeFirst();
    return row ? this.toEntity(row as Row) : null;
  }

  /** Also deletes its channel connection, which can't act without it. */
  async delete(organizationId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const rows = await trx
        .deleteFrom("org_jira_integrations")
        .where("organization_id", "=", organizationId)
        .returning("connection_id")
        .execute();
      const channels = new ChannelsStorage(trx);
      for (const { connection_id } of rows) {
        if (connection_id) {
          await channels.deleteConnection(organizationId, connection_id);
        }
      }
      return rows.length > 0;
    });
  }

  async getById(id: string): Promise<OrgJiraIntegration | null> {
    const row = await this.db
      .selectFrom("org_jira_integrations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? this.toEntity(row as Row) : null;
  }

  /**
   * Ids of every enabled integration — the safety-net poll's work list. Ids,
   * not entities: a DBOS step's output is persisted, and an entity carries
   * the decrypted token.
   */
  async listEnabledIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("org_jira_integrations")
      .select("id")
      .where("enabled", "=", true)
      .orderBy("created_at", "asc")
      .execute();
    return rows.map((row) => row.id);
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
   * (issue, changelog entry) — the webhook, its redelivery and the poll can all
   * see the same entry, and only the winner may start the run.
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
