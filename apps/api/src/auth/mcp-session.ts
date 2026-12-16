/**
 * `auth.api.getMcpSession`: the MCP OAuth access token behind a request.
 *
 * The `mcp()` plugin Better Auth removed in 1.7 provided this; the OAuth
 * provider that replaced it only verifies tokens through its HTTP
 * introspection endpoint, which needs client credentials. Studio resolves
 * every bearer token in-process (`core/context-factory.ts`), so this plugin
 * keeps the same server-only call and the same result shape, now read from
 * the provider's table.
 *
 * The provider stores a SHA-256 of each token, never the token
 * (`storeTokens: "hashed"`); `hashOAuthToken` is that hash, for the few
 * places that look a token up directly.
 */

import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { bearerToken } from "./mcp-userinfo";

/** What `getMcpSession` returns for a live token; expiry is the caller's to check. */
export interface McpSession {
  userId: string;
  clientId: string | null;
  /** Space-separated, as the old plugin returned them. */
  scopes: string;
  accessTokenExpiresAt: Date | null;
}

interface AccessTokenRow {
  userId?: string | null;
  clientId?: string | null;
  sessionId?: string | null;
  scopes?: string[] | string | null;
  expiresAt?: Date | string | null;
  revoked?: Date | string | null;
}

interface SessionRow {
  expiresAt: Date | string;
}

/** The provider's hashed token storage: base64url SHA-256, no padding. */
export function hashOAuthToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

function joinScopes(scopes: AccessTokenRow["scopes"]): string {
  if (Array.isArray(scopes)) return scopes.join(" ");
  return typeof scopes === "string" ? scopes : "";
}

export const mcpSession = () =>
  ({
    id: "studio-mcp-session",
    endpoints: {
      getMcpSession: createAuthEndpoint(
        "/studio/mcp-session",
        {
          method: "GET",
          requireHeaders: true,
          // Never routed over HTTP; `auth.api.getMcpSession` only.
          metadata: { SERVER_ONLY: true },
        },
        async (ctx): Promise<McpSession | null> => {
          const token = bearerToken(ctx.headers?.get("authorization"));
          if (!token) return null;
          const row = await ctx.context.adapter.findOne<AccessTokenRow>({
            model: "oauthAccessToken",
            where: [{ field: "token", value: hashOAuthToken(token) }],
          });
          if (!row?.userId || row.revoked) return null;
          // A token issued with the code is bound to the browser session that
          // approved it, as the provider's own introspection treats it; one
          // issued by a refresh carries no session.
          if (row.sessionId) {
            const session = await ctx.context.adapter.findOne<SessionRow>({
              model: "session",
              where: [{ field: "id", value: row.sessionId }],
            });
            if (!session || new Date(session.expiresAt) <= new Date()) {
              return null;
            }
          }
          return {
            userId: row.userId,
            clientId: row.clientId ?? null,
            scopes: joinScopes(row.scopes),
            accessTokenExpiresAt: row.expiresAt
              ? new Date(row.expiresAt)
              : null,
          };
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
