/**
 * OAuth Proxy Routes
 *
 * Proxies OAuth discovery and token flows to origin MCP servers.
 * This avoids CORS issues when the frontend needs to authenticate
 * with downstream MCPs that require OAuth.
 *
 * Routes:
 * - /.well-known/oauth-protected-resource/mcp/:connectionId
 * - /mcp/:connectionId/.well-known/oauth-protected-resource
 * - /.well-known/oauth-authorization-server/oauth-proxy/:connectionId
 * - /oauth-proxy/:connectionId/:endpoint (authorize, token, register)
 */

import { Hono } from "hono";
import { oAuthProtectedResourceMetadata } from "better-auth/plugins";
import { ContextFactory } from "../../core/context-factory";
import type { StudioContext } from "../../core/studio-context";
import { auth } from "../../auth";
import { retry, RetryError } from "@decocms/shared/std";
import {
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
} from "@/mcp-clients/url-security";
import {
  authorizationServerMetadataUrls,
  buildPathPrefix,
  isAuthError,
  isAuthServerMetadata,
  issuerMatchesMetadataUrl,
  looksLikeOAuthWwwAuthenticate,
  NO_METADATA_STATUSES,
  protectedResourceMetadataUrls,
  resourceMetadataChallenge,
  rewriteAuthServerMetadata,
  rewriteProtectedResourceMetadata,
  scopesFromOrigin,
  syntheticProtectedResourceMetadata,
} from "./oauth-proxy-metadata";
import { clientMetadataDocumentOrigin } from "./oauth-client-metadata";
import { getSettings } from "@/settings";

// Define Hono variables type
type Variables = {
  studioContext: StudioContext;
};

type HonoEnv = { Variables: Variables };

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Get connection URL from storage by connection ID, optionally scoped to an
 * organization. Connection IDs are globally unique, but callers that have an
 * org slug in scope should pass `organizationId` so cross-org lookups return
 * null instead of a connection from another org.
 */
async function getConnectionUrl(
  connectionId: string,
  ctx: StudioContext,
  organizationId?: string,
): Promise<string | null> {
  const connection = await ctx.storage.connections.findById(
    connectionId,
    organizationId,
  );
  return connection?.connection_url ?? null;
}

/**
 * Connection URLs and the OAuth URLs an origin advertises are caller- or
 * origin-controlled, and discovery runs on unauthenticated routes. Resolve DNS
 * before trusting a hostname so a name pointing at a private address is
 * refused too.
 */
async function privateUrlBlockedResponse(
  url: string,
): Promise<Response | null> {
  const blocked = await guardAgainstPrivateUrl(url);
  if (!blocked) return null;
  return new Response(JSON.stringify({ error: blocked }), {
    status: 502,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Keeps the origin's status (MCP clients branch on it during discovery) but
 * drops its body, so these public routes don't echo third-party responses.
 */
async function upstreamErrorResponse(response: Response): Promise<Response> {
  await drainDiscardedBody(response);
  return new Response(
    JSON.stringify({
      error: "Origin OAuth metadata request failed",
      status: response.status,
    }),
    {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

async function checkOriginSupportsOAuth(
  connectionUrl: string,
  headers: Record<string, string> = {},
): Promise<string | null> {
  if (await guardAgainstPrivateUrl(connectionUrl)) return null;
  try {
    const response = await fetchWithTimeout(connectionUrl, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mcp-cms-proxy", version: "1.0.0" },
        },
      }),
    });

    // If we get a 401 with WWW-Authenticate, the server supports OAuth
    if (response.status === 401) {
      const wwwAuth = response.headers.get("WWW-Authenticate");
      if (wwwAuth && looksLikeOAuthWwwAuthenticate(wwwAuth)) {
        await drainDiscardedBody(response);
        return wwwAuth;
      }

      // Fallback: Check if server has OAuth metadata endpoints even without WWW-Authenticate.
      // Some servers like ClickHouse support OAuth but don't include WWW-Authenticate header.
      await drainDiscardedBody(response);
      const hasOAuthMetadata = await checkHasOAuthMetadata(connectionUrl);
      if (hasOAuthMetadata) {
        // Return a synthetic WWW-Authenticate value to indicate OAuth is supported
        return 'Bearer realm="mcp"';
      }
      return null;
    }

    await drainDiscardedBody(response);
    return null;
  } catch {
    return null;
  }
}

/**
 * Check if origin server has OAuth metadata endpoints available.
 * This is a fallback for servers that support OAuth but don't include WWW-Authenticate header.
 */
async function checkHasOAuthMetadata(connectionUrl: string): Promise<boolean> {
  try {
    const connUrl = new URL(connectionUrl);

    // Try authorization server metadata at origin root first (most common)
    const authServerUrl = new URL(
      "/.well-known/oauth-authorization-server",
      connUrl.origin,
    );
    const authServerRes = await fetchWithTimeout(authServerUrl.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (authServerRes.ok) {
      const data = (await authServerRes.json()) as Record<string, unknown>;
      // Verify it looks like valid authorization server metadata
      if (data.authorization_endpoint || data.token_endpoint || data.issuer) {
        return true;
      }
      return false;
    }

    await drainDiscardedBody(authServerRes);
    return false;
  } catch {
    return false;
  }
}

/**
 * Fetch protected resource metadata, trying both well-known URL formats
 * Format 1: {resource}/.well-known/oauth-protected-resource (resource-relative)
 * Format 2: /.well-known/oauth-protected-resource{resource-path} (well-known prefix, e.g. Smithery)
 *
 * Per RFC 9728: strip trailing slash before inserting /.well-known/
 * Returns the response (even if error) so caller can handle/pass-through error status
 */
export async function fetchProtectedResourceMetadata(
  connectionUrl: string,
): Promise<Response> {
  const blocked = await privateUrlBlockedResponse(connectionUrl);
  if (blocked) return blocked;

  // URL formats (resource-relative, well-known prefix, root) per RFC 9728 are
  // built in oauth-proxy-metadata.ts; here we just probe them in order. Each
  // fetch is timeout-bounded and retried for transient failures so a slow/hung
  // upstream can't stall discovery (see fetchMetadataWithRetry).
  const urls = protectedResourceMetadataUrls(connectionUrl);

  let response!: Response;
  for (let i = 0; i < urls.length; i++) {
    response = await fetchMetadataWithRetry(urls[i]!, {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (response.ok) return response;

    // Try the next format only on a "no metadata" status. Any other status
    // (e.g. 500) is a real error — return it to preserve the info. The last
    // URL's response is returned regardless.
    if (
      i < urls.length - 1 &&
      !NO_METADATA_STATUSES.includes(response.status)
    ) {
      return response;
    }

    if (i < urls.length - 1) await drainDiscardedBody(response);
  }

  return response;
}

/**
 * Picks the first `authorization_servers` entry out of protected-resource
 * metadata JSON, which is untrusted origin-controlled data.
 */
export function firstAuthorizationServer(data: unknown): string | undefined {
  const servers =
    typeof data === "object" && data !== null
      ? (data as { authorization_servers?: unknown }).authorization_servers
      : undefined;
  const candidate = Array.isArray(servers) ? servers[0] : undefined;
  return typeof candidate === "string" ? candidate : undefined;
}

/**
 * Get the origin authorization server URL from connection's protected resource metadata.
 * Falls back to the origin server's root if Protected Resource Metadata doesn't exist,
 * since many servers (like Apify) expose /.well-known/oauth-authorization-server at the root.
 */
export async function getOriginAuthServer(
  connectionUrl: string,
): Promise<string | null> {
  // Parse URL upfront - if invalid, bail early
  let origin: string;
  try {
    origin = new URL(connectionUrl).origin;
  } catch {
    return null;
  }

  try {
    const response = await fetchProtectedResourceMetadata(connectionUrl);
    if (response.ok) {
      const candidate = firstAuthorizationServer(await response.json());
      if (candidate) {
        return candidate;
      }
    }
  } catch {
    // Fetch failed, fall through to origin fallback
  }

  // Fall back to origin's root if Protected Resource Metadata doesn't exist
  // or doesn't have authorization_servers. Many servers (like Apify) expose
  // auth server metadata at the root.
  return origin;
}

/**
 * Ensure StudioContext is available, creating it if necessary
 */
async function ensureContext(c: {
  req: { raw: Request };
  get: (key: "studioContext") => StudioContext | undefined;
  set: (key: "studioContext", value: StudioContext) => void;
}): Promise<StudioContext> {
  let ctx = c.get("studioContext");
  if (!ctx) {
    ctx = await ContextFactory.create(c.req.raw);
    c.set("studioContext", ctx);
  }
  return ctx;
}

// ============================================================================
// Protected Resource Metadata Proxy
// ============================================================================

export interface HandleAuthErrorOptions {
  /** The error from the MCP client connection attempt */
  error: Error & { status?: number; code?: number };
  /** The request URL (used to build the OAuth proxy URL) */
  reqUrl: URL;
  /** The connection ID */
  connectionId: string;
  /** The origin MCP server URL */
  connectionUrl: string;
  /** Headers to use when checking the origin server */
  headers: Record<string, string>;
  /**
   * Optional org slug. When set, the WWW-Authenticate `resource_metadata`
   * URL is built under `/api/:orgSlug/mcp/...` instead of the legacy
   * `/mcp/...`. Set this when the request was served via the new
   * `/api/:org/mcp/...` mount so OAuth clients discover the correct
   * metadata URL.
   */
  orgSlug?: string;
}

/**
 * Handles 401 auth errors from MCP origin servers.
 *
 * Checks if the origin server supports OAuth by looking for WWW-Authenticate header.
 * - If origin supports OAuth: returns 401 with WWW-Authenticate pointing to our proxy
 * - If origin doesn't support OAuth: returns plain 401 with JSON error
 * - If not an auth error: returns null (caller should handle)
 */
export async function handleAuthError({
  error,
  reqUrl,
  connectionId,
  connectionUrl,
  headers,
  orgSlug,
}: HandleAuthErrorOptions): Promise<Response | null> {
  if (!isAuthError(error)) {
    return null;
  }

  // Check if origin supports OAuth by looking for a *meaningful* WWW-Authenticate challenge.
  // Some servers require a Bearer token (PAT/API key) and include WWW-Authenticate without being OAuth-capable.
  const originSupportsOAuth = Boolean(
    await checkOriginSupportsOAuth(connectionUrl, headers),
  );

  if (originSupportsOAuth) {
    return new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": resourceMetadataChallenge({
          origin: reqUrl.origin,
          prefix: buildPathPrefix(orgSlug),
          connectionId,
        }),
      },
    });
  }

  return new Response(
    JSON.stringify({
      error: "unauthorized",
      message: "Authentication required but server does not support OAuth",
    }),
    {
      status: 401,
      headers: { "Content-Type": "application/json" },
    },
  );
}

const fixProtocol = (url: URL) => {
  const isLocal =
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    url.hostname === "127.0.0.1";
  if (!isLocal) {
    url.protocol = "https:";
  }
  return url;
};

/**
 * Convert either RFC 9728 discovery URL shape back to the protected resource
 * URL that the client originally requested. Better Auth's generic metadata
 * handler intentionally advertises the auth server's origin; the org-scoped
 * self endpoint needs its concrete `/api/:org/mcp/self` resource instead.
 */
function protectedResourceUrlFromDiscovery(url: URL): string {
  const resourceRelativeSuffix = "/.well-known/oauth-protected-resource";
  const wellKnownPrefix = resourceRelativeSuffix;
  let pathname = url.pathname;

  if (pathname.endsWith(resourceRelativeSuffix)) {
    pathname = pathname.slice(0, -resourceRelativeSuffix.length) || "/";
  } else if (pathname.startsWith(wellKnownPrefix)) {
    pathname = pathname.slice(wellKnownPrefix.length) || "/";
  }

  return `${url.origin}${pathname}`;
}

async function studioProtectedResourceMetadata(
  request: Request,
  resource?: string,
): Promise<Response> {
  const res = await oAuthProtectedResourceMetadata(auth)(request);
  const data = (await res.json()) as Record<string, unknown>;
  if (resource) {
    data.resource = resource;
  }
  return Response.json(data, res);
}

/**
 * Handler for proxying OAuth protected resource metadata
 * Rewrites resource to /mcp/:connectionId and authorization_servers to /oauth-proxy/:connectionId
 *
 * For servers that don't implement RFC 9728 Protected Resource Metadata but still support OAuth
 * (detectable via WWW-Authenticate header on 401), we generate synthetic metadata that points
 * to our OAuth proxy. This enables OAuth flows for servers like Apify that use WWW-Authenticate
 * but don't expose .well-known/oauth-protected-resource.
 */
export const protectedResourceMetadataHandler = async (c: {
  req: {
    param: ((key: "connectionId") => string) &
      ((key: "org") => string | undefined);
    raw: Request;
    url: string;
  };
  get: (key: "studioContext") => StudioContext | undefined;
  set: (key: "studioContext", value: StudioContext) => void;
  json: (data: unknown, status?: number) => Response;
}) => {
  const connectionId = c.req.param("connectionId");
  const ctx = await ensureContext(c);

  const requestUrl = fixProtocol(new URL(c.req.url));
  // Org slug sources (in priority order):
  // 1. `c.req.param("org")` — present on the top-level well-known prefix
  //    route `/.well-known/oauth-protected-resource/api/:org/mcp/:id` and
  //    on the `/api/:org`-mounted variant. The path slug is the source of
  //    truth: the URL literally names which org's connection the SDK is
  //    asking metadata for. The path-mounted variant lives outside the
  //    sub-app so `resolveOrgFromPath` never runs there — without honoring
  //    the path param first, `ctx.organization` falls back to the session's
  //    `activeOrganizationId`, and multi-org users hitting another org's URL
  //    silently lookup against their active org and 404.
  // 2. `ctx.organization?.slug` — set by `resolveOrgFromPath` for routes
  //    inside the `/api/:org` sub-app, or by the studioContext factory from
  //    the session's active org. Used only when the path doesn't carry a
  //    slug (legacy `/mcp/:id/.well-known/...` mount).
  // 3. undefined — legacy routes have no slug; the prefix is empty and
  //    we issue legacy-shape metadata URLs.
  const orgSlug = c.req.param("org") ?? ctx.organization?.slug;

  // When :org is in scope, the connection MUST belong to that org. Resolve
  // the slug to an org id so the connection lookup filters on it; otherwise
  // we'd hand back metadata claiming the connection is served at a path it
  // doesn't actually resolve from. `resolveOrgFromPath` already cached the id
  // for the sub-app mount; the top-level well-known prefix route resolves
  // the slug here. Unknown slug or cross-org connection → 404 (we don't
  // distinguish, to avoid leaking which slugs exist).
  let scopedOrgId: string | undefined;
  if (orgSlug) {
    if (ctx.organization?.id && ctx.organization.slug === orgSlug) {
      scopedOrgId = ctx.organization.id;
    } else {
      const org = await ctx.db
        .selectFrom("organization")
        .select("id")
        .where("slug", "=", orgSlug)
        .executeTakeFirst();
      if (!org) {
        return c.json({ error: "Connection not found" }, 404);
      }
      scopedOrgId = org.id;
    }
  }

  // The RFC 9728 prefix form is mounted at the root, outside
  // `resolveOrgFromPath`. Keep the same bearer-token tenant fence here so a
  // token issued for org B cannot probe metadata for org A through that public
  // route. Anonymous discovery remains public because it has no token binding.
  if (
    scopedOrgId &&
    ctx.auth?.tokenOrganizationId &&
    ctx.auth.tokenOrganizationId !== scopedOrgId
  ) {
    return c.json(
      { error: "forbidden: token is scoped to another organization" },
      403,
    );
  }

  // `self` is the org's built-in management MCP alias, not a persisted
  // connection row. Its OAuth resource is Studio itself, so both RFC 9728
  // discovery shapes (`/mcp/self/.well-known/...` and the origin-anchored
  // `/.well-known/.../api/:org/mcp/self`) must return Better Auth metadata
  // instead of falling through to a connection lookup for id "self".
  if (connectionId === "self") {
    return studioProtectedResourceMetadata(
      c.req.raw,
      protectedResourceUrlFromDiscovery(requestUrl),
    );
  }

  const connectionUrl = await getConnectionUrl(connectionId, ctx, scopedOrgId);
  if (!connectionUrl) {
    return c.json({ error: "Connection not found" }, 404);
  }

  // Virtual MCPs (`virtual://<id>`) are Studio-native aggregators with no
  // downstream OAuth server to proxy — trying to fetch protected-resource
  // metadata from `virtual://` fails ("protocol must be http/https/s3"). Their
  // OAuth resource is Studio itself: the Better Auth MCP authorization server,
  // which supports Dynamic Client Registration and therefore accepts an
  // external MCP client's own `redirect_uri` (e.g. Claude Desktop). The
  // connection `oauth-proxy` only accepts Studio's own origin, so it can't
  // serve external clients. Hand back Better Auth's metadata instead, with
  // the same `resource` override as the `self` branch above.
  if (connectionUrl.startsWith("virtual://")) {
    return studioProtectedResourceMetadata(
      c.req.raw,
      protectedResourceUrlFromDiscovery(requestUrl),
    );
  }

  const prefix = buildPathPrefix(orgSlug);
  const proxyResourceUrl = `${requestUrl.origin}${prefix}/mcp/${connectionId}`;
  // Auth-server URL (the value advertised in `authorization_servers`) stays on
  // the legacy `/oauth-proxy/:connectionId` path regardless of the resource
  // path family. The well-known auth-server metadata route
  // (`createWellKnownAuthServerRoutes`) only exists at the legacy URL, and
  // moving it to `/api/:org/...` would land the SDK on Better Auth's catch-all
  // metadata handler (which returns Better Auth's own MCP gateway endpoints)
  // and break DCR with `invalid_client`. The OAuth endpoint URLs *inside*
  // that metadata document (authorize/token/register) are emitted under the
  // org-scoped mount by `authServerMetadataHandler` so they benefit from
  // `resolveOrgFromPath` membership enforcement.
  const proxyAuthServer = `${requestUrl.origin}/oauth-proxy/${connectionId}`;

  try {
    // Fetch from origin, trying both well-known URL formats
    const response = await fetchProtectedResourceMetadata(connectionUrl);

    // If origin returns a "no metadata" status, check if it still supports OAuth via WWW-Authenticate
    // Many servers (like Apify, Grain) support OAuth but don't implement RFC 9728 metadata
    if (!response.ok && NO_METADATA_STATUSES.includes(response.status)) {
      const wwwAuth = await checkOriginSupportsOAuth(connectionUrl);
      if (wwwAuth) {
        // Server supports OAuth but doesn't have metadata endpoint —
        // synthesize metadata pointing to our proxy.
        const syntheticData = syntheticProtectedResourceMetadata({
          proxyResourceUrl,
          proxyAuthServer,
        });

        return new Response(JSON.stringify(syntheticData), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Server doesn't support OAuth at all - pass through the status
      return upstreamErrorResponse(response);
    }

    if (!response.ok) {
      return upstreamErrorResponse(response);
    }

    // Parse the response and rewrite URLs to point to our proxy
    const data = (await response.json()) as Record<string, unknown>;

    // Some servers (ClickHouse) incorrectly return Authorization Server
    // Metadata (RFC 8414) at the protected-resource endpoint. Detect that and
    // emit clean synthetic protected-resource metadata instead — see
    // isAuthServerMetadata / syntheticProtectedResourceMetadata.
    if (isAuthServerMetadata(data)) {
      const syntheticData = syntheticProtectedResourceMetadata({
        proxyResourceUrl,
        proxyAuthServer,
        scopesSupported: scopesFromOrigin(data),
      });

      return new Response(JSON.stringify(syntheticData), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Origin returned proper protected resource metadata - rewrite URLs to our proxy
    const rewrittenData = rewriteProtectedResourceMetadata(data, {
      proxyResourceUrl,
      proxyAuthServer,
    });

    return new Response(JSON.stringify(rewrittenData), {
      status: response.status,
      statusText: response.statusText,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const err = error as Error;
    console.error(
      "[oauth-proxy] Failed to proxy OAuth protected resource metadata:",
      err,
    );
    return c.json(
      { error: "Failed to proxy OAuth metadata", message: err.message },
      502,
    );
  }
};

/**
 * Legacy `.well-known/oauth-protected-resource` routes for the pre-org-scoped
 * server URL shape (`/mcp/:id`). Mounted at the URL root with a deprecation
 * log; will be removed once the deprecation window closes.
 *
 * Two URL shapes are served (both probed by MCP clients in the wild):
 *  1. `/.well-known/oauth-protected-resource/mcp/:connectionId` — RFC 9728
 *     Format 2 (well-known prefix), what `@modelcontextprotocol/sdk` probes.
 *  2. `/mcp/:connectionId/.well-known/oauth-protected-resource` — RFC 9728
 *     Format 1 (resource-relative), what the proxy's WWW-Authenticate
 *     `resource_metadata` header points to.
 */
export const createLegacyWellKnownProtectedResourceRoutes = () => {
  const app = new Hono<HonoEnv>();
  app.get("/.well-known/oauth-protected-resource/mcp/:connectionId", (c) =>
    protectedResourceMetadataHandler(c),
  );
  app.get("/mcp/:connectionId/.well-known/oauth-protected-resource", (c) =>
    protectedResourceMetadataHandler(c),
  );
  return app;
};

/**
 * Org-scoped resource-relative `.well-known/oauth-protected-resource` route.
 * Mounted inside the `/api/:org` sub-app; expands to
 * `/api/:org/mcp/:connectionId/.well-known/oauth-protected-resource`. This is
 * the URL the proxy's WWW-Authenticate `resource_metadata` points to under
 * the new path family — `resolveOrgFromPath` runs first, so the handler picks
 * up `ctx.organization?.slug` directly.
 *
 * The well-known *prefix* shape for org-scoped server URLs
 * (`/.well-known/oauth-protected-resource/api/:org/mcp/:connectionId`) is
 * registered separately at the URL root in `app.ts` — RFC 9728 Format 2
 * anchors the well-known prefix at the origin, so it must live outside any
 * `/api/:org` sub-app.
 */
export const createOrgScopedWellKnownProtectedResourceRoutes = () => {
  const app = new Hono<HonoEnv>();
  app.get("/mcp/:connectionId/.well-known/oauth-protected-resource", (c) =>
    protectedResourceMetadataHandler(c),
  );
  return app;
};

// ============================================================================
// Authorization Server Metadata Proxy
// ============================================================================

/**
 * Fetch authorization server metadata, trying multiple well-known URL formats per spec.
 *
 * For issuer URLs with path components (e.g., https://auth.example.com/tenant1):
 * 1. OAuth 2.0 Authorization Server Metadata with path insertion:
 *    https://auth.example.com/.well-known/oauth-authorization-server/tenant1
 * 2. OpenID Connect 1.0 Discovery with path insertion:
 *    https://auth.example.com/.well-known/openid-configuration/tenant1
 * 3. OpenID Connect 1.0 Discovery with path append:
 *    https://auth.example.com/tenant1/.well-known/openid-configuration
 *
 * For issuer URLs without path components (e.g., https://auth.example.com):
 * 1. OAuth 2.0 Authorization Server Metadata:
 *    https://auth.example.com/.well-known/oauth-authorization-server
 * 2. OpenID Connect 1.0 Discovery:
 *    https://auth.example.com/.well-known/openid-configuration
 *
 * Returns the response (even if error) so caller can handle/pass-through error status
 */
/**
 * Per-attempt timeout for third-party OAuth discovery fetches. A slow upstream
 * (observed: a ~15s hang on a cold CDN edge for OpenRouter's protected-resource
 * endpoint) must not stall discovery for the full socket lifetime. 4s is ample
 * headroom for a healthy metadata endpoint (real ones answer well under 1s)
 * while aborting a true hang fast enough that 3 attempts stay comfortably under
 * the OAuth-proxy E2E suite's 15s budget.
 */
const METADATA_FETCH_TIMEOUT_MS = 4000;

/**
 * GET/POST a third-party endpoint with a bounded per-attempt timeout. Discovery
 * endpoints occasionally hang; without a deadline a single slow upstream stalls
 * OAuth discovery indefinitely (and tipped the protected-resource E2E test past
 * its 15s timeout). Returns the fetch Response; aborts (and throws) after
 * `timeoutMs`. Callers that swallow errors to a fallback (null/false) pass no
 * retry; callers that want transient-failure resilience use
 * `fetchMetadataWithRetry`.
 */
// Refuses 3xx so an attacker-controlled origin can't redirect this fetch to a private address and bypass guardAgainstPrivateUrl.
function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = METADATA_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return createNoRedirectFetch()(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * GET with a bounded per-attempt timeout and bounded retry for transient
 * failures. The metadata endpoints are third-party; a momentary 5xx, network
 * blip, or slow/hung response otherwise surfaces to the client as a hard 502 or
 * a stalled request (and made the OAuth-proxy E2E suite flaky against live
 * providers like Supabase and OpenRouter). Aborts each attempt after
 * `timeoutMs`, retries network errors / timeouts / 5xx responses with short
 * backoff; 4xx (incl. 404/401, which drive well-known format fallback) is
 * returned as-is so the caller's discovery logic is unchanged.
 */
/** Wraps a 5xx response so `retry()` (which retries on throw) re-probes it. */
class RetriableServerResponse {
  constructor(readonly response: Response) {}
}

/** Consume a body we're discarding so its connection can be reused; never call on a response returned to a caller. */
async function drainDiscardedBody(response: Response): Promise<void> {
  await response.text().catch(() => {});
}

async function fetchMetadataWithRetry(
  url: string,
  init: RequestInit,
  {
    attempts = 3,
    timeoutMs = METADATA_FETCH_TIMEOUT_MS,
  }: { attempts?: number; timeoutMs?: number } = {},
): Promise<Response> {
  let attempt = 0;
  try {
    return await retry(
      async () => {
        attempt++;
        const res = await fetchWithTimeout(url, init, timeoutMs);
        if (res.status >= 500) {
          if (attempt < attempts) await drainDiscardedBody(res);
          throw new RetriableServerResponse(res);
        }
        return res;
      },
      { maxAttempts: attempts, minTimeout: 150, multiplier: 2, jitter: 0 },
    );
  } catch (err) {
    if (err instanceof RetryError) {
      // 5xx exhausted → return the last response (caller inspects status);
      // network error / timeout exhausted → rethrow the cause.
      if (err.cause instanceof RetriableServerResponse) {
        return err.cause.response;
      }
      throw err.cause;
    }
    throw err;
  }
}

/**
 * Validates an OAuth endpoint URL taken from origin-controlled auth-server
 * metadata (authorization/token/registration_endpoint) before the proxy
 * fetches or redirects to it server-side — same guard as `authServerUrl`
 * above, applied one hop further downstream.
 */
export function assertOriginEndpointIsSafe(
  url: string,
): Promise<Response | null> {
  return privateUrlBlockedResponse(url);
}

export async function fetchAuthorizationServerMetadata(
  authServerUrl: string,
): Promise<Response> {
  // Origin-controlled (via authorization_servers[0]).
  const blocked = await privateUrlBlockedResponse(authServerUrl);
  if (blocked) return blocked;

  // URL formats (OAuth 2.0 / OIDC, with/without path component) per RFC 8414
  // are built in oauth-proxy-metadata.ts; here we just probe them in order.
  const urlsToTry = authorizationServerMetadataUrls(authServerUrl);

  let response: Response | null = null;
  for (let i = 0; i < urlsToTry.length; i++) {
    response = await fetchMetadataWithRetry(urlsToTry[i]!, {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    // If successful, return immediately
    if (response.ok) return response;

    // For 404/401, try next format
    // For other errors (500, etc.), return immediately to preserve error info
    if (response.status !== 404 && response.status !== 401) {
      return response;
    }

    if (i < urlsToTry.length - 1) await drainDiscardedBody(response);
  }

  // Return the last response (will be an error)
  return response!;
}

/**
 * Proxy authorization server metadata to avoid CORS issues
 * Rewrites OAuth endpoint URLs to go through our proxy
 */
const authServerMetadataHandler = async (c: {
  req: { param: (key: string) => string; raw: Request; url: string };
  get: (key: "studioContext") => StudioContext | undefined;
  set: (key: "studioContext", value: StudioContext) => void;
  json: (data: unknown, status?: number) => Response;
}) => {
  const connectionId = c.req.param("connectionId");
  const ctx = await ensureContext(c);

  // Fetch the connection (unscoped — connection IDs are globally unique) so we
  // can derive both the origin auth server and the owning org slug for
  // org-scoped endpoint URLs.
  const connection = await ctx.storage.connections.findById(connectionId);
  if (!connection?.connection_url) {
    return c.json({ error: "Connection not found or no auth server" }, 404);
  }

  const originAuthServer = await getOriginAuthServer(connection.connection_url);
  if (!originAuthServer) {
    return c.json({ error: "Connection not found or no auth server" }, 404);
  }

  // Look up the connection's owning org slug. The endpoints inside this
  // metadata document route through the canonical `/api/:org/oauth-proxy/...`
  // mount — `resolveOrgFromPath` runs there and enforces cross-org access via
  // membership. The legacy `/oauth-proxy/:connectionId/*` mount can't tell the
  // path-resolved org apart from the session's `activeOrganizationId` and
  // silently 404s multi-org users on DCR (`POST /register`).
  const org = await ctx.db
    .selectFrom("organization")
    .select("slug")
    .where("id", "=", connection.organization_id)
    .executeTakeFirst();

  try {
    // Fetch auth server metadata, trying all well-known URL formats
    const response = await fetchAuthorizationServerMetadata(originAuthServer);

    if (!response.ok) {
      return upstreamErrorResponse(response);
    }

    // Parse and rewrite URLs to point to our proxy
    const data = (await response.json()) as Record<string, unknown>;
    if (!issuerMatchesMetadataUrl(data.issuer, originAuthServer)) {
      return c.json(
        { error: "Auth server metadata issuer does not match its URL" },
        502,
      );
    }
    const requestUrl = fixProtocol(new URL(c.req.url));
    // The AS metadata route itself stays at the legacy global path
    // (`/.well-known/oauth-authorization-server/oauth-proxy/:connectionId`)
    // because the SDK derives it from the `authorization_servers` value in the
    // protected-resource metadata, which we keep legacy for cache stability
    // and to avoid landing on Better Auth's catch-all metadata handler.
    // The endpoint URLs *inside* this metadata, however, move to the canonical
    // org-scoped mount so DCR/token/authorize benefit from `resolveOrgFromPath`
    // membership enforcement. Connections without a resolvable org slug
    // (orphaned data) fall back to the legacy proxy path.
    const proxyBase = org?.slug
      ? `${requestUrl.origin}/api/${org.slug}/oauth-proxy/${connectionId}`
      : `${requestUrl.origin}/oauth-proxy/${connectionId}`;

    // Rewrite OAuth endpoint URLs to go through our proxy
    const rewrittenData = rewriteAuthServerMetadata(data, proxyBase, {
      preRegisteredClient: !!connection.oauth_config?.clientId,
      clientMetadataDocument:
        clientMetadataDocumentOrigin(getSettings()) !== null,
    });

    return new Response(JSON.stringify(rewrittenData), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const err = error as Error;
    console.error("[oauth-proxy] Failed to proxy auth server metadata:", err);
    return c.json(
      { error: "Failed to proxy auth server metadata", message: err.message },
      502,
    );
  }
};

/**
 * Factory for the auth-server metadata route. This stays at the legacy
 * RFC-mandated path `/.well-known/oauth-authorization-server/oauth-proxy/:connectionId`
 * — third-party OAuth providers may have this URL registered as a
 * redirect_uri base, so we keep it global indefinitely.
 */
export const createWellKnownAuthServerRoutes = () => {
  const app = new Hono<HonoEnv>();
  app.get(
    "/.well-known/oauth-authorization-server/oauth-proxy/:connectionId",
    authServerMetadataHandler,
  );
  return app;
};

// Note: The /oauth-proxy/:connectionId/:endpoint route is defined directly in app.ts
// because app.route() doesn't properly register routes with dynamic segments at root level
