/**
 * OAuth client ID metadata document (CIMD) for Studio's MCP OAuth client.
 *
 * Some MCP authorization servers have no dynamic client registration and
 * instead accept an HTTPS URL as `client_id`, which they fetch to read the
 * client's metadata (draft-ietf-oauth-client-id-metadata-document, MCP
 * authorization spec 2025-11-25). The web client uses this document's URL as
 * its `client_id` when the authorization server advertises
 * `client_id_metadata_document_supported`.
 */

import { Hono } from "hono";
import {
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_CLIENT_NAME,
  OAUTH_CLIENT_METADATA_PATH,
} from "@decocms/shared/oauth-client-metadata";
import { getSettings } from "@/settings";

function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1"
  );
}

/**
 * The origin browsers use for Studio: BASE_URL when configured, else the
 * request's own origin. TLS usually ends before the pod, so a non-local
 * request origin is assumed to be HTTPS.
 */
export function studioPublicOrigin(
  requestUrl: string,
  baseUrl: string | undefined,
): string {
  if (baseUrl) return new URL(baseUrl).origin;
  const url = new URL(requestUrl);
  if (!isLocalHost(url.hostname)) url.protocol = "https:";
  return url.origin;
}

/** `client_id` must be the exact URL the document is served from. */
export function oauthClientMetadataDocument(origin: string) {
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
    const origin = studioPublicOrigin(c.req.url, getSettings().baseUrl);
    return c.json(oauthClientMetadataDocument(origin), 200, {
      "Cache-Control": "public, max-age=3600",
    });
  });
  return app;
}
