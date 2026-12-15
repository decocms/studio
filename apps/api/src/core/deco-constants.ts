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
 * Domains whose hosts are run by deco and serve deco code only: Studio and
 * the decocms MCP apps (`*.decocms.com`), and internal MCP apps such as
 * control-plane and system-health (`*.infra.deco.cx`, `*.deco.cx`).
 *
 * `deco.site` is left out because it hosts customer storefronts
 * (`{slug}.deco.site`) running customer code; so are tunnels (`deco.host`)
 * and CDN/asset domains.
 */
const DECO_OWNED_DOMAINS = ["decocms.com", "deco.cx"] as const;

/**
 * Subtrees of a deco-owned domain that are excluded:
 * - sandbox previews (`{handle}.preview.decocms.com`,
 *   `{handle}.preview-studio.decocms.com`) serve customer code;
 * - Studio deployments (`studio.decocms.com`, its PR previews, staging) run
 *   the OAuth proxy, which relays a DCR body to wherever a connection points.
 */
const EXCLUDED_DECO_SUBDOMAINS = [
  "preview.decocms.com",
  "preview-studio.decocms.com",
  "studio.decocms.com",
  "studio-stg.decocms.com",
] as const;

const isHostInDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/** Hosts of deco's own Studio deployments (production, staging, previews). */
const STUDIO_DEPLOYMENT_DOMAINS = [
  "studio.decocms.com",
  "studio-stg.decocms.com",
] as const;

/** Whether a hostname belongs to one of deco's Studio deployments. */
export function isStudioDeploymentHost(hostname: string): boolean {
  return STUDIO_DEPLOYMENT_DOMAINS.some((domain) =>
    isHostInDomain(hostname, domain),
  );
}

/**
 * Check if a URL's hostname is a deco-owned domain or one of its subdomains,
 * excluding subtrees that serve customer code or run Studio. Uses exact suffix matching on
 * the parsed hostname, so `evildecocms.com` and `decocms.com.evil.com` do not
 * match.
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
  return (
    DECO_OWNED_DOMAINS.some((domain) => isHostInDomain(host, domain)) &&
    !EXCLUDED_DECO_SUBDOMAINS.some((domain) => isHostInDomain(host, domain))
  );
}
