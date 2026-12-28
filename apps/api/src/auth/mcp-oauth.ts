/**
 * Studio as an OAuth 2.1 authorization server for MCP clients (Claude,
 * Cursor, the `deco` CLI, ...), on `@better-auth/oauth-provider`.
 *
 * Better Auth 1.7 removed the `mcp()` plugin that used to live in core. Its
 * successor, `@better-auth/mcp`, is `oauthProvider()` plus a single fixed
 * `resource`: it binds every token to that one URL and issues JWT access
 * tokens for it. Studio serves MCP on many URLs (`/api/:org/mcp/:connection`,
 * `/mcp/:connection`, ...) and checks every bearer token against the database,
 * so it uses `oauthProvider()` directly and keeps opaque, revocable access
 * tokens with the lifetimes the old plugin had. See `mcp-oauth-compat.ts` for
 * the request normalization that keeps clients of the old endpoints working.
 *
 * Kept free of runtime config so `migrate.ts` builds the same schema.
 */

import type { OAuthOptions, Scope } from "@better-auth/oauth-provider";

const MCP_LOGIN_PAGE = "/login";
const MCP_CONSENT_PAGE = "/oauth/consent";

/** The scopes clients see in discovery; tool scopes stay accepted but unadvertised. */
const MCP_ADVERTISED_SCOPES = ["openid", "profile", "email", "offline_access"];

/**
 * Physical tables of the OAuth provider. `oauthAccessToken` and
 * `oauthConsent` are also the names of the tables the removed `mcp()` plugin
 * wrote, with other columns: the new rows go to new tables so the old ones
 * stay readable by the previous release during a deploy (and after a rollback).
 * Migration 317 copied the old rows over.
 */
export const MCP_OAUTH_TABLES = {
  client: "oauthClient",
  accessToken: "oauth2AccessToken",
  refreshToken: "oauthRefreshToken",
  consent: "oauth2Consent",
} as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Identity claims in the id_token. The removed mcp() plugin put the user's
 * email and name there; the OAuth provider only serves them from userinfo,
 * and released `deco` CLIs read them from the id_token ("Logged in as ...",
 * `whoami`). Same scope rules as userinfo: `email` for the email claims,
 * `profile` for the name.
 */
export function mcpIdTokenClaims(
  user: {
    email?: string | null;
    emailVerified?: boolean | null;
    name?: string | null;
  },
  scopes: readonly string[],
): Record<string, string | boolean> {
  const claims: Record<string, string | boolean> = {};
  if (scopes.includes("email") && user.email) {
    claims.email = user.email;
    claims.email_verified = user.emailVerified === true;
  }
  const name = user.name?.trim();
  if (scopes.includes("profile") && name) claims.name = name;
  return claims;
}

/** Access tokens: 1 hour, as before. */
const ACCESS_TOKEN_EXPIRES_IN = 60 * 60;
/** Refresh tokens: 7 days, as before (the provider's default is 30). */
const REFRESH_TOKEN_EXPIRES_IN = 7 * 24 * 60 * 60;

export function mcpOAuthProviderOptions(
  toolScopes: readonly string[] = [],
): OAuthOptions<Scope[]> {
  return {
    loginPage: MCP_LOGIN_PAGE,
    consentPage: MCP_CONSENT_PAGE,
    scopes: [...MCP_ADVERTISED_SCOPES, ...toolScopes],
    // Clients request every advertised scope, and one per tool overflows the
    // authorize URL at the proxy (502).
    advertisedMetadata: { scopes_supported: [...MCP_ADVERTISED_SCOPES] },
    // MCP clients register themselves (RFC 7591). The provider ships with
    // registration off; the old plugin always allowed it, signed in or not.
    // Which redirect URIs a client may register is limited by
    // `mcpOAuthBeforeHook` (mcp-consent.ts).
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    // Cursor and VS Code register custom-scheme or loopback redirect URIs
    // without `application_type`; "web" would reject them.
    clientRegistrationDefaultApplicationType: "infer",
    // Web clients registered before this release may use a loopback callback.
    allowInsecureRedirectUri: (url) => LOOPBACK_HOSTS.has(url.hostname),
    // No `resources`: tokens stay opaque and unbound, as they were. The
    // `resource` parameter is dropped before it reaches the provider
    // (mcp-oauth-compat.ts), which would otherwise refuse any URL it has no
    // `oauthResource` row for.
    enforcePerClientResources: false,
    accessTokenExpiresIn: ACCESS_TOKEN_EXPIRES_IN,
    refreshTokenExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
    // A client that retries a refresh gets the same response for 30s instead
    // of losing the grant (what `@better-auth/mcp` sets for MCP clients).
    refreshTokenReuseInterval: 30,
    customIdTokenClaims: ({ user, scopes }) => mcpIdTokenClaims(user, scopes),
    // The provider's own per-IP limits (5 registrations, 20 token calls a
    // minute) would throttle hosted clients that call from a few shared IPs.
    // The global limit in auth/index.ts still applies.
    rateLimit: {
      authorize: false,
      token: false,
      register: false,
      userinfo: false,
    },
    schema: {
      oauthAccessToken: { modelName: MCP_OAUTH_TABLES.accessToken },
      oauthConsent: { modelName: MCP_OAUTH_TABLES.consent },
    },
  };
}

/**
 * RFC 9728 metadata for Studio's own MCP endpoints: Studio's origin is both
 * the resource and the authorization server, as the removed mcp() plugin
 * advertised. Routes that serve a concrete MCP URL override `resource`.
 */
export function mcpProtectedResourceMetadata(origin: string): {
  resource: string;
  authorization_servers: string[];
  jwks_uri: string;
  scopes_supported: string[];
  bearer_methods_supported: string[];
} {
  return {
    resource: origin,
    authorization_servers: [origin],
    jwks_uri: `${origin}/api/auth/jwks`,
    scopes_supported: [...MCP_ADVERTISED_SCOPES],
    bearer_methods_supported: ["header"],
  };
}
