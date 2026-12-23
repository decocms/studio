/**
 * What the native webhook route (`api/routes/channels-native-webhook.ts`)
 * and its run's `parse` step read outside a provider: the connection a
 * delivery names. A delivery is taken in once by its run's id
 * (`startNativeChannelEvent`); `channels.webhook_deliveries`, where its id
 * was claimed before, is no longer written.
 */
import type { Kysely } from "kysely";
import type { Database } from "./types";

export interface WebhookConnection {
  id: string;
  organizationId: string;
  source: string;
  webhookVerified: boolean;
  organization: {
    id: string;
    slug: string;
    name: string;
    metadata: string | null;
  };
}

export class ChannelWebhookStorage {
  constructor(private readonly db: Kysely<Database>) {}

  /** The connection with its organization; null for a virtual one. */
  async connection(connectionId: string): Promise<WebhookConnection | null> {
    const row = await this.db
      .selectFrom("channels.connections as c")
      .innerJoin("organization as o", "o.id", "c.organization_id")
      .select([
        "c.id",
        "c.organization_id",
        "c.source",
        "c.webhook_verified_at",
        "o.slug as organization_slug",
        "o.name as organization_name",
        "o.metadata as organization_metadata",
      ])
      .where("c.id", "=", connectionId)
      .where("c.virtual_origin_id", "is", null)
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          organizationId: row.organization_id,
          source: row.source,
          webhookVerified: row.webhook_verified_at !== null,
          organization: {
            id: row.organization_id,
            slug: row.organization_slug,
            name: row.organization_name,
            metadata: row.organization_metadata,
          },
        }
      : null;
  }

  /** The source proved it calls the connection's webhook. */
  async markVerified(connectionId: string): Promise<void> {
    await this.db
      .updateTable("channels.connections")
      .set({ webhook_verified_at: new Date() })
      .where("id", "=", connectionId)
      .where("webhook_verified_at", "is", null)
      .execute();
  }
}
