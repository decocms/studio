/**
 * Resolve Origin Token Endpoint
 *
 * When OAuth tokens are exchanged through the proxy, the stored tokenEndpoint
 * points to the proxy URL (e.g., /oauth-proxy/:connectionId/token).
 * For server-side token refresh, we need the origin's actual token endpoint
 * to avoid a self-referential call through the proxy.
 */

import {
  fetchProtectedResourceMetadata,
  fetchAuthorizationServerMetadata,
} from "../api/routes/oauth-proxy";
import { guardAgainstPrivateUrl } from "../mcp-clients/url-security";
import { issuerMatchesMetadataUrl } from "../api/routes/oauth-proxy-metadata";

/**
 * An unread response body keeps its connection out of the fetch keep-alive
 * pool. Both metadata probes below are discarded on a non-ok response
 * without ever being read, so drain them explicitly.
 */
async function drainBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore — best-effort drain
  }
}

/**
 * Resolve the origin's actual OAuth token endpoint from a connection URL.
 *
 * Discovery flow:
 * 1. Fetch Protected Resource Metadata to find authorization_servers
 * 2. Fall back to origin root if metadata unavailable
 * 3. Fetch Authorization Server Metadata to find token_endpoint
 *
 * @param connectionUrl - The origin MCP server URL
 * @returns The origin's token endpoint URL, or null if discovery fails
 */
export async function resolveOriginTokenEndpoint(
  connectionUrl: string,
): Promise<string | null> {
  return (await resolveOriginTokenAuth(connectionUrl))?.tokenEndpoint ?? null;
}

/**
 * The origin's token endpoint and its `token_endpoint_auth_methods_supported`,
 * by the same discovery as {@link resolveOriginTokenEndpoint}.
 */
export async function resolveOriginTokenAuth(
  connectionUrl: string,
): Promise<{ tokenEndpoint: string; authMethods: unknown } | null> {
  try {
    let authServerUrl: string | undefined;

    try {
      const resourceRes = await fetchProtectedResourceMetadata(connectionUrl);
      if (resourceRes.ok) {
        const data = (await resourceRes.json()) as {
          authorization_servers?: string[];
        };
        authServerUrl = data.authorization_servers?.[0];
      } else {
        await drainBody(resourceRes);
      }
    } catch {
      // Protected resource metadata not available, fall through
    }

    // Fall back to origin root (many servers expose auth metadata there)
    if (!authServerUrl) {
      authServerUrl = new URL(connectionUrl).origin;
    }

    const authRes = await fetchAuthorizationServerMetadata(authServerUrl);
    if (authRes.ok) {
      const data = (await authRes.json()) as {
        issuer?: unknown;
        token_endpoint?: unknown;
        token_endpoint_auth_methods_supported?: unknown;
      };
      // RFC 8414 §3.3: metadata claiming another issuer is not this server's.
      if (!issuerMatchesMetadataUrl(data.issuer, authServerUrl)) return null;
      // token_endpoint is untrusted, origin-controlled input — reject a private/internal target, resolving DNS so a rebinding domain doesn't slip past.
      if (typeof data.token_endpoint === "string") {
        try {
          const parsed = new URL(data.token_endpoint);
          if (
            (parsed.protocol === "http:" || parsed.protocol === "https:") &&
            !(await guardAgainstPrivateUrl(data.token_endpoint))
          ) {
            return {
              tokenEndpoint: data.token_endpoint,
              authMethods: data.token_endpoint_auth_methods_supported,
            };
          }
        } catch {
          // not a valid URL — fall through to null
        }
      }
    } else {
      await drainBody(authRes);
    }

    return null;
  } catch {
    return null;
  }
}
