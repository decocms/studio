/**
 * Loading an MCP App from its own URL instead of `srcdoc` (deco extension).
 *
 * A UI resource may advertise, in `_meta["deco/appUrl"]`, a URL that serves
 * the same app HTML from the MCP server's own origin. The ext-apps spec has no
 * field for this (`_meta.ui.domain` names a host-chosen sandbox origin, not a
 * URL), hence the namespaced key. Studio renders the iframe with `src` = that
 * URL only behind the `editor_v8` org flag and only when its origin is in the
 * deployment allowlist (env `MCP_APP_URL_ORIGINS`, default
 * {@link DEFAULT_MCP_APP_URL_ORIGINS}). A real, distinct origin lets the app's
 * nested frames pass their own `frame-ancestors`; the app still talks to
 * Studio only over postMessage.
 */
export const MCP_APP_URL_META = "deco/appUrl";

/**
 * Response header carrying the advertised app URL from the cacheable GET path,
 * where the resource `_meta` doesn't reach the client. Absent when none.
 */
export const MCP_APP_URL_HEADER = "X-MCP-App-Url";

export const DEFAULT_MCP_APP_URL_ORIGINS = ["https://editor.decocms.com"];

/** The advertised app URL in a resource `_meta`, if it is an http(s) URL. */
export function readMcpAppUrl(meta: unknown): string | null {
  if (!meta || typeof meta !== "object") return null;
  const value = (meta as Record<string, unknown>)[MCP_APP_URL_META];
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * The URL to load and its origin, when the advertised URL's origin is exactly
 * one of `allowedOrigins`; null otherwise (render via `srcdoc`).
 */
export function allowedMcpAppUrl(
  appUrl: string | null | undefined,
  allowedOrigins: readonly string[] | undefined,
): { url: string; origin: string } | null {
  if (!appUrl || !allowedOrigins?.length) return null;
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return allowedOrigins.includes(url.origin)
    ? { url: url.toString(), origin: url.origin }
    : null;
}

/** Parse the `MCP_APP_URL_ORIGINS` env value (comma/space separated origins). */
export function parseMcpAppUrlOrigins(value: string | undefined): string[] {
  if (value === undefined) return [...DEFAULT_MCP_APP_URL_ORIGINS];
  const origins: string[] = [];
  for (const entry of value.split(/[\s,]+/)) {
    if (!entry) continue;
    try {
      const url = new URL(entry);
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === entry.replace(/\/+$/, "")
      ) {
        origins.push(url.origin);
      }
    } catch {
      // ignore invalid entries
    }
  }
  return origins;
}
