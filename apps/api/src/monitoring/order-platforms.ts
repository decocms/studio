/**
 * The commerce platforms the order monitor reads, told apart by where their
 * ingest is installed: one ingest worker, an MCP path per platform. VTEX
 * installs at ORDER_MONITOR_INGEST_URL as configured; Shopify at
 * `/shopify/mcp` and Wake at `/wake/mcp` on the same worker.
 */

import type { OrderMonitorPlatform } from "@decocms/shared/order-monitor";
import { isCustomerLakeConfigured } from "@/customer-lake/client";
import { getSettings } from "@/settings";

/** What the ingest worker reads: the Monitor's store platforms, and GA4 reports, which are never a store. */
export type IngestSource = OrderMonitorPlatform | "ga4";

/** The path each source but VTEX installs at, on the VTEX ingest's origin. */
const INGEST_PATH = {
  shopify: "/shopify/mcp",
  wake: "/wake/mcp",
  ga4: "/ga/mcp",
} as const satisfies Partial<Record<IngestSource, string>>;

type PathPlatform = keyof typeof INGEST_PATH;

export type OrderIngestUrls = { vtex: string } & {
  /** Null when the configured URL gives no second one to tell the platform by. */
  [P in PathPlatform]: string | null;
};

/**
 * The ingest URL of `platform`: `vtexIngestUrl` with its path replaced. Null
 * when that URL doesn't parse as http(s), or already is one of the platforms'
 * paths, where a store's platform could not be told from its install.
 */
export function platformIngestUrl(
  vtexIngestUrl: string,
  platform: PathPlatform,
): string | null {
  let url: URL;
  try {
    url = new URL(vtexIngestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (Object.values(INGEST_PATH).some((p) => p === path)) return null;
  url.pathname = INGEST_PATH[platform];
  return url.toString();
}

/** The ingest URLs the monitor runs on; null while it is off on this deployment. */
export function orderIngestUrls(): OrderIngestUrls | null {
  const vtex = getSettings().orderMonitorIngestUrl;
  if (!vtex || !isCustomerLakeConfigured()) return null;
  return {
    vtex,
    shopify: platformIngestUrl(vtex, "shopify"),
    wake: platformIngestUrl(vtex, "wake"),
    ga4: platformIngestUrl(vtex, "ga4"),
  };
}

/** Every URL a store's ingest install sits at, VTEX's first. */
export function installUrls(urls: OrderIngestUrls): string[] {
  return [urls.vtex, urls.shopify, urls.wake].filter(
    (url): url is string => url !== null,
  );
}

/** The platform an ingest install reads, by the URL it is installed at; null when it is none. */
export function ingestPlatform(
  urls: OrderIngestUrls,
  connectionUrl: string | null,
): OrderMonitorPlatform | null {
  if (connectionUrl === null) return null;
  if (connectionUrl === urls.vtex) return "vtex";
  if (connectionUrl === urls.shopify) return "shopify";
  if (connectionUrl === urls.wake) return "wake";
  return null;
}

/**
 * The key of an ingest's `configuration_state` that holds its binding to the
 * platform's own connection. The ingest worker declares the same keys.
 */
export const INGEST_BINDING_KEY: Record<IngestSource, string> = {
  vtex: "VTEX",
  shopify: "SHOPIFY",
  wake: "WAKE",
  ga4: "GA",
};

/** What an ingest is bound to, as its configuration saves it: the platform connection's id; undefined while unbound. */
export function ingestBoundTo(
  configurationState: Record<string, unknown> | null | undefined,
  platform: IngestSource,
): unknown {
  const binding = configurationState?.[INGEST_BINDING_KEY[platform]];
  return binding && typeof binding === "object" && "value" in binding
    ? binding.value
    : undefined;
}
