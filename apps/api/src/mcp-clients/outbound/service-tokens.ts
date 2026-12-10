/**
 * Secrets Studio holds for MCPs it runs for every org. They are added to a
 * request only when the connection's URL is exactly the MCP's, and never
 * stored on a connection: an owner may point a connection at another server
 * (`credential-origin-guard.ts`), and a stored copy would go with it.
 */
import { getSettings } from "@/settings";

export const WORDPRESS_SELFHOSTED_MCP_URL =
  "https://sites-wordpress-selfhosted.deco.site/mcp";

export function serviceTokenFor(url: string | null | undefined): string | null {
  if (url === WORDPRESS_SELFHOSTED_MCP_URL) {
    return getSettings().wordpressSelfhostedMcpToken ?? null;
  }
  return null;
}
