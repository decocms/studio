/**
 * The commerce platforms the order monitor reads, told apart by where their
 * ingest is installed: one ingest worker, an MCP path per platform. VTEX
 * installs at ORDER_MONITOR_INGEST_URL as configured; Shopify at
 * `/shopify/mcp` on the same worker.
 */

import type { OrderMonitorPlatform } from "@decocms/shared/order-monitor";
import { isCustomerLakeConfigured } from "@/customer-lake/client";
import { getSettings } from "@/settings";

const SHOPIFY_INGEST_PATH = "/shopify/mcp";

export interface OrderIngestUrls {
  vtex: string;
  /** Null when the configured URL gives no second one to tell Shopify by. */
  shopify: string | null;
}

/**
 * The Shopify ingest's URL: `vtexIngestUrl` with its path replaced. Null when
 * that URL doesn't parse as http(s), or already is the Shopify path, where a
 * store's platform could not be told from its install.
 */
export function shopifyIngestUrl(vtexIngestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(vtexIngestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.pathname.replace(/\/+$/, "") === SHOPIFY_INGEST_PATH) return null;
  url.pathname = SHOPIFY_INGEST_PATH;
  return url.toString();
}

/** The ingest URLs the monitor runs on; null while it is off on this deployment. */
export function orderIngestUrls(): OrderIngestUrls | null {
  const vtex = getSettings().orderMonitorIngestUrl;
  if (!vtex || !isCustomerLakeConfigured()) return null;
  return { vtex, shopify: shopifyIngestUrl(vtex) };
}

/** The platform an ingest install reads, by the URL it is installed at; null when it is neither. */
export function ingestPlatform(
  urls: OrderIngestUrls,
  connectionUrl: string | null,
): OrderMonitorPlatform | null {
  if (connectionUrl === urls.vtex) return "vtex";
  if (urls.shopify !== null && connectionUrl === urls.shopify) return "shopify";
  return null;
}

/**
 * The key of an ingest's `configuration_state` that holds its binding to the
 * platform's own connection. The ingest worker declares the same keys.
 */
export const INGEST_BINDING_KEY: Record<OrderMonitorPlatform, string> = {
  vtex: "VTEX",
  shopify: "SHOPIFY",
};

/** What an ingest is bound to, as its configuration saves it: the platform connection's id; undefined while unbound. */
export function ingestBoundTo(
  configurationState: Record<string, unknown> | null | undefined,
  platform: OrderMonitorPlatform,
): unknown {
  const binding = configurationState?.[INGEST_BINDING_KEY[platform]];
  return binding && typeof binding === "object" && "value" in binding
    ? binding.value
    : undefined;
}
