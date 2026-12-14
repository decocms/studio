/**
 * What the native webhook route (`api/routes/channels-native-webhook.ts`)
 * reads and writes outside a provider: the connection a delivery names, and
 * the deliveries it already took in (`channels.webhook_deliveries`).
 */
import { type Kysely, sql } from "kysely";
import type { Database } from "./types";

/** How long a delivery's id is remembered. */
const DELIVERY_RETENTION = "7 days";

export interface WebhookConnection {
  id: string;
  organizationId: string;
  source: string;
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
          organization: {
            id: row.organization_id,
            slug: row.organization_slug,
            name: row.organization_name,
            metadata: row.organization_metadata,
          },
        }
      : null;
  }

  /**
   * Takes a delivery in: false when the connection already took it. Drops
   * the connection's ids older than the retention first.
   */
  async claimDelivery(
    connectionId: string,
    deliveryId: string,
  ): Promise<boolean> {
    await this.db
      .deleteFrom("channels.webhook_deliveries")
      .where("connection_id", "=", connectionId)
      .where(
        "received_at",
        "<",
        sql<Date>`now() - ${sql.lit(DELIVERY_RETENTION)}::interval`,
      )
      .execute();
    const claimed = await this.db
      .insertInto("channels.webhook_deliveries")
      .values({ connection_id: connectionId, delivery_id: deliveryId })
      .onConflict((oc) =>
        oc.columns(["connection_id", "delivery_id"]).doNothing(),
      )
      .returning("delivery_id")
      .executeTakeFirst();
    return claimed !== undefined;
  }

  /** Forgets a delivery that failed, so its redelivery is taken in. */
  async releaseDelivery(
    connectionId: string,
    deliveryId: string,
  ): Promise<void> {
    await this.db
      .deleteFrom("channels.webhook_deliveries")
      .where("connection_id", "=", connectionId)
      .where("delivery_id", "=", deliveryId)
      .execute();
  }
}
