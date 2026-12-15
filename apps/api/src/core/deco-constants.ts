/**
 * Deco-specific Constants
 *
 * Constants and utilities for Deco-hosted MCPs and integrations.
 */

/** Deco CMS API host for detecting deco-hosted MCPs */
const DECO_CMS_API_HOST = "api.decocms.com";

/**
 * Check if a connection URL is a deco-hosted MCP.
 * Used to determine if smart OAuth params should be added.
 */
export function isDecoHostedMcp(connectionUrl: string | null): boolean {
  if (!connectionUrl) return false;
  try {
    const url = new URL(connectionUrl);
    return url.host === DECO_CMS_API_HOST;
  } catch {
    return false;
  }
}

/**
 * Registrable domains whose hosts are run by deco: Studio and the decocms MCP
 * apps (`*.decocms.com`), internal MCP apps such as control-plane and
 * system-health (`*.infra.deco.cx`, `*.deco.cx`), and deco-hosted apps
 * (`sites-*.deco.site`). Tunnels (`deco.host`) and CDN/asset domains are left
 * out on purpose.
 */
const DECO_OWNED_DOMAINS = ["decocms.com", "deco.cx", "deco.site"] as const;

/**
 * Check if a URL's hostname is a deco-owned domain or one of its subdomains.
 * Uses exact suffix matching on the parsed hostname, so `evildecocms.com` and
 * `decocms.com.evil.com` do not match.
 */
export function isDecoOwnedHost(url: string | URL | null | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = (typeof url === "string" ? new URL(url) : url).hostname;
  } catch {
    return false;
  }
  host = host.toLowerCase().replace(/\.$/, "");
  return DECO_OWNED_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}
