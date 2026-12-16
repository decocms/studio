/**
 * OAuth Token Refresh — storage-aware helpers.
 *
 * Wraps `refreshAccessToken` (from `./refresh-access-token`) with policy: a
 * proactive-refresh time buffer, a user-facing reconnect error string, a
 * "can this token even be refreshed" predicate, and a helper that refreshes
 * then persists (or deletes on failure).
 *
 * The primitive lives in a sibling file so that `mock.module` on
 * `./refresh-access-token` intercepts calls made from inside
 * `refreshAndStore` here — same-module references cannot be mocked.
 */

import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import type { DownstreamToken } from "../storage/types";
import {
  isServerControlledTokenEndpoint,
  type DownstreamTokenData,
  type DownstreamTokenStorage,
} from "../storage/downstream-token";
import { refreshAccessToken } from "./refresh-access-token";
import { isStudioDeploymentHost } from "../core/deco-constants";
import { getSettings } from "../settings";
import {
  resolveOriginTokenAuth,
  resolveOriginTokenEndpoint,
} from "./resolve-token-endpoint";

export type { TokenRefreshResult } from "./refresh-access-token";

/**
 * The storage surface the refresh helpers need. `DownstreamTokenStorage`
 * (grants keyed by connection id) is the original implementation; the git
 * provider account credential store implements the same shape keyed by
 * account id, so one refresh path serves both. `DownstreamToken.connectionId`
 * is therefore "the grant's owner key", whatever table it lives in.
 */
export type OAuthGrantStore = Pick<
  DownstreamTokenStorage,
  "get" | "delete" | "isExpired"
> & { upsert(data: DownstreamTokenData): Promise<unknown> };

export const PROACTIVE_REFRESH_BUFFER_MS = 5 * 60 * 1000;

// GitHub App installation tokens (ghs_) always expire in ~1 hour and have no
// refresh_token. This constant is the fallback lifetime used when MINT_REPO_TOKEN
// omits expiresAt, giving a 10-minute safety margin before GitHub's 60-min limit.
export const GHS_TOKEN_LIFETIME_MS = 55 * 60 * 1000;

export const RECONNECT_ERROR =
  "GitHub token refresh failed — reconnect the mcp-github integration.";

export function canRefresh(token: DownstreamToken): boolean {
  return !!token.refreshToken && !!token.tokenEndpoint && !!token.clientId;
}

/**
 * Should we re-discover the origin token endpoint from the connection's
 * *current* metadata instead of trusting the stored one? Only where the
 * stored value cannot work for a direct server-side refresh:
 *   - it routes back through our own oauth-proxy (`/oauth-proxy/:id/token`),
 *     from grants saved before the proxy stored origin endpoints, or
 *   - it is a Deco-serverless integration authorized against the retired
 *     `*.decocache.com` canonical host (Cloudflare→origin TLS now fails with
 *     HTTP 525) while the connection lives on its `*.deco.site` alias.
 *
 * Anything else keeps the stored endpoint: it is the one the grant was
 * issued through, and a server whose metadata changed later must not receive
 * the refresh token (and any client secret) instead.
 */
export function needsTokenEndpointReresolution(
  tokenEndpoint: string,
  connectionUrl: string,
): boolean {
  try {
    const stored = new URL(tokenEndpoint);
    if (stored.pathname.includes("/oauth-proxy/")) {
      // Only Studio's own proxy; another host's path proves nothing.
      const baseUrl = getSettings().baseUrl;
      return (
        isStudioDeploymentHost(stored.hostname) ||
        (!!baseUrl && stored.host === new URL(baseUrl).host)
      );
    }
    return (
      stored.hostname.endsWith(".decocache.com") &&
      new URL(connectionUrl).hostname.endsWith(".deco.site")
    );
  } catch {
    return false;
  }
}

const inflightRefreshes = new Map<string, Promise<string | null>>();

/**
 * Negative-cache for failed refreshes, keyed by connection. Single-flight
 * (`inflightRefreshes`) only collapses *concurrent* refreshes; without this a
 * down token endpoint (e.g. an upstream Cloudflare 525) is re-hit on every
 * *sequential* proxy request — N requests = N network calls + N error logs.
 * After a failure we suppress further attempts for an exponentially growing
 * window so one broken upstream doesn't get hammered (and doesn't spam logs).
 * Cleared on the next successful refresh. A freshly reconnected token is
 * `valid` for ~1h, far past any cooldown, so it never refreshes through here
 * while suppressed — no prod reset needed.
 */
const REFRESH_BACKOFF_BASE_MS = 30_000;
const REFRESH_BACKOFF_CAP_MS = 5 * 60 * 1000;
const refreshBackoff = new Map<
  string,
  { attempt: number; nextAttemptAt: number }
>();

/** Drop the suppression window for a connection (or all). Test/reconnect hook. */
export function clearRefreshBackoff(connectionId?: string): void {
  if (connectionId) refreshBackoff.delete(connectionId);
  else refreshBackoff.clear();
}

/**
 * Arm a suppression window directly. Test hook, mirroring
 * `__resetSharedLifecyclesForTesting` in sandbox/lifecycle.
 *
 * A test that wants an armed window would otherwise have to produce a real
 * refresh FAILURE to get one, which means depending on `refreshAccessToken` —
 * and that module is `mock.module`'d by two other test files whose mocks
 * outlive them (Bun keeps module mocks alive for the whole shard). Whether the
 * window armed then depended on which file ran first.
 */
export function __armRefreshBackoffForTesting(connectionId: string): void {
  refreshBackoff.set(connectionId, {
    attempt: 1,
    nextAttemptAt: Date.now() + REFRESH_BACKOFF_CAP_MS,
  });
}

/**
 * Whether a connection is currently inside its suppression window — the exact
 * condition `refreshAndStore` short-circuits on.
 *
 * Exported so a test can assert the window directly instead of inferring it
 * from whether a network call happened. That inference is what made
 * `delete.test.ts`'s backoff assertion fail in the full suite while passing
 * alone: another file leaks a `mock.module` for `@/oauth/refresh-access-token`,
 * so no fetch occurs either way and the test read a mocked dependency as a
 * still-armed backoff.
 */
export function isRefreshBackedOff(connectionId: string): boolean {
  const backoff = refreshBackoff.get(connectionId);
  return !!backoff && Date.now() < backoff.nextAttemptAt;
}

async function refreshAndStoreOnce(
  token: DownstreamToken,
  tokenStorage: OAuthGrantStore,
  authMethods: unknown,
): Promise<{ accessToken: string | null; permanent: boolean }> {
  const result = await refreshAccessToken(token, { authMethods });
  if (!result.success || !result.accessToken) {
    // Only delete the cached row when the OAuth server told us the
    // refresh_token is permanently invalid (RFC 6749: 400 invalid_grant).
    // Transient failures (5xx, network, parse errors, non-spec status codes)
    // must not nuke the user's auth — that turns every blip in the upstream
    // OAuth server into a forced manual reconnect.
    if (result.permanent === true) {
      // Don't let a storage blip surface as an uncaught rejection to callers.
      await tokenStorage.delete(token.connectionId).catch((error) => {
        console.warn("[TokenRefresh] failed to delete dead token row", {
          connectionId: token.connectionId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return { accessToken: null, permanent: result.permanent === true };
  }
  try {
    await tokenStorage.upsert({
      connectionId: token.connectionId,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken ?? token.refreshToken,
      scope: result.scope ?? token.scope,
      // A rejected expires_in must fail safe as already-expired, not "never expires".
      expiresAt:
        result.expiresIn !== undefined
          ? new Date(Date.now() + result.expiresIn * 1000)
          : result.expiresInMalformed
            ? new Date()
            : null,
      clientId: token.clientId,
      clientSecret: token.clientSecret,
      tokenEndpoint: token.tokenEndpoint,
      tokenEndpointSource: token.tokenEndpointSource,
    });
  } catch (error) {
    // A cache miss, not a failure — the token is already valid on the upstream.
    console.warn("[TokenRefresh] failed to persist refreshed token", {
      connectionId: token.connectionId,
      message: error instanceof Error ? error.message : String(error),
    });
    return { accessToken: result.accessToken, permanent: false };
  }
  return { accessToken: result.accessToken, permanent: false };
}

export function refreshAndStore(
  token: DownstreamToken,
  tokenStorage: OAuthGrantStore,
  /** The origin's `token_endpoint_auth_methods_supported`, when known. */
  authMethods?: unknown,
): Promise<string | null> {
  const existing = inflightRefreshes.get(token.connectionId);
  if (existing) return existing;

  const backoff = refreshBackoff.get(token.connectionId);
  if (backoff && Date.now() < backoff.nextAttemptAt) {
    // Still inside the suppression window from a recent failure — skip the
    // network call (and its log) and report failure to the caller as usual.
    return Promise.resolve(null);
  }

  const refresh = refreshAndStoreOnce(token, tokenStorage, authMethods)
    .then(({ accessToken, permanent }) => {
      if (accessToken || permanent) {
        // Permanent failure already deleted the token row — no backoff to arm.
        refreshBackoff.delete(token.connectionId);
      } else {
        const attempt = refreshBackoff.get(token.connectionId)?.attempt ?? 0;
        const delay = exponentialBackoffWithJitter(
          REFRESH_BACKOFF_CAP_MS,
          REFRESH_BACKOFF_BASE_MS,
          attempt,
          2,
          0.5,
        );
        refreshBackoff.set(token.connectionId, {
          attempt: attempt + 1,
          nextAttemptAt: Date.now() + delay,
        });
      }
      return accessToken;
    })
    .finally(() => {
      inflightRefreshes.delete(token.connectionId);
    });
  inflightRefreshes.set(token.connectionId, refresh);
  return refresh;
}

export type ValidDownstreamAccessTokenResult =
  | { state: "missing"; accessToken: null }
  | { state: "valid"; accessToken: string; expiresAt: Date | null }
  | { state: "refreshed"; accessToken: string; expiresAt: Date | null }
  | { state: "refresh_failed"; accessToken: null }
  | { state: "expired_without_refresh"; accessToken: null };

/**
 * `force` skips the freshness check entirely — for callers that learned the
 * token is dead from the upstream (a 401) rather than from its expiry. It must
 * not be expressed as a huge `bufferMs`: `isExpired` reports a null-expiry row
 * as fresh before it ever consults the buffer, so such a row would hand back
 * the very token the upstream just rejected.
 */
export async function getValidDownstreamAccessToken(params: {
  connectionId: string;
  connectionUrl?: string | null;
  tokenStorage: OAuthGrantStore;
  bufferMs?: number;
  force?: boolean;
}): Promise<ValidDownstreamAccessTokenResult> {
  const { connectionId, connectionUrl, tokenStorage, force } = params;
  const token = await tokenStorage.get(connectionId);
  if (!token) return { state: "missing", accessToken: null };

  const refreshable = canRefresh(token);
  const bufferMs = refreshable
    ? (params.bufferMs ?? PROACTIVE_REFRESH_BUFFER_MS)
    : 0;
  const expired = tokenStorage.isExpired(token, bufferMs);

  if (!force && !expired) {
    return {
      state: "valid",
      accessToken: token.accessToken,
      expiresAt: expiryOf(token),
    };
  }

  if (!refreshable) {
    // A forced call on a live token must not delete the user's credential.
    if (expired) await tokenStorage.delete(connectionId);
    return { state: "expired_without_refresh", accessToken: null };
  }

  let tokenEndpoint = token.tokenEndpoint;
  let clientSecret = token.clientSecret;
  let tokenEndpointSource = token.tokenEndpointSource;
  if (
    connectionUrl &&
    tokenEndpoint &&
    needsTokenEndpointReresolution(tokenEndpoint, connectionUrl)
  ) {
    const originEndpoint = await resolveOriginTokenEndpoint(connectionUrl);
    if (originEndpoint) {
      tokenEndpoint = originEndpoint;
      tokenEndpointSource = "server_discovered";
      // A client secret only goes to the endpoint its grant was issued
      // through, never to one found later.
      clientSecret = null;
    }
  }

  // A confidential client authenticates the way the origin accepts.
  let authMethods: unknown;
  if (clientSecret) {
    const origin = connectionUrl
      ? await resolveOriginTokenAuth(connectionUrl)
      : null;
    if (origin?.tokenEndpoint === tokenEndpoint) {
      authMethods = origin.authMethods;
    }
    const secret = refreshClientSecret(
      { clientSecret, tokenEndpoint, tokenEndpointSource },
      origin?.tokenEndpoint,
    );
    // Discovery confirmed an endpoint of unknown origin: record that.
    if (secret && !isServerControlledTokenEndpoint(tokenEndpointSource)) {
      tokenEndpointSource = "server_discovered";
    }
    clientSecret = secret;
  }

  const accessToken = await refreshAndStore(
    { ...token, tokenEndpoint, clientSecret, tokenEndpointSource },
    tokenStorage,
    authMethods,
  );
  if (!accessToken) return { state: "refresh_failed", accessToken: null };
  // The refresh stored the new expiry; a store that failed keeps the old
  // one, which only understates the new token's life.
  const stored = await tokenStorage.get(connectionId).catch(() => null);
  return {
    state: "refreshed",
    accessToken,
    expiresAt:
      stored?.accessToken === accessToken ? expiryOf(stored) : expiryOf(token),
  };
}

/**
 * The client secret a refresh may send. A secret only goes to a token
 * endpoint Studio's server code chose (pinned by the proxy, discovered, or
 * fixed in code), or to one a fresh server-side discovery for the connection
 * names. An endpoint a request body supplied, or one on a row saved before
 * sources were recorded, gets no secret otherwise: a member could have named
 * any URL there.
 */
export function refreshClientSecret(
  token: Pick<
    DownstreamToken,
    "clientSecret" | "tokenEndpoint" | "tokenEndpointSource"
  >,
  discoveredTokenEndpoint: string | null | undefined,
): string | null {
  if (!token.clientSecret || !token.tokenEndpoint) return null;
  if (isServerControlledTokenEndpoint(token.tokenEndpointSource)) {
    return token.clientSecret;
  }
  return discoveredTokenEndpoint === token.tokenEndpoint
    ? token.clientSecret
    : null;
}

/** Null when the token never expires; an unparseable expiry reads as now. */
function expiryOf(token: DownstreamToken): Date | null {
  if (!token.expiresAt) return null;
  const at = new Date(token.expiresAt);
  return Number.isNaN(at.getTime()) ? new Date() : at;
}
