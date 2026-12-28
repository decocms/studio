/**
 * Redirect rules for the MCP OAuth server.
 *
 * The OAuth provider asks for consent itself (it sends the browser to
 * `/oauth/consent`, see mcp-oauth.ts). These hooks limit the redirect targets
 * a client may register or use: a code must never land on a Studio page that
 * could read it from its own URL.
 */

import { APIError, createAuthMiddleware } from "better-auth/api";

/** The only Studio page that may receive a code: it posts it to its opener only. */
const STUDIO_CALLBACK_PATH = "/oauth/callback";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const BLOCKED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
]);

/**
 * Loopback HTTP (CLI and desktop clients), native app schemes, and HTTPS
 * hosts other than Studio itself. On Studio's hosts only the callback page
 * is allowed: any other path may serve member-authored HTML that would read
 * the code from its own URL. Hosts are matched without the scheme, since a
 * self-hosted instance may sit behind a TLS-terminating proxy.
 */
export function isAllowedMcpRedirectUri(
  raw: string,
  studioHosts: ReadonlySet<string>,
): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (BLOCKED_SCHEMES.has(url.protocol)) return false;
  if (url.username || url.password) return false;
  if (studioHosts.has(url.host.toLowerCase())) {
    return url.pathname === STUDIO_CALLBACK_PATH && !url.search;
  }
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}

/**
 * The configured base URL's host plus the host this request reached, so the
 * rule still holds on a self-hosted instance whose BASE_URL is unset or stale.
 */
export function studioHostsOf(
  baseURL: string,
  request: Request | undefined,
): Set<string> {
  const hosts = new Set<string>();
  for (const raw of [baseURL, request?.url]) {
    if (!raw) continue;
    try {
      hosts.add(new URL(raw).host.toLowerCase());
    } catch {
      // unparsable: contributes no host
    }
  }
  const forwarded = request?.headers.get("x-forwarded-host");
  for (const host of forwarded?.split(",") ?? []) {
    if (host.trim()) hosts.add(host.trim().toLowerCase());
  }
  return hosts;
}

export function parseScopes(scope: unknown): string[] {
  if (typeof scope !== "string") return ["openid"];
  const scopes = scope.split(" ").filter(Boolean);
  return scopes.length > 0 ? scopes : ["openid"];
}

function stringParam(
  source: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = source?.[key];
  return typeof value === "string" ? value : undefined;
}

export const mcpOAuthBeforeHook = createAuthMiddleware(async (ctx) => {
  if (ctx.path === "/oauth2/register") {
    const studioHosts = studioHostsOf(ctx.context.baseURL, ctx.request);
    const body = ctx.body as { redirect_uris?: unknown } | undefined;
    const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
    const invalid = uris.filter(
      (uri) =>
        typeof uri !== "string" || !isAllowedMcpRedirectUri(uri, studioHosts),
    );
    if (invalid.length > 0) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris contains a disallowed URI",
      });
    }
    return;
  }

  if (ctx.path !== "/oauth2/authorize") return;

  // Registration enforces this too, but clients registered before it did may
  // still hold a script URI or a Studio page. The provider reads a POSTed
  // authorization request from the body.
  const redirectUri =
    stringParam(
      ctx.query as Record<string, unknown> | undefined,
      "redirect_uri",
    ) ??
    stringParam(
      ctx.body as Record<string, unknown> | undefined,
      "redirect_uri",
    );
  if (
    redirectUri !== undefined &&
    !isAllowedMcpRedirectUri(
      redirectUri,
      studioHostsOf(ctx.context.baseURL, ctx.request),
    )
  ) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_request",
      error_description: "redirect_uri is not allowed",
    });
  }
});
