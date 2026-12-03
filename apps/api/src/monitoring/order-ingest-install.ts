/**
 * The order ingest a store's connection gets once it has its credentials: the
 * install that feeds the Monitor's order rules. Made when the connection is
 * saved, so a store whose credentials were entered anywhere is watched without
 * a separate "Connect store". A VTEX connection always; a Shopify one only in
 * an org with `order_monitor_shopify` on.
 */

import {
  orderMonitorPlatformName,
  type OrderMonitorPlatform,
} from "@decocms/shared/order-monitor";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { ConnectionEntity } from "@decocms/shared/sdk";
import { orgHasFeature } from "@/core/plan-feature-gate";
import type { OrganizationScope, StudioContext } from "@/core/studio-context";
import { invalidateConnectionCaches } from "@/mcp-clients/mcp-cache-invalidation";
import {
  CREDENTIAL_ACCESS_TOKEN_READ_SCOPE,
  CREDENTIAL_CONFIGURATION_READ_SCOPE,
} from "@/storage/connection-credential-vault";
import { validateConfiguration } from "@/tools/connection/credential-grants";
import { saveConnectionWithConfiguration } from "@/tools/connection/save-configuration";
import {
  INGEST_BINDING_KEY,
  ingestBoundTo,
  orderIngestUrls,
} from "./order-platforms";

const VTEX_APP_ID = "deco/vtex";
const SHOPIFY_APP_ID = "deco/shopify";

/**
 * What the ingest declares per platform: its binding's type, and the reads of
 * the bound connection it leases from the vault. VTEX keeps its key in the
 * configuration; Shopify keeps the store there, with either a static token on
 * the connection or the app's client credentials beside the store.
 */
const INGEST: Record<
  OrderMonitorPlatform,
  { bindingType: string; scopes: string[] }
> = {
  vtex: {
    bindingType: "vtex",
    scopes: [
      `${INGEST_BINDING_KEY.vtex}::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
    ],
  },
  shopify: {
    bindingType: "shopify",
    scopes: [
      `${INGEST_BINDING_KEY.shopify}::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
      `${INGEST_BINDING_KEY.shopify}::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
    ],
  },
};

type StoreConnection = Pick<
  ConnectionEntity,
  "app_id" | "app_name" | "configuration_state" | "connection_token"
>;

const filled = (value: unknown) =>
  typeof value === "string" && value.trim() !== "";

/** The platform `connection` is a store of, once it holds what its ingest leases; null otherwise. */
export function storePlatform(
  connection: StoreConnection,
): OrderMonitorPlatform | null {
  const state = connection.configuration_state;
  if (connection.app_id === VTEX_APP_ID || connection.app_name === "vtex") {
    return !!state?.accountName && !!state.appKey && !!state.appToken
      ? "vtex"
      : null;
  }
  if (
    connection.app_id === SHOPIFY_APP_ID ||
    connection.app_name === "shopify"
  ) {
    // A static Admin API token on the connection, or the app's client
    // credentials in its configuration, which the ingest mints its own
    // short-lived tokens from: an app created since 2026-12-01 has no static one.
    const credentials =
      filled(connection.connection_token) ||
      (filled(state?.clientId) && filled(state?.clientSecret));
    return filled(state?.storeDomain) && credentials ? "shopify" : null;
  }
  return null;
}

/** One per store connection, so two saves racing to install it collide on the id. */
export function orderIngestId(storeConnectionId: string): string {
  return `${storeConnectionId}_order_ingest`;
}

async function shopifyMonitorEnabled(
  ctx: StudioContext,
  organizationId: string,
): Promise<boolean> {
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  return orgFlagEnabled(settings?.flags, "order_monitor_shopify");
}

/**
 * Installs the order ingest on `connection` when it is a store connection with
 * its credentials, the monitor runs on this deployment and the org's plan
 * includes it. Best-effort: the save that calls this has already landed, so a
 * failure (a key the platform rejects, an ingest that is down) is logged, not
 * thrown.
 */
export async function provisionOrderIngest(
  ctx: StudioContext,
  params: {
    organization: OrganizationScope;
    userId: string;
    connection: ConnectionEntity;
  },
): Promise<void> {
  const platform = storePlatform(params.connection);
  if (!platform) return;
  const ingestUrl = orderIngestUrls()?.[platform];
  if (!ingestUrl) return;
  try {
    if (
      platform === "shopify" &&
      !(await shopifyMonitorEnabled(ctx, params.organization.id))
    ) {
      return;
    }
    if (!(await orgHasFeature(ctx, params.organization.id, "monitoring"))) {
      return;
    }
    await ensureOrderIngest(ctx, { ...params, platform, ingestUrl });
  } catch (error) {
    console.error(
      `[order-ingest] installing the order ingest on a ${orderMonitorPlatformName(platform)} connection failed`,
      { connectionId: params.connection.id },
      error,
    );
  }
}

/**
 * The org's Shopify connections get their ingest: what turning
 * `order_monitor_shopify` on does, since the flag kept every save of them so
 * far from installing one. Each install is `provisionOrderIngest`, which skips
 * a connection without its credentials or with an ingest already; never throws.
 */
export async function provisionShopifyOrderIngests(
  ctx: StudioContext,
  params: { organization: OrganizationScope; userId: string },
): Promise<void> {
  try {
    const { items } = await ctx.storage.connections.list(
      params.organization.id,
      {
        where: {
          operator: "or",
          conditions: [
            { field: ["app_id"], operator: "eq", value: SHOPIFY_APP_ID },
            { field: ["app_name"], operator: "eq", value: "shopify" },
          ],
        },
      },
    );
    for (const connection of items) {
      if (connection.status !== "active") continue;
      await provisionOrderIngest(ctx, { ...params, connection });
    }
  } catch (error) {
    console.error(
      "[order-ingest] installing the order ingest on the org's Shopify connections failed",
      { organizationId: params.organization.id },
      error,
    );
  }
}

/**
 * The install itself, past the deployment, flag and plan gates: reuses an
 * ingest already bound to this store connection (no-op) or an unbound one,
 * else creates one, then saves its binding, which leases the store's
 * credentials and has the ingest register the store's order hook. An ingest
 * created here that fails to bind is deleted, so no store lists that never
 * gets data.
 */
async function ensureOrderIngest(
  ctx: StudioContext,
  params: {
    organization: OrganizationScope;
    userId: string;
    connection: ConnectionEntity;
    platform: OrderMonitorPlatform;
    ingestUrl: string;
  },
): Promise<void> {
  const {
    organization,
    userId,
    connection: store,
    platform,
    ingestUrl,
  } = params;
  const boundTo = (ingest: ConnectionEntity) =>
    ingestBoundTo(ingest.configuration_state, platform);
  const { items: ingests } = await ctx.storage.connections.list(
    organization.id,
    { where: { field: ["connection_url"], operator: "eq", value: ingestUrl } },
  );
  if (ingests.some((c) => boundTo(c) === store.id)) return;

  let ingest = ingests.find((c) => boundTo(c) === undefined);
  const created = !ingest;
  if (!ingest) {
    const id = orderIngestId(store.id);
    try {
      ingest = await ctx.storage.connections.createNew({
        id,
        organization_id: organization.id,
        created_by: userId,
        title: `${orderMonitorPlatformName(platform)} order monitoring`,
        connection_type: "HTTP",
        connection_url: ingestUrl,
        connection_token: null,
        tools: null,
      });
    } catch (error) {
      // Another save of this store connection is installing it.
      if (await ctx.storage.connections.findById(id, organization.id)) return;
      throw error;
    }
  }

  const { bindingType, scopes } = INGEST[platform];
  const state = {
    [INGEST_BINDING_KEY[platform]]: { __type: bindingType, value: store.id },
  };
  try {
    await validateConfiguration(state, scopes, organization.id, ctx);
    const bound = await saveConnectionWithConfiguration(ctx, {
      organization,
      userId,
      existing: ingest,
      update: {
        configuration_state: state,
        configuration_scopes: scopes,
        updated_by: userId,
      },
      configurationChanged: true,
    });
    invalidateConnectionCaches(bound.id);
  } catch (error) {
    if (created) await ctx.storage.connections.delete(ingest.id);
    throw error;
  }
}
