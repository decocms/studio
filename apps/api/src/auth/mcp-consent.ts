/**
 * Consent and redirect rules for the MCP OAuth server.
 *
 * Better Auth's `mcp()` plugin has no consent step of its own. These hooks
 * ask the user to approve each client before it receives a code, and limit
 * the redirect targets a client may register.
 */

import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";

const MCP_CONSENT_PAGE = "/oauth/consent";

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
 * Lowercased `hostname[:port]` with a default port (80/443) dropped and any
 * trailing dots removed. Browsers send `studio.example.com.` to the same
 * server as `studio.example.com`, so both must compare equal.
 */
export function canonicalHost(host: string): string {
  const lower = host.trim().toLowerCase();
  // IPv6 literals keep their brackets; the port, if any, follows `]`.
  const portAt = lower.startsWith("[")
    ? lower.indexOf(":", lower.indexOf("]"))
    : lower.lastIndexOf(":");
  const name = (portAt === -1 ? lower : lower.slice(0, portAt)).replace(
    /\.+$/,
    "",
  );
  const port = portAt === -1 ? "" : lower.slice(portAt + 1);
  return port && port !== "80" && port !== "443" ? `${name}:${port}` : name;
}

/**
 * Loopback HTTP (CLI and desktop clients), native app schemes, and HTTPS
 * hosts other than Studio itself. On Studio's hosts only the callback page
 * is allowed: any other path may serve member-authored HTML that would read
 * the code from its own URL. Hosts are matched without the scheme, since a
 * self-hosted instance may sit behind a TLS-terminating proxy, and after
 * {@link canonicalHost}, so `studio.example.com.` is still Studio.
 */
export function isAllowedMcpRedirectUri(
  raw: string,
  studioHosts: ReadonlySet<string>,
): boolean {
  // Better Auth stores a client's redirect URIs comma-joined, so a comma
  // would smuggle a second, unchecked URI into the registered list.
  if (raw.includes(",")) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (BLOCKED_SCHEMES.has(url.protocol)) return false;
  if (url.username || url.password) return false;
  // A fully qualified name is an alias of a host we may not recognize as
  // Studio; no legitimate client needs one.
  if (url.hostname.endsWith(".")) return false;
  if (studioHosts.has(canonicalHost(url.host))) {
    return url.pathname === STUDIO_CALLBACK_PATH && !url.search;
  }
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}

/**
 * The configured base URL's host plus the host this request reached, so the
 * rule still holds on a self-hosted instance whose BASE_URL is unset or stale.
 * Every entry is a {@link canonicalHost}.
 */
export function studioHostsOf(
  baseURL: string,
  request: Request | undefined,
): Set<string> {
  const hosts = new Set<string>();
  for (const raw of [baseURL, request?.url]) {
    if (!raw) continue;
    try {
      hosts.add(canonicalHost(new URL(raw).host));
    } catch {
      // unparsable: contributes no host
    }
  }
  const forwarded = request?.headers.get("x-forwarded-host");
  for (const host of forwarded?.split(",") ?? []) {
    if (host.trim()) hosts.add(canonicalHost(host));
  }
  return hosts;
}

export function parseScopes(scope: unknown): string[] {
  if (typeof scope !== "string") return ["openid"];
  const scopes = scope.split(" ").filter(Boolean);
  return scopes.length > 0 ? scopes : ["openid"];
}

/** True when every requested scope was already granted. */
export function consentCovers(
  granted: string | null | undefined,
  requested: string[],
): boolean {
  if (!granted) return false;
  const set = new Set(granted.split(" ").filter(Boolean));
  return requested.every((scope) => set.has(scope));
}

interface ConsentRow {
  scopes: string | null;
  consentGiven: boolean;
}

export const mcpOAuthBeforeHook = createAuthMiddleware(async (ctx) => {
  if (ctx.path === "/mcp/register") {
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

  if (ctx.path !== "/mcp/authorize") return;

  // Registration enforces this too, but clients registered before it did may
  // still hold a script URI or a Studio page.
  const query = ctx.query as Record<string, unknown> | undefined;
  const redirectUri = query?.redirect_uri;
  if (
    typeof redirectUri === "string" &&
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

  const search = ctx.request ? new URL(ctx.request.url).search : "";
  const session = await getSessionFromCtx(ctx);
  if (!session) {
    // Skip the plugin's login-prompt cookie: its after-login hook issues a code without consent.
    throw ctx.redirect(`/login${search}`);
  }

  const clientId = query?.client_id;
  if (typeof clientId !== "string") return;

  const prompt = typeof query?.prompt === "string" ? query.prompt : "";
  if (!prompt.split(" ").includes("consent")) {
    const consent = await ctx.context.adapter.findOne<ConsentRow>({
      model: "oauthConsent",
      where: [
        { field: "clientId", value: clientId },
        { field: "userId", value: session.user.id },
      ],
    });
    if (
      consent?.consentGiven &&
      consentCovers(consent.scopes, parseScopes(query?.scope))
    ) {
      return;
    }
  }

  throw ctx.redirect(`${MCP_CONSENT_PAGE}${search}`);
});
