import {
  authenticateMcp,
  isConnectionAuthenticated,
  type OAuthTokenInfo,
} from "@/lib/mcp-oauth";

export interface AuthenticateAndPersistParams {
  connectionId: string;
  orgId: string;
  orgSlug: string;
  /** Called with the raw token when the oauth-token POST fails, to persist as connection_token. */
  persistFallback: (token: string) => Promise<void>;
}

/** Authenticate a connection via OAuth if it needs it, and persist the token.
 * Returns { ran:false } when no OAuth was required (already authed / no OAuth support).
 * Mirrors the tail of handleConnectAndAdd. */
export async function authenticateAndPersistOAuth({
  connectionId,
  orgId,
  orgSlug,
  persistFallback,
}: AuthenticateAndPersistParams): Promise<{
  ran: boolean;
  ok: boolean;
  error: string | null;
}> {
  const mcpProxyUrl = new URL(
    `/api/${orgSlug}/mcp/${connectionId}`,
    window.location.origin,
  );
  const authStatus = await isConnectionAuthenticated({
    url: mcpProxyUrl.href,
    token: null,
    orgId,
  });

  if (!authStatus.supportsOAuth || authStatus.isAuthenticated) {
    return { ran: false, ok: true, error: null };
  }

  const { token, tokenInfo, error } = await authenticateMcp({
    connectionId,
    orgSlug,
    scope: "offline_access",
  });
  if (error || !token) {
    return { ran: true, ok: false, error: error ?? "no token received" };
  }

  await persistOAuthToken({
    connectionId,
    orgSlug,
    token,
    tokenInfo,
    persistFallback,
  });
  return { ran: true, ok: true, error: null };
}

/** Store an OAuth result on the connection; `persistFallback` keeps the raw
 * token when the full grant cannot be stored. */
export async function persistOAuthToken({
  connectionId,
  orgSlug,
  token,
  tokenInfo,
  persistFallback,
}: Pick<
  AuthenticateAndPersistParams,
  "connectionId" | "orgSlug" | "persistFallback"
> & { token: string; tokenInfo: OAuthTokenInfo | null }): Promise<void> {
  if (tokenInfo) {
    try {
      const response = await fetch(
        `/api/${orgSlug}/connections/${connectionId}/oauth-token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            accessToken: tokenInfo.accessToken,
            refreshToken: tokenInfo.refreshToken,
            expiresIn: tokenInfo.expiresIn,
            scope: tokenInfo.scope,
            clientId: tokenInfo.clientId,
            clientSecret: tokenInfo.clientSecret,
            tokenEndpoint: tokenInfo.tokenEndpoint,
          }),
        },
      );
      if (!response.ok) await persistFallback(token);
    } catch {
      await persistFallback(token);
    }
  } else {
    await persistFallback(token);
  }
}
