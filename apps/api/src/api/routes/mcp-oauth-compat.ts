/**
 * Keeps clients of the removed `mcp()` OAuth plugin working on the OAuth
 * provider that replaced it (auth/mcp-oauth.ts). Mounted ahead of the Better
 * Auth catch-all; every request still ends in `auth.handler`.
 *
 * - Old paths. MCP clients connected before the move hold
 *   `/api/auth/mcp/{authorize,token,register,jwks}` from discovery, and CLIs
 *   released before it have them compiled in. They now reach the provider's
 *   `/api/auth/oauth2/*` and `/api/auth/jwks`.
 * - `resource` (RFC 8707) is dropped from authorization and token requests.
 *   MCP clients send the URL they connect to (`/api/:org/mcp/...`); the
 *   provider refuses any resource it has no `oauthResource` row for, and the
 *   old plugin ignored it. Tokens stay unbound, as they were.
 * - `offline_access` is added to every authorization request. The old plugin
 *   issued a refresh token on every grant; the provider only does for that
 *   scope, and a client without one would have to log in again every hour. A
 *   request with no `scope` asks for `openid`, the old plugin's default,
 *   instead of every scope the server knows.
 * - Token requests: the old endpoint took JSON bodies and either secret
 *   method (`client_secret_basic` or `_post`) from any client. The provider
 *   takes forms and only the method a client registered, which clients
 *   registered before this release never stored. The request is rewritten
 *   to a form carrying the secret the way the client is registered for.
 */

import { Hono } from "hono";

type AuthHandler = (request: Request) => Promise<Response>;

/** A client's registered `token_endpoint_auth_method`, or null when unknown. */
type ClientAuthMethodLookup = (
  clientId: string,
) => Promise<string | null | undefined>;

const LEGACY_MCP_OAUTH_PATHS: Readonly<Record<string, string>> = {
  "/api/auth/mcp/authorize": "/api/auth/oauth2/authorize",
  "/api/auth/mcp/token": "/api/auth/oauth2/token",
  "/api/auth/mcp/register": "/api/auth/oauth2/register",
  "/api/auth/mcp/jwks": "/api/auth/jwks",
};

const FORM = "application/x-www-form-urlencoded";

function mediaType(request: Request): string {
  return (request.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
}

/** Authorization request parameters as the provider should see them. */
export function normalizeAuthorizeParams(
  params: URLSearchParams,
): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete("resource");
  const scopes = (next.get("scope") ?? "").split(/\s+/).filter(Boolean);
  if (scopes.length === 0) scopes.push("openid");
  if (!scopes.includes("offline_access")) scopes.push("offline_access");
  next.set("scope", scopes.join(" "));
  return next;
}

/** RFC 6749 2.3.1: id and secret are form-encoded before Basic encoding. */
function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

function formDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, "%20"));
}

function encodeBasic(clientId: string, secret: string): string {
  const raw = `${formEncode(clientId)}:${formEncode(secret)}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

function decodeBasic(
  header: string | null,
): { clientId: string; secret: string } | null {
  const match = /^Basic +(\S+)\s*$/i.exec(header ?? "");
  if (!match?.[1]) return null;
  try {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator <= 0) return null;
    return {
      clientId: formDecode(decoded.slice(0, separator)),
      secret: formDecode(decoded.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

async function tokenParams(request: Request): Promise<URLSearchParams | null> {
  const type = mediaType(request);
  if (type === FORM) return new URLSearchParams(await request.text());
  if (type !== "application/json") return null;
  const body: unknown = await request.json().catch(() => null);
  const params = new URLSearchParams();
  if (!body || typeof body !== "object" || Array.isArray(body)) return params;
  for (const [key, value] of Object.entries(body)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
      ) {
        params.append(key, String(item));
      }
    }
  }
  return params;
}

/**
 * A token request as the provider should see it: a form without `resource`,
 * with the client secret sent the way the client is registered for.
 */
export async function normalizeTokenRequest(
  request: Request,
  url: string,
  lookupAuthMethod: ClientAuthMethodLookup,
): Promise<Request> {
  const params = await tokenParams(request.clone());
  if (!params) {
    // Not a form or JSON: the provider answers with its own error.
    return new Request(url, {
      method: request.method,
      headers: request.headers,
      body: await request.arrayBuffer(),
    });
  }

  params.delete("resource");
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", FORM);

  const basic = decodeBasic(headers.get("authorization"));
  const postedSecret = params.get("client_secret");
  const clientId = basic?.clientId ?? params.get("client_id");
  if (clientId && (basic || postedSecret)) {
    const registered = (await lookupAuthMethod(clientId)) ?? null;
    if (registered === "client_secret_basic" && !basic && postedSecret) {
      headers.set("authorization", encodeBasic(clientId, postedSecret));
      params.delete("client_id");
      params.delete("client_secret");
    } else if (registered === "client_secret_post" && basic && !postedSecret) {
      headers.delete("authorization");
      params.set("client_id", basic.clientId);
      params.set("client_secret", basic.secret);
    }
  }

  return new Request(url, {
    method: request.method,
    headers,
    body: params.toString(),
  });
}

function withPath(request: Request, pathname: string): URL {
  const url = new URL(request.url);
  url.pathname = pathname;
  return url;
}

export function createMcpOAuthCompatRoutes(
  handler: AuthHandler,
  lookupAuthMethod: ClientAuthMethodLookup,
): Hono {
  const app = new Hono();

  const authorize = async (request: Request) => {
    const url = withPath(request, "/api/auth/oauth2/authorize");
    if (request.method === "POST" && mediaType(request) === FORM) {
      const body = normalizeAuthorizeParams(
        new URLSearchParams(await request.text()),
      );
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      return handler(
        new Request(url, { method: "POST", headers, body: body.toString() }),
      );
    }
    url.search = normalizeAuthorizeParams(url.searchParams).toString();
    return handler(
      new Request(url, { method: request.method, headers: request.headers }),
    );
  };

  const token = async (request: Request) =>
    handler(
      await normalizeTokenRequest(
        request,
        withPath(request, "/api/auth/oauth2/token").toString(),
        lookupAuthMethod,
      ),
    );

  for (const path of [
    "/api/auth/mcp/authorize",
    "/api/auth/oauth2/authorize",
  ]) {
    app.get(path, (c) => authorize(c.req.raw));
    app.post(path, (c) => authorize(c.req.raw));
  }
  for (const path of ["/api/auth/mcp/token", "/api/auth/oauth2/token"]) {
    app.post(path, (c) => token(c.req.raw));
  }
  app.post("/api/auth/mcp/register", async (c) => {
    const request = c.req.raw;
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return handler(
      new Request(
        withPath(request, LEGACY_MCP_OAUTH_PATHS["/api/auth/mcp/register"]!),
        { method: "POST", headers, body: await request.text() },
      ),
    );
  });
  app.get("/api/auth/mcp/jwks", (c) =>
    handler(
      new Request(
        withPath(c.req.raw, LEGACY_MCP_OAUTH_PATHS["/api/auth/mcp/jwks"]!),
        { method: "GET", headers: c.req.raw.headers },
      ),
    ),
  );

  return app;
}
