/**
 * OAuth Token Refresh — storage-aware helpers.
 *
 * Wraps `refreshAccessToken` (from `./refresh-access-token`) with policy: a
 * proactive-refresh time buffer, a user-facing reconnect error string, a
 * "can this token even be refreshed" predicate, and a helper that refreshes
 * then persists (or deletes on failure).
 *
 * Every pod can want the same refresh at once, and a rotating provider accepts
 * a refresh token only once. So a refresh runs as a DBOS workflow, one per
 * grant (`./dbos-token-refresh`), and it only replaces or deletes the grant it
 * read: a user who reconnects meanwhile keeps the new one.
 *
 * The primitive lives in a sibling file so that `mock.module` on
 * `./refresh-access-token` intercepts calls made from inside
 * `refreshAndStore` here — same-module references cannot be mocked.
 */

import { createHash } from "node:crypto";
import {
  exponentialBackoffWithJitter,
  retry,
  RetryError,
} from "@decocms/shared/std";
import type { DownstreamToken, StoredDownstreamToken } from "../storage/types";
import type {
  DownstreamTokenData,
  DownstreamTokenStorage,
} from "../storage/downstream-token";
import { refreshAccessToken } from "./refresh-access-token";
import { resolveOriginTokenEndpoint } from "./resolve-token-endpoint";

export type { TokenRefreshResult } from "./refresh-access-token";

/**
 * The storage surface the refresh helpers need. `DownstreamTokenStorage`
 * (grants keyed by connection id) is the original implementation; the git
 * provider account credential store implements the same shape keyed by
 * account id, and the shared store (`CredentialStorage`) keyed by credential
 * id, so one refresh path serves all. `DownstreamToken.connectionId` is
 * therefore "the grant's owner key", whatever table it lives in.
 */
export type OAuthGrantStore = Pick<
  DownstreamTokenStorage,
  "get" | "isExpired" | "replaceIfUnchanged" | "deleteIfUnchanged"
> & {
  readonly table:
    | "downstream_tokens"
    | "git_provider_account_credentials"
    | "credentials";
};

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
 * *current* metadata instead of trusting the stored one? Yes when the stored
 * value is unusable for a direct server-side refresh:
 *   - it routes back through our own oauth-proxy (`/oauth-proxy/:id/token`), or
 *   - its host no longer matches the connection's host — a stale endpoint
 *     captured at authorize time. Deco-serverless integrations were authorized
 *     against the `*.decocache.com` canonical host, which now fails the
 *     Cloudflare→origin TLS handshake (HTTP 525), while the connection itself
 *     lives on the working `*.deco.site` alias.
 *
 * Re-resolution is best-effort and fail-safe: a legitimate external IdP (host
 * intentionally differs from the connection) re-discovers the same correct
 * endpoint via metadata, and a failed discovery keeps the stored value. A
 * successful refresh persists the re-resolved endpoint, so the row self-heals.
 */
export function needsTokenEndpointReresolution(
  tokenEndpoint: string,
  connectionUrl: string,
): boolean {
  if (tokenEndpoint.includes("/oauth-proxy/")) return true;
  try {
    return new URL(tokenEndpoint).host !== new URL(connectionUrl).host;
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

/** Which refresh to run. Nothing secret: DBOS stores it in plain text. */
export interface GrantRefresh {
  table: OAuthGrantStore["table"];
  grantId: string;
  /** Short hash of the version the caller read. */
  versionHash: string;
  tokenEndpoint: string | null;
}

function hashVersion(token: StoredDownstreamToken): string {
  return createHash("sha256").update(token.version).digest("hex").slice(0, 16);
}

/** Refresh a grant, if it is still the one the caller read. DBOS stores the
 *  result, so it is one word, and an error is logged here instead of thrown. */
export async function refreshGrant(
  tokenStorage: OAuthGrantStore,
  refresh: GrantRefresh,
): Promise<"refreshed" | "rejected" | "failed" | "changed"> {
  try {
    const token = await tokenStorage.get(refresh.grantId);
    if (!token || hashVersion(token) !== refresh.versionHash) return "changed";

    const { tokenEndpoint } = refresh;
    const result = await refreshAccessToken(
      { ...token, tokenEndpoint },
      // A git account's endpoint is built from the deployment's settings.
      tokenStorage.table === "git_provider_account_credentials",
    );
    if (!result.success || !result.accessToken) {
      // Only delete the cached row when the OAuth server told us the
      // refresh_token is permanently invalid (RFC 6749: 400 invalid_grant).
      // Transient failures (5xx, network, parse errors, non-spec status codes)
      // must not nuke the user's auth — that turns every blip in the upstream
      // OAuth server into a forced manual reconnect.
      if (result.permanent !== true) return "failed";
      const deleted = await tokenStorage.deleteIfUnchanged(token);
      return deleted ? "rejected" : "changed";
    }
    const refreshed: DownstreamTokenData = {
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
      tokenEndpoint,
    };
    // The old refresh token may be spent: without this write the grant is lost.
    const saved = await retry(
      () => tokenStorage.replaceIfUnchanged(token, refreshed),
      { maxAttempts: 3, minTimeout: 500 },
    );
    return saved ? "refreshed" : "changed";
  } catch (error) {
    console.warn("[TokenRefresh] failed to read or save the grant", {
      connectionId: refresh.grantId,
      message: String(error instanceof RetryError ? error.cause : error),
    });
    return "failed";
  }
}

/** Runs a refresh, on any pod, and returns once it ended. */
export type GrantRefreshStarter = (refresh: GrantRefresh) => Promise<void>;

let startRefresh: GrantRefreshStarter | null = null;

/** Set once DBOS is up (`initDbos`). Unset (scripts and tests that never
 *  launch DBOS), the caller runs the refresh itself. */
export function setGrantRefreshStarter(start: GrantRefreshStarter | null) {
  startRefresh = start;
}

async function refreshAndStoreOnce(
  token: StoredDownstreamToken,
  tokenStorage: OAuthGrantStore,
): Promise<{ accessToken: string | null; permanent: boolean }> {
  const refresh: GrantRefresh = {
    table: tokenStorage.table,
    grantId: token.connectionId,
    versionHash: hashVersion(token),
    tokenEndpoint: token.tokenEndpoint,
  };
  try {
    if (startRefresh) await startRefresh(refresh);
    else await refreshGrant(tokenStorage, refresh);
  } catch (error) {
    console.warn("[TokenRefresh] no result from the refresh queue", {
      connectionId: token.connectionId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  // The row says how it went, whichever pod ran it. One that cannot be read
  // counts as unchanged.
  const stored = await tokenStorage.get(token.connectionId).catch(() => token);
  return stored?.version === token.version
    ? { accessToken: null, permanent: false }
    : { accessToken: stored?.accessToken ?? null, permanent: !stored };
}

export function refreshAndStore(
  token: StoredDownstreamToken,
  tokenStorage: OAuthGrantStore,
): Promise<string | null> {
  // By version: a caller whose new token was rejected needs another refresh,
  // not the one that produced that token.
  const flight = `${token.connectionId}:${token.version}`;
  const existing = inflightRefreshes.get(flight);
  if (existing) return existing;

  const backoff = refreshBackoff.get(token.connectionId);
  if (backoff && Date.now() < backoff.nextAttemptAt) {
    // Still inside the suppression window from a recent failure — skip the
    // network call (and its log) and report failure to the caller as usual.
    return Promise.resolve(null);
  }

  const refresh = refreshAndStoreOnce(token, tokenStorage)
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
      inflightRefreshes.delete(flight);
    });
  inflightRefreshes.set(flight, refresh);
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
    if (expired) await tokenStorage.deleteIfUnchanged(token);
    return { state: "expired_without_refresh", accessToken: null };
  }

  let tokenEndpoint = token.tokenEndpoint;
  if (
    connectionUrl &&
    tokenEndpoint &&
    needsTokenEndpointReresolution(tokenEndpoint, connectionUrl)
  ) {
    const originEndpoint = await resolveOriginTokenEndpoint(connectionUrl);
    if (originEndpoint) tokenEndpoint = originEndpoint;
  }

  const accessToken = await refreshAndStore(
    { ...token, tokenEndpoint },
    tokenStorage,
  );
  if (!accessToken) return { state: "refresh_failed", accessToken: null };
  // The new expiry is in the row. If that can't be read, the old one only
  // understates the new token's life.
  const stored = await tokenStorage.get(connectionId).catch(() => null);
  return {
    state: "refreshed",
    accessToken,
    expiresAt:
      stored?.accessToken === accessToken ? expiryOf(stored) : expiryOf(token),
  };
}

/** Null when the token never expires; an unparseable expiry reads as now. */
function expiryOf(token: DownstreamToken): Date | null {
  if (!token.expiresAt) return null;
  const at = new Date(token.expiresAt);
  return Number.isNaN(at.getTime()) ? new Date() : at;
}
