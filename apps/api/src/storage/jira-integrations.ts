import { randomBytes } from "node:crypto";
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
 * its site's native channel connection (migration 301); the boards it reads
 * are that connection's board conversations (`board:<id>`).
 */

/** The site's host, as migration 301 wrote it to `external_id`. */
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
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  connection_id: string | null;
};

/** A site's cloud id, which an earlier release wrote to `external_id`. */
const CLOUD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A Jira connection's `external_id`, and whether it is known to be its
 * credential's account. It isn't when it names the site (its host or cloud
 * id, as earlier releases wrote it), or when the integration was saved after
 * the connection: `connectSite` writes both at once, an earlier release's
 * only the integration, maybe with another account's credential. Null when
 * the connection has no integration.
 */
export async function jiraConnectionAccount(
  db: Kysely<Database>,
  organizationId: string,
  connectionId: string,
): Promise<{ externalId: string; verified: boolean } | null> {
  const row = await db
    .selectFrom("channels.connections as c")
    .innerJoin("org_jira_integrations as j", "j.connection_id", "c.id")
    .select([
      "c.external_id",
      "j.site_url",
      sql<boolean>`c.updated_at >= j.updated_at`.as("saved"),
    ])
    .where("c.organization_id", "=", organizationId)
    .where("c.id", "=", connectionId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    externalId: row.external_id,
    verified:
      row.saved &&
      row.external_id !== siteHost(row.site_url) &&
      !CLOUD_ID.test(row.external_id),
  };
}

/**
 * Corrects a Jira connection's `external_id` to the account `to`, read with
 * the credential saved at `credentialSavedAt`. Changes nothing when the site
 * was connected again meanwhile: `external_id` is no longer `from`, or, when
 * an earlier release connected it, only the integration is newer.
 */
export async function correctJiraConnectionAccount(
  db: Kysely<Database>,
  organizationId: string,
  connectionId: string,
  params: { from: string; to: string; credentialSavedAt: string },
): Promise<void> {
  await db
    .updateTable("channels.connections as c")
    .from("org_jira_integrations as j")
    .set({
      external_id: params.to,
      // Not now(): an integration saved during this write stays the newer.
      updated_at: sql<Date>`greatest(c.updated_at, j.updated_at)`,
    })
    .whereRef("j.connection_id", "=", "c.id")
    .where("c.organization_id", "=", organizationId)
    .where("c.id", "=", connectionId)
    .where("c.external_id", "=", params.from)
    // `credentialSavedAt` went through a JS Date, which drops microseconds.
    .where(
      sql<boolean>`j.updated_at < ${params.credentialSavedAt}::timestamptz + interval '2 milliseconds'`,
    )
    .execute();
}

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

  /**
   * A Jira site connected as a channel: its validated credential on the
   * org's integration, created, or updated in place when the integration is
   * that same site (its boards stay). Its connection is the one the
   * integration has, else a new one; its `external_id` becomes the
   * credential's account (`externalId`, from `/myself`). Another site already
   * connected is refused: an org has one integration
   * (`UNIQUE (organization_id)`).
   */
  async connectSite(params: {
    organizationId: string;
    siteUrl: string;
    email: string;
    apiToken: string;
    externalId: string;
    createdBy: string;
  }): Promise<OrgJiraIntegration> {
    const encryptedToken = await this.vault.encrypt(params.apiToken);
    const host = siteHost(params.siteUrl);
    return this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${`jira-integration:${params.organizationId}`})::bigint)`.execute(
        trx,
      );
      const existing = await trx
        .selectFrom("org_jira_integrations")
        .select(["id", "connection_id", "site_url"])
        .where("organization_id", "=", params.organizationId)
        .orderBy("created_at", "asc")
        .executeTakeFirst();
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
      // One time on both rows: `jiraConnectionAccount` compares them.
      const now = new Date();
      await trx
        .updateTable("channels.connections")
        .set({ external_id: params.externalId, updated_at: now })
        .where("organization_id", "=", params.organizationId)
        .where("id", "=", connectionId)
        .execute();
      const values = {
        site_url: params.siteUrl,
        email: params.email,
        api_token: encryptedToken,
        connection_id: connectionId,
        updated_at: now,
      };
      const row = existing
        ? await trx
            .updateTable("org_jira_integrations")
            .set(values)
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
      return this.toEntity(row as Row);
    });
  }

  /** The integration behind a channel connection of the org. */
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

  /**
   * Ids of the integrations with a channel connection in an org with
   * `channels_enabled`: the channel sweeps' work list (ids, as
   * `listWithBoardsIds`).
   */
  async listChannelIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("org_jira_integrations as j")
      .innerJoin(
        "organization_settings",
        "organization_settings.organizationId",
        "j.organization_id",
      )
      .select("j.id")
      .where("j.connection_id", "is not", null)
      .where(
        sql<boolean>`organization_settings.flags ->> 'channels_enabled' = 'true'`,
      )
      .orderBy("j.created_at", "asc")
      .execute();
    return rows.map((row) => row.id);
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

  /**
   * The secret Jira signs this integration's webhook deliveries with, made
   * the first time it is asked for and the same from then on.
   */
  async ensureWebhookSigningSecret(organizationId: string): Promise<string> {
    const fresh = await this.vault.encrypt(randomBytes(32).toString("hex"));
    const row = await this.db
      .updateTable("org_jira_integrations")
      .set({
        webhook_signing_secret: sql<string>`coalesce(webhook_signing_secret, ${fresh})`,
      })
      .where("organization_id", "=", organizationId)
      .returning("webhook_signing_secret")
      .executeTakeFirst();
    if (!row?.webhook_signing_secret) {
      throw new Error("Jira is not connected for this organization");
    }
    return this.vault.decrypt(row.webhook_signing_secret);
  }

  /** The secret a delivery's signature is checked against; null until made. */
  async getWebhookSigningSecret(id: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("org_jira_integrations")
      .select("webhook_signing_secret")
      .where("id", "=", id)
      .executeTakeFirst();
    return row?.webhook_signing_secret
      ? this.vault.decrypt(row.webhook_signing_secret)
      : null;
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
   * Ids of the integrations whose channel connection has a board selected
   * (a `board:<id>` conversation not deleted): the `issue_transitioned`
   * sweep's work list. Ids, not entities: a DBOS step's output is
   * persisted, and an entity carries the decrypted token.
   */
  async listWithBoardsIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("org_jira_integrations as j")
      .select("j.id")
      .where("j.connection_id", "is not", null)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("channels.conversations as c")
            .select("c.external_id")
            .whereRef("c.connection_id", "=", "j.connection_id")
            .whereRef("c.organization_id", "=", "j.organization_id")
            .where("c.external_id", "like", "board:%")
            .where("c.deleted_at", "is", null),
        ),
      )
      .orderBy("j.created_at", "asc")
      .execute();
    return rows.map((row) => row.id);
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
