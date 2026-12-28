/**
 * The order ingest a store's connection gets once it has its credentials: the
 * install that feeds the Monitor's order rules. Made when the connection is
 * saved, so a store whose credentials were entered anywhere is watched without
 * a separate "Connect store", and removed with the connection. A VTEX
 * connection always; a Shopify or Wake one only in an org with that platform's
 * flag on (`ORDER_MONITOR_PLATFORM_FLAG`). None without the org's consent.
 * A Google Analytics connection gets its GA4 reports ingest the same way.
 */

import {
  ORDER_MONITOR_PLATFORM_FLAG,
  orderMonitorPlatformName,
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
  type IngestSource,
  ingestBoundTo,
  orderIngestUrls,
} from "./order-platforms";

/** The app a store connection of each platform is made from, by either of its two names. */
export const STORE_APP: Record<
  IngestSource,
  { appId: string; appName: string }
> = {
  vtex: { appId: "deco/vtex", appName: "vtex" },
  shopify: { appId: "deco/shopify", appName: "shopify" },
  wake: { appId: "deco/wake", appName: "wake" },
  ga4: { appId: "deco/google-analytics", appName: "google-analytics" },
};

export const ingestSourceName = (source: IngestSource) =>
  source === "ga4" ? "Google Analytics" : orderMonitorPlatformName(source);

/**
 * What the ingest declares per platform: its binding's type, and the reads of
 * the bound connection it leases from the vault. VTEX keeps its key in the
 * configuration; Shopify keeps the store there, with either a static token on
 * the connection or the app's client credentials beside the store; Wake keeps
 * its admin API token there.
 */
const INGEST = {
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
  wake: {
    bindingType: "wake",
    scopes: [
      `${INGEST_BINDING_KEY.wake}::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
    ],
  },
  ga4: {
    bindingType: "google-analytics",
    scopes: [
      `${INGEST_BINDING_KEY.ga4}::${CREDENTIAL_ACCESS_TOKEN_READ_SCOPE}`,
      `${INGEST_BINDING_KEY.ga4}::${CREDENTIAL_CONFIGURATION_READ_SCOPE}`,
    ],
  },
} satisfies Record<IngestSource, { bindingType: string; scopes: string[] }>;

type StoreConnection = Pick<
  ConnectionEntity,
  "app_id" | "app_name" | "configuration_state" | "connection_token"
>;

const filled = (value: unknown) =>
  typeof value === "string" && value.trim() !== "";

/** The platform `connection` is a store connection of, by its app; null for any other connection. */
function storeApp(
  connection: Pick<ConnectionEntity, "app_id" | "app_name">,
): IngestSource | null {
  // VTEX first, as when it was the only one.
  for (const platform of ["vtex", "shopify", "wake", "ga4"] as const) {
    const { appId, appName } = STORE_APP[platform];
    if (connection.app_id === appId || connection.app_name === appName) {
      return platform;
    }
  }
  return null;
}

/** The source `connection` is (a store platform, or GA4), once it holds what its ingest leases; null otherwise. */
export function storePlatform(
  connection: StoreConnection,
): IngestSource | null {
  const state = connection.configuration_state;
  switch (storeApp(connection)) {
    case "vtex":
      return !!state?.accountName && !!state.appKey && !!state.appToken
        ? "vtex"
        : null;
    case "shopify": {
      // A static Admin API token on the connection, or the app's client
      // credentials in its configuration, which the ingest mints its own
      // short-lived tokens from: an app created since 2026-12-01 has no static
      // one. A client secret beside a token only verifies webhooks.
      const credentials =
        filled(connection.connection_token) ||
        (filled(state?.clientId) && filled(state?.clientSecret));
      return filled(state?.storeDomain) && credentials ? "shopify" : null;
    }
    case "wake":
      return filled(state?.apiToken) ? "wake" : null;
    case "ga4":
      return filled(state?.propertyId) ? "ga4" : null;
    default:
      return null;
  }
}

/**
 * What an ingest that sets the store up at install leases from its store
 * connection: Shopify registers webhooks on one store with one app's
 * credentials, Wake starts reading one account's orders with one token. A
 * VTEX ingest leases its key on every use and needs no second install.
 */
const INSTALL_LEASE: Partial<
  Record<IngestSource, (connection: StoreConnection) => unknown[]>
> = {
  shopify: (connection) => [
    connection.configuration_state?.storeDomain,
    connection.configuration_state?.apiVersion,
    connection.configuration_state?.clientId,
    connection.configuration_state?.clientSecret,
    connection.connection_token,
  ],
  wake: (connection) => [
    connection.configuration_state?.apiToken,
    connection.configuration_state?.account,
  ],
  ga4: (connection) => [connection.configuration_state?.propertyId],
};

/** One per store connection, so two saves racing to install it collide on the id. */
export function orderIngestId(storeConnectionId: string): string {
  return `${storeConnectionId}_order_ingest`;
}

/** Whether the org monitors `platform`'s stores: always for VTEX and GA4, by its flag for the rest. */
async function platformMonitorEnabled(
  ctx: StudioContext,
  organizationId: string,
  platform: IngestSource,
): Promise<boolean> {
  if (platform === "vtex" || platform === "ga4") return true;
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  return orgFlagEnabled(settings?.flags, ORDER_MONITOR_PLATFORM_FLAG[platform]);
}

/** Whether a member allowed the ingestion and nobody took it back. */
export async function ingestionConsented(
  ctx: StudioContext,
  organizationId: string,
): Promise<boolean> {
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  return settings?.ingestion_consent?.granted === true;
}

/**
 * Installs the order ingest on `connection` when it is a store connection with
 * its credentials, the monitor runs on this deployment and the org's plan
 * includes it. Best-effort: the save that calls this has already landed, so a
 * failure (a key the platform rejects, an ingest that is down) is logged, not
 * thrown.
 *
 * `previous` is the connection before the save. When what a Shopify or Wake
 * ingest set up its store with changed (`INSTALL_LEASE`), the ingest already
 * bound is configured again. A VTEX one leases its key on every use and is
 * left as it is. `resume` configures it again regardless: that is what starts
 * a store the ingest paused while consent was off.
 */
export async function provisionOrderIngest(
  ctx: StudioContext,
  params: {
    organization: OrganizationScope;
    userId: string;
    connection: ConnectionEntity;
    previous?: StoreConnection;
    resume?: boolean;
  },
): Promise<void> {
  const platform = storePlatform(params.connection);
  if (!platform) return;
  const ingestUrl = orderIngestUrls()?.[platform];
  if (!ingestUrl) return;
  const { previous, resume = false, ...install } = params;
  const lease = INSTALL_LEASE[platform];
  const next = lease?.(params.connection);
  const reconfigure =
    resume ||
    (lease !== undefined &&
      previous !== undefined &&
      lease(previous).some((value, i) => value !== next?.[i]));
  try {
    if (
      !(await platformMonitorEnabled(ctx, params.organization.id, platform))
    ) {
      return;
    }
    if (!(await orgHasFeature(ctx, params.organization.id, "monitoring"))) {
      return;
    }
    if (!(await ingestionConsented(ctx, params.organization.id))) return;
    await ensureOrderIngest(ctx, {
      ...install,
      platform,
      ingestUrl,
      reconfigure,
    });
  } catch (error) {
    console.error(
      `[order-ingest] installing the order ingest on a ${ingestSourceName(platform)} connection failed`,
      { connectionId: params.connection.id },
      error,
    );
  }
}

/**
 * The order ingests bound to a store connection that was just deleted go with
 * it: left behind, the store would keep being judged on a lake nothing writes
 * to any more, and `orders_drop` would alert on a store that is gone. Deleting
 * an ingest takes its verdicts and forecasts along; the ingest worker stops on
 * its next lease, which Studio now refuses. Best-effort, like the install: the
 * deletion that calls this has already landed.
 */
export async function removeOrderIngests(
  ctx: StudioContext,
  params: {
    organizationId: string;
    connection: Pick<ConnectionEntity, "id" | "app_id" | "app_name">;
  },
): Promise<void> {
  const { organizationId, connection } = params;
  const platform = storeApp(connection);
  if (!platform) return;
  try {
    // The one the save installs, by its id, and any installed another way
    // (the Monitor's own dialog), by the URL it sits at.
    const ingestUrl = orderIngestUrls()?.[platform];
    const [own, installed] = await Promise.all([
      ctx.storage.connections.findById(
        orderIngestId(connection.id),
        organizationId,
      ),
      ingestUrl
        ? ctx.storage.connections
            .list(organizationId, {
              where: {
                field: ["connection_url"],
                operator: "eq",
                value: ingestUrl,
              },
            })
            .then((result) => result.items)
        : [],
    ]);
    const bound = new Set(
      [...(own ? [own] : []), ...installed]
        .filter(
          (c) =>
            ingestBoundTo(c.configuration_state, platform) === connection.id,
        )
        .map((c) => c.id),
    );
    for (const id of bound) {
      await ctx.storage.connections.delete(id);
      invalidateConnectionCaches(id);
    }
  } catch (error) {
    console.error(
      `[order-ingest] removing the order ingest of a deleted ${ingestSourceName(platform)} connection failed`,
      { connectionId: connection.id },
      error,
    );
  }
}

/**
 * The install itself, past the deployment, flag and plan gates: reuses an
 * ingest already bound to this store connection or an unbound one, else
 * creates one, then saves its binding, which leases the store's credentials
 * and has the ingest register the store's order hook. An ingest already bound
 * is left alone unless `reconfigure` asks for that save again. An ingest
 * created here that fails to bind is deleted, so no store lists that never
 * gets data; one that was there before a failed save stays, with its grants.
 */
async function ensureOrderIngest(
  ctx: StudioContext,
  params: {
    organization: OrganizationScope;
    userId: string;
    connection: ConnectionEntity;
    platform: IngestSource;
    ingestUrl: string;
    reconfigure: boolean;
  },
): Promise<void> {
  const {
    organization,
    userId,
    connection: store,
    platform,
    ingestUrl,
    reconfigure,
  } = params;
  const boundTo = (ingest: ConnectionEntity) =>
    ingestBoundTo(ingest.configuration_state, platform);
  const { items: ingests } = await ctx.storage.connections.list(
    organization.id,
    { where: { field: ["connection_url"], operator: "eq", value: ingestUrl } },
  );
  const bound = ingests.find((c) => boundTo(c) === store.id);
  if (bound && !reconfigure) return;

  let ingest = bound ?? ingests.find((c) => boundTo(c) === undefined);
  const created = !ingest;
  if (!ingest) {
    const id = orderIngestId(store.id);
    try {
      ingest = await ctx.storage.connections.createNew({
        id,
        organization_id: organization.id,
        created_by: userId,
        title: `${ingestSourceName(platform)} ${platform === "ga4" ? "reports" : "order monitoring"}`,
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
