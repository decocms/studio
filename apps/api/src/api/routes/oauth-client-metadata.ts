/**
 * OAuth client ID metadata document (CIMD) for Studio's MCP OAuth client.
 *
 * Some MCP authorization servers have no dynamic client registration and
 * instead accept an HTTPS URL as `client_id`, which they fetch to read the
 * client's metadata (draft-ietf-oauth-client-id-metadata-document, MCP
 * authorization spec 2025-11-25). The web client uses this document's URL as
 * its `client_id` when the proxied authorization server metadata advertises
 * `client_id_metadata_document_supported`.
 */

import { Hono } from "hono";
import {
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_CLIENT_NAME,
  OAUTH_CLIENT_METADATA_PATH,
} from "@decocms/shared/oauth-client-metadata";
import { getSettings, type Settings } from "@/settings";

/**
 * The origin to publish the document under, or null when Studio must not
 * offer a URL client_id: the operator turned it off, or BASE_URL is unset,
 * not HTTPS, or a local host, where an authorization server could not fetch
 * the document. The OAuth proxy then hides CIMD support, so clients fall back
 * to dynamic registration.
 */
export function clientMetadataDocumentOrigin(
  settings: Pick<Settings, "baseUrl" | "oauthClientIdMetadataDocument">,
): string | null {
  if (!settings.oauthClientIdMetadataDocument || !settings.baseUrl) {
    return null;
  }
  const url = new URL(settings.baseUrl);
  const local =
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    url.hostname === "127.0.0.1";
  return url.protocol === "https:" && !local ? url.origin : null;
}

/** `client_id` must be the exact URL the document is served from. */
function oauthClientMetadataDocument(origin: string) {
  return {
    client_id: `${origin}${OAUTH_CLIENT_METADATA_PATH}`,
    client_name: MCP_OAUTH_CLIENT_NAME,
    client_uri: origin,
    redirect_uris: [`${origin}${MCP_OAUTH_CALLBACK_PATH}`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export function createOAuthClientMetadataRoutes() {
  const app = new Hono();
  app.get(OAUTH_CLIENT_METADATA_PATH, (c) => {
    const origin = clientMetadataDocumentOrigin(getSettings());
    if (!origin) return c.json({ error: "not_found" }, 404);
    return c.json(oauthClientMetadataDocument(origin), 200, {
      "Cache-Control": "public, max-age=3600",
    });
  });
  return app;
}
