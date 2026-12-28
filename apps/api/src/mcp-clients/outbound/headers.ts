/**
 * Request Header Builder
 *
 * Shared utility for building request headers for outbound connections.
 * Handles configuration token issuance and OAuth token refresh.
 */

import { serviceTokenFor } from "./service-tokens";
import { extractConnectionPermissions } from "@/auth/configuration-scopes";
import { createHash } from "node:crypto";
import { issueStudioToken, stateProof } from "@/auth/jwt";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { omitSecretConfiguration } from "@decocms/shared/sdk";
import type { StudioContext } from "@/core/studio-context";
import { SpanStatusCode } from "@opentelemetry/api";
import { getValidDownstreamAccessToken } from "@/oauth/token-refresh";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import { ensureRepoScopedToken } from "@/oauth/github-mint";
import { getRepoScope } from "@decocms/shared/github-repo-scope";
import type { ConnectionEntity } from "@/tools/connection/schema";
import {
  LEGACY_HEADERS,
  STUDIO_HEADERS,
  writeStudioHeader,
} from "@/core/studio-headers";
import {
  editorConnectionOrigin,
  isWellKnownEditorConnection,
  parseEditorConnectionId,
} from "@decocms/shared/sdk";
import {
  type AppManifest,
  appManifest,
  EDITOR_APP,
} from "@decocms/shared/app-catalog";
import { allowedMcpAppUrl } from "@decocms/shared/mcp-apps/app-url";
import { issueAppToken } from "@/hosted/app-token";
import { betterAuthSigner } from "@/hosted/app-token-key";
import { getSettings } from "@/settings";
import { APP_TOKEN_HEADER } from "@/mcp-clients/url-security";

/**
 * Strip `__binding` from configuration state values before embedding in JWTs.
 * `__binding` contains tool schemas used only by the UI for connection filtering —
 * it can be very large and causes 431 (header too large) errors when included.
 *
 * Recurses into arrays and nested objects: a downstream MCP's config schema is
 * arbitrary (Studio doesn't control it), so a binding field can legitimately sit
 * inside a multi-value array or a grouped/nested object, not just at the top level.
 */
export function stripBindingMetadata(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripBindingMetadata);
  }
  if (value && typeof value === "object") {
    const { __binding, ...rest } = value as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rest)) {
      cleaned[key] = stripBindingMetadata(val);
    }
    return cleaned;
  }
  return value;
}

// Common HTTP servers/proxies reject a single header line above ~8-16KB.
const MAX_HEADER_VALUE_BYTES = 8 * 1024;

/** HTTP header values must be ByteStrings (code points 0-255) with no CR/LF —
 *  `fetch`/undici throws on either violation instead of encoding/stripping it.
 *  Run metadata can carry arbitrary webhook-supplied text (e.g. non-Latin issue
 *  titles) and custom connection headers are org-configured free text (e.g.
 *  pasted with a trailing newline), so this must be checked before the value
 *  is ever handed to a request's headers — otherwise one bad value throws and
 *  fails the whole outbound request instead of just being dropped. */
function isHeaderSafe(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 255 || code === 13 || code === 10) return false;
  }
  return true;
}

/**
 * Build the Authorization header value for a connection's user-supplied
 * token. Most MCP servers expect a Bearer token, but some (e.g. PagerDuty's
 * API-key auth, which requires `Token token=<key>`) need a different scheme.
 * If the token already looks like a full "<scheme> <value>" pair, send it
 * verbatim; otherwise default to Bearer for backward compatibility. Only
 * applies to `connection.connection_token` (the free-text field users paste
 * into) — an OAuth-minted access token is always sent as Bearer.
 */
export function buildAuthorizationHeaderValue(token: string): string {
  const trimmed = token.trim();
  return /\s/.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

/**
 * Serialize run metadata for the outbound run-metadata header, dropping it
 * (rather than truncating, which would produce invalid JSON) when it's too
 * large, or unsafe, to forward as a header.
 */
export function serializeRunMetadataHeader(
  runMetadata: Record<string, string> | undefined,
): string | null {
  if (!runMetadata || Object.keys(runMetadata).length === 0) return null;
  const serialized = JSON.stringify(runMetadata);
  // Cap is in bytes, not UTF-16 code units, so measure the encoded size.
  const byteLength = new TextEncoder().encode(serialized).length;
  if (byteLength > MAX_HEADER_VALUE_BYTES) return null;
  return isHeaderSafe(serialized) ? serialized : null;
}

// Names Studio computes itself and merges custom headers over afterwards — a same-named (case-insensitive) custom header would silently override them.
const RESERVED_HEADER_NAMES = new Set(
  [
    "authorization",
    "x-caller-id",
    "x-request-id",
    APP_TOKEN_HEADER,
    ...Object.values(STUDIO_HEADERS),
    ...Object.values(LEGACY_HEADERS),
  ].map((name) => name.toLowerCase()),
);

/**
 * Drop any org-configured custom connection header whose key or value is
 * unsafe (outside the HTTP header ByteString range, or containing a raw
 * CR/LF), oversized, or reserved for Studio's own auth/identity headers —
 * unlike `configuration_state`/`metadata`, `connection_headers.headers` has
 * no schema-level size, byte-range, or name check, but flows straight into
 * every outbound request's headers, where an unsafe key or value throws in
 * `fetch`/undici, an oversized value gets the request rejected with 431 by
 * the downstream server/proxy, and a reserved name overrides Studio's own
 * computed auth headers.
 */
export function sanitizeCustomHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const byteLength = new TextEncoder().encode(value).length;
    if (
      !isHeaderSafe(key) ||
      byteLength > MAX_HEADER_VALUE_BYTES ||
      !isHeaderSafe(value) ||
      RESERVED_HEADER_NAMES.has(key.toLowerCase())
    ) {
      console.warn(
        `[Proxy] Dropping unsafe, oversized, or reserved custom header "${key}"`,
      );
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

/**
 * Build request headers for HTTP-based connections
 * Handles configuration token issuance and OAuth token refresh
 *
 * @param connection - Connection entity from database
 * @param ctx - Studio context
 * @param superUser - Whether to use superuser mode for background processes
 * @returns Headers object ready to be used in HTTP requests
 */
export async function buildRequestHeaders(
  connection: ConnectionEntity,
  ctx: StudioContext,
  superUser: boolean,
): Promise<Record<string, string>> {
  return ctx.tracer.startActiveSpan(
    "studio.connection.build_headers",
    { attributes: { "connection.id": connection.id } },
    async (span) => {
      try {
        const result = await _buildRequestHeaders(connection, ctx, superUser);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (err) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error).message,
        });
        span.recordException(err as Error);
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

const TOKEN_TTL_SECONDS = 5 * 60;

/** Names one configuration state, so an MCP can tell which one the vault gave it. */
export function configurationStateHash(state: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(stripBindingMetadata(state)))
    .digest("base64url");
}

/**
 * The state the token carries. A connection whose MCP reads its secrets back
 * from Studio gets them left out, with the hash and proof it needs to do so.
 */
export async function tokenState(
  connection: ConnectionEntity,
  ctx: StudioContext,
  exp: number,
): Promise<{
  state?: Record<string, unknown>;
  stateHash?: string;
  stateProof?: string;
}> {
  if (!connection.configuration_state) return {};
  const state = stripBindingMetadata(connection.configuration_state) as Record<
    string,
    unknown
  >;
  const secretFields = connection.configuration_secret_fields;
  const organizationId = ctx.organization?.id;
  if (
    connection.configuration_secret_delivery !== "fetch" ||
    !secretFields?.length ||
    !organizationId
  ) {
    return { state };
  }
  // ponytail: one settings read per call to an opted-in connection; cache per org if it shows up in traces.
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  if (!orgFlagEnabled(settings?.flags, "mcp_secrets_via_fetch")) {
    return { state };
  }
  const stateHash = configurationStateHash(state);
  return {
    state: omitSecretConfiguration(state, secretFields),
    stateHash,
    stateProof: stateProof(connection.id, stateHash, exp),
  };
}

async function _buildRequestHeaders(
  connection: ConnectionEntity,
  ctx: StudioContext,
  superUser: boolean,
): Promise<Record<string, string>> {
  const connectionId = connection.id;

  // Issue configuration JWT lazily (only when needed)
  // This avoids issuing tokens when creating proxies that may never be used.
  // Extract connection permissions from configuration state and scopes
  // Format: "KEY::SCOPE" where KEY is in state and state[KEY].value is a connection ID
  // Result: { [connectionId]: [scopes...] }
  const permissions = extractConnectionPermissions(
    connection.configuration_state as Record<string, unknown> | null,
    connection.configuration_scopes,
  );

  const ctxUser = ctx.auth.user;
  const userId =
    ctxUser?.id ??
    ctx.auth.apiKey?.userId ??
    (superUser ? connection.created_by : undefined);

  // Issue short-lived JWT with configuration permissions
  // JWT can be decoded directly by downstream to access payload
  // TODO: The superUser fallback to connection.created_by is a workaround for background
  // processes (e.g., event-triggered handlers) that need a userId but aren't acting as a
  // real user. This causes monitoring to incorrectly attribute actions to the connection
  // creator. Better solution: create a dedicated "Decopilot" service user per organization
  // for automated actions, so they're properly distinguished from real user activity.
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const [configurationToken, error] = userId
    ? await issueStudioToken(
        {
          sub: userId,
          user: {
            id: userId,
            email: ctxUser?.email,
            name: ctxUser?.name,
            role: ctxUser?.role,
          },
          metadata: {
            ...(await tokenState(connection, ctx, exp)),
            studioUrl: ctx.baseUrl,
            meshUrl: ctx.baseUrl,
            connectionId,
            organizationId: ctx.organization?.id,
            organizationName: ctx.organization?.name,
            organizationSlug: ctx.organization?.slug,
          },
          permissions,
        },
        exp,
      )
        .then((token) => [token, null] as const)
        .catch((error) => [null, error] as const)
    : [null, new Error("User ID required to issue configuration token")];

  if (error) {
    console.error("Failed to issue configuration token:", error);
  }

  const callerConnectionId = ctx.auth.user?.connectionId;
  const headers: Record<string, string> = {
    ...(callerConnectionId ? { "x-caller-id": callerConnectionId } : {}),
    ...(ctx.metadata.wellKnownForwardableHeaders ?? {}),
    "x-request-id": ctx.metadata.requestId,
  };

  // Forward per-run metadata (e.g. from a webhook trigger) so a downstream MCP
  // server can read run-scoped context from the request instead of a tool arg.
  const runMetadataHeader = serializeRunMetadataHeader(
    ctx.metadata.runMetadata,
  );
  if (runMetadataHeader) {
    writeStudioHeader(headers, "runMetadata", runMetadataHeader);
  } else if (
    ctx.metadata.runMetadata &&
    Object.keys(ctx.metadata.runMetadata).length > 0
  ) {
    console.warn(
      `[Proxy] runMetadata for connection ${connectionId} exceeds ${MAX_HEADER_VALUE_BYTES} bytes, dropping header`,
    );
  }

  // Try to get cached token from downstream_tokens first
  // This supports OAuth token refresh for connections that use OAuth
  let accessToken: string | null = null;
  let accessTokenIsRawConnectionToken = false;

  const repoScope = getRepoScope(connection);
  const useLegacyRepoMint = !!repoScope?.sourceConnectionId;

  if (useLegacyRepoMint) {
    try {
      accessToken = await ensureRepoScopedToken(ctx, connection);
    } catch (err) {
      console.error("[Proxy] repo-scoped legacy token mint failed", {
        connectionId,
        error: (err as Error).message,
      });
    }
  } else {
    const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
    const tokenResult = await getValidDownstreamAccessToken({
      connectionId,
      connectionUrl: connection.connection_url,
      tokenStorage,
    });

    if (tokenResult.accessToken) {
      accessToken = tokenResult.accessToken;
    } else if (tokenResult.state === "expired_without_refresh") {
      console.warn(
        `[Proxy] Token expired for ${connectionId} with no refresh capability`,
      );
    }
    // `refresh_failed` is already logged (once per backoff window) by the
    // refresh primitive with full detail; the proxy falls back to the
    // connection token below, so no second log here.
  }

  // Fall back to connection token if no cached token
  if (!accessToken && connection.connection_token) {
    accessToken = connection.connection_token;
    accessTokenIsRawConnectionToken = true;
  }
  const serviceToken = accessToken
    ? null
    : serviceTokenFor(connection.connection_url);
  if (serviceToken) accessToken = serviceToken;

  // Add authorization header if we have a token
  if (accessToken) {
    headers["Authorization"] = accessTokenIsRawConnectionToken
      ? buildAuthorizationHeaderValue(accessToken)
      : `Bearer ${accessToken}`;
  }

  // Add configuration token if issued
  if (configurationToken) {
    writeStudioHeader(headers, "token", configurationToken);
  }

  const appToken = await connectionAppToken(connection, ctx);
  if (appToken) headers[APP_TOKEN_HEADER] = appToken;

  return headers;
}

/**
 * The proxy mints one app token per (app, person, credential, organization) a
 * minute at most, instead of a few database reads on every tool call. The
 * key names the credential (an API key's id, an OAuth client and its tool
 * scopes, a session) and its expiry, so a token is never reused by another
 * credential.
 */
const APP_TOKEN_REUSE_MS = 60_000;
const APP_TOKEN_CACHE_MAX = 5_000;
const appTokens = new Map<string, { token: string; until: number }>();

export function appTokenCacheKey(
  ctx: StudioContext,
  appId: string,
  organizationId: string,
): string | null {
  const a = ctx.auth;
  if (!a.user?.id || !a.method) return null;
  const scopes = ctx.boundAuth?.oauthToolScopes
    ? [...ctx.boundAuth.oauthToolScopes].sort().join(",")
    : "";
  return JSON.stringify([
    appId,
    a.user.id,
    a.method,
    a.apiKey?.id ?? null,
    a.oauthClientId ?? null,
    scopes,
    a.credentialExpiresAt?.getTime() ?? null,
    a.impersonatedBy ?? null,
    a.onBehalfOf ?? false,
    organizationId,
  ]);
}

/**
 * Is `connection` the org's built-in deco Editor connection, for the org this
 * request acts in, pointing at the allowlisted editor origin? Only then does
 * it get the viewer's app token: the in-memory entity (branded, never a
 * stored row; reserved ids cannot be stored), whose id, organization and the
 * request's organization agree, and whose URL is `<editor origin>/mcp`.
 */
export function isEditorConnectionFor(
  connection: Pick<
    ConnectionEntity,
    "id" | "organization_id" | "connection_url"
  >,
  organizationId: string | undefined,
  allowedOrigins: readonly string[] | undefined,
): boolean {
  const idOrg = parseEditorConnectionId(connection.id);
  if (!idOrg || !organizationId) return false;
  if (connection.organization_id !== idOrg || idOrg !== organizationId) {
    return false;
  }
  if (!isWellKnownEditorConnection(connection)) return false;
  const origin = editorConnectionOrigin(allowedOrigins);
  return !!origin && connection.connection_url === `${origin}/mcp`;
}

/**
 * Whether `ctx` runs a chat's model: a sandbox run's key (bound to its
 * thread) or an in-process run (`dispatch-run` sets `metadata.threadId`).
 * Chat runs get no editor app token (decision of 2026-12-05): a Blocks v8
 * chat reaches the editor only for `edit_open_draft`, which needs none, and
 * the open editor frame saves the change with the person's own session.
 */
export function isChatRunContext(
  ctx: Pick<StudioContext, "auth" | "metadata">,
): boolean {
  return !!ctx.auth.boundThreadId || !!ctx.metadata?.threadId;
}

/**
 * The first-party app whose allowlisted origin (`appConnectionOrigins`)
 * `connection` points at, when the connection belongs to the org this request
 * acts in; null otherwise. Only https origins count (http for localhost dev).
 * The app itself must still check the token's organization: any member who
 * may add connections can point one at an allowlisted origin.
 */
export function allowlistedAppFor(
  connection: Pick<ConnectionEntity, "organization_id" | "connection_url">,
  organizationId: string | undefined,
  appOrigins: Readonly<Record<string, readonly string[]>>,
): AppManifest | null {
  if (!organizationId || connection.organization_id !== organizationId) {
    return null;
  }
  for (const [id, origins] of Object.entries(appOrigins)) {
    const safe = origins.filter((o) => editorConnectionOrigin([o]) === o);
    if (allowedMcpAppUrl(connection.connection_url, safe)) {
      return appManifest(id);
    }
  }
  return null;
}

/**
 * Whether `connection` would receive a per-caller app token: either the org's
 * built-in editor connection or a connection at a first-party app's allowlisted
 * origin. Used by the lazy client to skip org-scoped read caching (the results
 * depend on the caller's credential and permissions).
 */
export function receivesAppToken(
  connection: Pick<
    ConnectionEntity,
    "id" | "organization_id" | "connection_url"
  >,
  organizationId: string | undefined,
  mcpAppUrlOrigins?: readonly string[],
  appConnectionOrigins?: Readonly<Record<string, readonly string[]>>,
): boolean {
  const settings = getSettings();
  const editorOrigins = mcpAppUrlOrigins ?? settings.mcpAppUrlOrigins;
  const appOrigins = appConnectionOrigins ?? settings.appConnectionOrigins;
  return (
    isEditorConnectionFor(connection, organizationId, editorOrigins) ||
    allowlistedAppFor(connection, organizationId, appOrigins) !== null
  );
}

/**
 * The viewing person's app token for `connection`: the editor's on the org's
 * built-in deco Editor connection (`isEditorConnectionFor`), another app's on
 * a connection at that app's allowlisted origin (`allowlistedAppFor`); null
 * otherwise, and when the credential may not hold one (a Studio JWT, an
 * impersonated session, a background run): the app then refuses the call.
 * The token names site settings only when it names one site. Never throws.
 */
export async function connectionAppToken(
  connection: Pick<
    ConnectionEntity,
    "id" | "organization_id" | "connection_url"
  >,
  ctx: StudioContext,
): Promise<string | null> {
  const connectionId = connection.id;
  const settings = getSettings();
  const app = isEditorConnectionFor(
    connection,
    ctx.organization?.id,
    settings.mcpAppUrlOrigins,
  )
    ? EDITOR_APP
    : allowlistedAppFor(
        connection,
        ctx.organization?.id,
        settings.appConnectionOrigins,
      );
  if (!app) return null;
  // The editor's token never goes to a chat run (see isChatRunContext).
  if (app.id === EDITOR_APP.id && isChatRunContext(ctx)) return null;
  const organizationId = connection.organization_id;
  const key = appTokenCacheKey(ctx, app.id, organizationId);
  const now = Date.now();
  const cached = key ? appTokens.get(key) : undefined;
  if (cached && cached.until > now) return cached.token;
  try {
    const result = await issueAppToken(ctx, app, {
      org: organizationId,
      by: "id",
      allowSession: true,
      truncate: true,
      settings: "single-site",
      signer: betterAuthSigner(ctx.authInstance),
    });
    if ("token" in result) {
      if (key) {
        if (appTokens.size >= APP_TOKEN_CACHE_MAX) appTokens.clear();
        // Reused for a minute: it still has four or more minutes left then.
        appTokens.set(key, {
          token: result.token,
          until: Math.min(
            now + APP_TOKEN_REUSE_MS,
            (result.claims.exp - 240) * 1000,
          ),
        });
      }
      return result.token;
    }
    if (result.status !== 403 && result.status !== 401) {
      console.warn("[Proxy] no app token", {
        app: app.id,
        connectionId,
        code: result.code,
      });
    }
    return null;
  } catch (error) {
    console.error("[Proxy] app token failed", {
      app: app.id,
      connectionId,
      error: (error as Error).message,
    });
    return null;
  }
}
