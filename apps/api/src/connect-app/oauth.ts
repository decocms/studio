/**
 * The OAuth leg of a connect-app link, run on the server. Inside Studio the
 * browser runs it (`authenticateMcp`, a popup, PKCE kept in the opener's
 * memory). A link opened in WhatsApp's browser has no opener and no session,
 * so here the server discovers the app's authorization server, registers a
 * client, keeps the PKCE verifier on the claim, and exchanges the code
 * itself. Discovery, the SSRF guards and the DCR metadata are the OAuth
 * proxy's (`oauthProxyHandler`), so both flows reach the same provider the
 * same way.
 */

import { createHash, randomBytes } from "node:crypto";
import { isDecoHostedMcp } from "@/core/deco-constants";
import { createNoRedirectFetch } from "@/mcp-clients/url-security";
import {
  assertOriginEndpointIsSafe,
  fetchAuthorizationServerMetadata,
  fetchProtectedResourceMetadata,
  firstAuthorizationServer,
} from "@/api/routes/oauth-proxy";
import type { ConnectAppAttempt } from "@/storage/connect-app-claims";

const FETCH_TIMEOUT_MS = 15_000;

/** Marks an OAuth `state` as a connect-app link's, so `/oauth/callback` hands it to the server. */
const CONNECT_APP_STATE_PREFIX = "cac.";

export type ConnectAppOAuthErrorCode =
  | "not_oauth"
  | "registration_failed"
  | "exchange_failed";

export class ConnectAppOAuthError extends Error {
  constructor(
    readonly code: ConnectAppOAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectAppOAuthError";
  }
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/** `cac.<claimId>.<nonce>`: names the link, and the attempt by a secret only the server holds. */
export function connectAppState(claimId: string, nonce: string): string {
  return `${CONNECT_APP_STATE_PREFIX}${claimId}.${nonce}`;
}

export function parseConnectAppState(
  state: string | null | undefined,
): { claimId: string; nonce: string } | null {
  const match = /^cac\.(cac_[\w-]{1,64})\.([\w-]{43})$/.exec(state ?? "");
  return match ? { claimId: match[1]!, nonce: match[2]! } : null;
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

async function safeEndpoint(value: unknown): Promise<string | null> {
  const url = httpUrl(value);
  if (!url) return null;
  return (await assertOriginEndpointIsSafe(url)) ? null : url;
}

const noRedirectFetch = createNoRedirectFetch();

export interface ConnectAppConnection {
  id: string;
  connection_url: string;
  oauth_config: { clientId: string; clientSecret?: string } | null;
  metadata: Record<string, unknown> | null;
}

export interface ConnectAppOrganization {
  id: string;
  slug: string;
  name: string;
}

export interface AuthorizationParams {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  scopes: string[];
  decoHosted: boolean;
}

/** The provider's authorize URL for one attempt. Pure. */
export function buildAuthorizeUrl(params: AuthorizationParams): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", params.resource);
  if (params.scopes.length > 0) {
    url.searchParams.set("scope", params.scopes.join(" "));
  }
  if (params.decoHosted) {
    url.searchParams.set("auto_personal", "true");
    url.searchParams.set("force_new", "true");
  }
  return url.href;
}

/**
 * Discover the app's authorization server, register a client (or use the
 * connection's own), and return where to send the person plus what the
 * callback needs to finish.
 */
export async function planAuthorization(input: {
  claimId: string;
  connection: ConnectAppConnection;
  organization: ConnectAppOrganization;
  redirectUri: string;
  clientName: string;
}): Promise<{ authorizeUrl: string; attempt: ConnectAppAttempt }> {
  const { connection, organization, redirectUri } = input;
  const connectionUrl = connection.connection_url;
  const resource =
    typeof connection.metadata?.oauthResource === "string" &&
    connection.metadata.oauthResource.length > 0
      ? connection.metadata.oauthResource
      : connectionUrl;

  let authServer = new URL(connectionUrl).origin;
  let scopes: string[] = [];
  const resourceRes = await fetchProtectedResourceMetadata(connectionUrl);
  if (resourceRes.ok) {
    const data: unknown = await resourceRes.json().catch(() => null);
    authServer = firstAuthorizationServer(data) ?? authServer;
    const supported =
      typeof data === "object" && data !== null
        ? (data as { scopes_supported?: unknown }).scopes_supported
        : undefined;
    if (Array.isArray(supported)) {
      scopes = supported.filter((s): s is string => typeof s === "string");
    }
  } else {
    await resourceRes.body?.cancel().catch(() => {});
  }

  const asRes = await fetchAuthorizationServerMetadata(authServer);
  if (!asRes.ok) {
    await asRes.body?.cancel().catch(() => {});
    throw new ConnectAppOAuthError(
      "not_oauth",
      "The app has no authorization server",
    );
  }
  const metadata = (await asRes.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const authorizationEndpoint = await safeEndpoint(
    metadata.authorization_endpoint,
  );
  const tokenEndpoint = await safeEndpoint(metadata.token_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new ConnectAppOAuthError(
      "not_oauth",
      "The app's authorization server has no usable endpoints",
    );
  }

  const client = connection.oauth_config?.clientId
    ? {
        clientId: connection.oauth_config.clientId,
        clientSecret: connection.oauth_config.clientSecret ?? null,
      }
    : await registerClient({
        registrationEndpoint: await safeEndpoint(
          metadata.registration_endpoint,
        ),
        redirectUri,
        clientName: input.clientName,
        organization,
      });

  const { verifier, challenge } = pkcePair();
  const nonce = base64url(randomBytes(32));
  return {
    authorizeUrl: buildAuthorizeUrl({
      authorizationEndpoint,
      clientId: client.clientId,
      redirectUri,
      state: connectAppState(input.claimId, nonce),
      codeChallenge: challenge,
      resource,
      scopes,
      decoHosted: isDecoHostedMcp(connectionUrl),
    }),
    attempt: {
      nonce,
      codeVerifier: verifier,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tokenEndpoint,
      redirectUri,
      resource,
    },
  };
}

/** RFC 7591 registration, with the org in `metadata` as the proxy sends it. */
async function registerClient(input: {
  registrationEndpoint: string | null;
  redirectUri: string;
  clientName: string;
  organization: ConnectAppOrganization;
}): Promise<{ clientId: string; clientSecret: string | null }> {
  if (!input.registrationEndpoint) {
    throw new ConnectAppOAuthError(
      "registration_failed",
      "The app doesn't register clients",
    );
  }
  const res = await noRedirectFetch(input.registrationEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      redirect_uris: [input.redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: input.clientName,
      metadata: {
        organization_id: input.organization.id,
        organization_slug: input.organization.slug,
        organization_name: input.organization.name,
      },
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as {
    client_id?: unknown;
    client_secret?: unknown;
  } | null;
  if (!res.ok || typeof body?.client_id !== "string" || !body.client_id) {
    throw new ConnectAppOAuthError(
      "registration_failed",
      `Client registration failed (${res.status})`,
    );
  }
  return {
    clientId: body.client_id,
    clientSecret:
      typeof body.client_secret === "string" && body.client_secret
        ? body.client_secret
        : null,
  };
}

export interface ExchangedTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  scope: string | null;
}

/** The token-request body for an authorization code. Pure. */
export function tokenRequestBody(
  attempt: ConnectAppAttempt,
  code: string,
): URLSearchParams {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: attempt.redirectUri,
    code_verifier: attempt.codeVerifier,
    client_id: attempt.clientId,
  });
  if (attempt.clientSecret) body.set("client_secret", attempt.clientSecret);
  if (attempt.resource) body.set("resource", attempt.resource);
  return body;
}

/** Trade the code for tokens at the provider's own token endpoint. */
export async function exchangeCode(
  attempt: ConnectAppAttempt,
  code: string,
): Promise<ExchangedTokens> {
  // DNS can change between the start and now.
  if (!(await safeEndpoint(attempt.tokenEndpoint))) {
    throw new ConnectAppOAuthError("exchange_failed", "Token endpoint refused");
  }
  const res = await noRedirectFetch(attempt.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: tokenRequestBody(attempt, code).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  } | null;
  if (!res.ok || typeof body?.access_token !== "string" || !body.access_token) {
    throw new ConnectAppOAuthError(
      "exchange_failed",
      `Token exchange failed (${res.status})`,
    );
  }
  return {
    accessToken: body.access_token,
    refreshToken:
      typeof body.refresh_token === "string" ? body.refresh_token : null,
    expiresIn:
      typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
        ? body.expires_in
        : null,
    scope: typeof body.scope === "string" ? body.scope : null,
  };
}
