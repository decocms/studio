/**
 * Downstream Token API Routes
 *
 * Handles OAuth token management for downstream MCP connections.
 * Called from frontend after OAuth authentication to persist tokens.
 */

import { signsInFromSandbox } from "@decocms/shared/sdk";
import { Hono } from "hono";
import type { StudioContext } from "../../core/studio-context";
import { canRefresh } from "../../oauth/token-refresh";
import { resolveOriginTokenEndpoint } from "../../oauth/resolve-token-endpoint";
import {
  DownstreamTokenStorage,
  isServerControlledTokenEndpoint,
  type DownstreamTokenData,
} from "../../storage/downstream-token";
import type { TokenEndpointSource } from "../../storage/types";
import { announceConnected } from "../../tools/channels/provider";
import { handRegisteredClientSecret } from "./oauth-proxy-metadata";

/** A token endpoint Studio's server code chose, and how. */
interface ServerTokenEndpoint {
  tokenEndpoint: string;
  tokenEndpointSource: TokenEndpointSource;
}

async function discoverOriginTokenEndpoint(
  connectionUrl: string,
): Promise<ServerTokenEndpoint | null> {
  const tokenEndpoint = await resolveOriginTokenEndpoint(connectionUrl);
  return tokenEndpoint
    ? { tokenEndpoint, tokenEndpointSource: "server_discovered" }
    : null;
}

/**
 * The stored grant's token endpoint, when Studio's server code chose it (the
 * proxy pinned it at authorization, or discovery found it). An endpoint a
 * request body saved earlier is not reused: a member could have named any
 * URL there, and this one may get a hand-registered secret.
 */
export function serverChosenStoredEndpoint(
  stored: {
    tokenEndpoint: string | null;
    tokenEndpointSource?: TokenEndpointSource | null;
  } | null,
): ServerTokenEndpoint | null {
  if (
    !stored?.tokenEndpoint ||
    stored.tokenEndpoint.includes("/oauth-proxy/") ||
    !stored.tokenEndpointSource ||
    !isServerControlledTokenEndpoint(stored.tokenEndpointSource)
  ) {
    return null;
  }
  return {
    tokenEndpoint: stored.tokenEndpoint,
    tokenEndpointSource: stored.tokenEndpointSource,
  };
}

/**
 * A hand-registered client's secret never reaches the browser, so the grant
 * the browser saves gets it here, for server-side refresh. Refresh posts the
 * secret to the stored token endpoint, so that endpoint comes from the
 * server side (the endpoint pinned at authorization, else discovery), never
 * from the request; without one, the grant is saved without the secret.
 */
export async function handRegisteredGrant(
  connection: {
    connection_url?: string | null;
    oauth_config?: { clientId?: string; clientSecret?: string } | null;
  },
  clientId: string | null | undefined,
  discoverTokenEndpoint: (
    connectionUrl: string,
  ) => Promise<ServerTokenEndpoint | null> = discoverOriginTokenEndpoint,
): Promise<(ServerTokenEndpoint & { clientSecret: string }) | null> {
  const clientSecret = handRegisteredClientSecret(
    connection.oauth_config,
    clientId,
  );
  if (!clientSecret || !connection.connection_url) return null;
  const endpoint = await discoverTokenEndpoint(connection.connection_url).catch(
    () => null,
  );
  return endpoint ? { clientSecret, ...endpoint } : null;
}

// Define Hono variables type
type Variables = {
  studioContext: StudioContext;
};

export const createDownstreamTokenRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  /**
   * POST /api/connections/:connectionId/oauth-token
   *
   * Save OAuth tokens after authentication.
   * Called from frontend after OAuth flow completes.
   */
  app.post("/connections/:connectionId/oauth-token", async (c) => {
    const ctx = c.get("studioContext");
    const connectionId = c.req.param("connectionId");

    // Require authentication
    const userId = ctx.auth.user?.id ?? ctx.auth.apiKey?.userId ?? null;
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      return c.json({ error: "Organization context required" }, 403);
    }

    // Verify connection exists and user has access
    const connection = await ctx.storage.connections.findById(
      connectionId,
      organizationId,
    );
    if (!connection) {
      return c.json({ error: "Connection not found" }, 404);
    }

    // Parse request body
    const body = await c.req.json<{
      accessToken: string;
      refreshToken?: string | null;
      expiresIn?: number | null;
      scope?: string | null;
      clientId?: string | null;
      clientSecret?: string | null;
      tokenEndpoint?: string | null;
    }>();

    if (!body.accessToken) {
      return c.json({ error: "accessToken is required" }, 400);
    }

    if (body.tokenEndpoint) {
      let url: URL;
      try {
        url = new URL(body.tokenEndpoint);
      } catch {
        return c.json({ error: "tokenEndpoint must be a valid URL" }, 400);
      }

      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return c.json({ error: "tokenEndpoint must be an http(s) URL" }, 400);
      }
    }

    // Calculate expiry time. Check absence explicitly, not falsy — 0 is a valid "already expired" value.
    if (
      body.expiresIn !== undefined &&
      body.expiresIn !== null &&
      (typeof body.expiresIn !== "number" || !Number.isFinite(body.expiresIn))
    ) {
      return c.json({ error: "expiresIn must be a finite number" }, 400);
    }
    const expiresAt =
      body.expiresIn === undefined || body.expiresIn === null
        ? null
        : new Date(Date.now() + body.expiresIn * 1000);

    const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
    // The proxy's token leg already saved this grant with the token endpoint
    // pinned when the user authorized. Keep it over a fresh discovery, which
    // an origin could answer with another server once the code is redeemed.
    const stored = await tokenStorage.get(connectionId).catch(() => null);
    const pinnedEndpoint = serverChosenStoredEndpoint(stored);
    const discoverTokenEndpoint = async (connectionUrl: string) =>
      pinnedEndpoint ?? (await discoverOriginTokenEndpoint(connectionUrl));

    // If tokenEndpoint is a proxy URL (goes through /oauth-proxy/), resolve the
    // origin's actual token endpoint so server-side refresh calls origin directly
    // instead of making a self-referential call through the proxy.
    let resolvedTokenEndpoint = body.tokenEndpoint ?? null;
    // Anything the request named stays marked as such, so refresh never
    // sends a client secret there unless discovery confirms it.
    let resolvedTokenEndpointSource: TokenEndpointSource = "client_supplied";
    if (
      resolvedTokenEndpoint?.includes("/oauth-proxy/") &&
      connection.connection_url
    ) {
      try {
        const originEndpoint = await discoverTokenEndpoint(
          connection.connection_url,
        );
        if (originEndpoint) {
          // Apply same URL/protocol validation as the user-supplied tokenEndpoint
          try {
            const u = new URL(originEndpoint.tokenEndpoint);
            if (u.protocol === "http:" || u.protocol === "https:") {
              resolvedTokenEndpoint = originEndpoint.tokenEndpoint;
              resolvedTokenEndpointSource = originEndpoint.tokenEndpointSource;
            }
          } catch {
            // Invalid URL from discovery — keep proxy URL as fallback
          }
        }
      } catch {
        // Keep proxy URL as fallback
      }
    }

    const handRegistered = body.clientSecret
      ? null
      : await handRegisteredGrant(
          connection,
          body.clientId,
          discoverTokenEndpoint,
        );

    // Save token
    const tokenData: DownstreamTokenData = {
      connectionId,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? null,
      scope: body.scope ?? null,
      expiresAt,
      clientId: body.clientId ?? null,
      clientSecret: handRegistered?.clientSecret ?? body.clientSecret ?? null,
      tokenEndpoint: handRegistered?.tokenEndpoint ?? resolvedTokenEndpoint,
      tokenEndpointSource:
        handRegistered?.tokenEndpointSource ?? resolvedTokenEndpointSource,
    };

    const token = await tokenStorage.upsert(tokenData);
    // A channel bot that sent this connection's link goes on without waiting.
    void announceConnected(organizationId, connectionId);

    return c.json({
      success: true,
      expiresAt: token.expiresAt,
    });
  });

  /**
   * DELETE /api/connections/:connectionId/oauth-token
   *
   * Delete OAuth token for a connection.
   */
  app.delete("/connections/:connectionId/oauth-token", async (c) => {
    const ctx = c.get("studioContext");
    const connectionId = c.req.param("connectionId");

    const userId = ctx.auth.user?.id ?? ctx.auth.apiKey?.userId ?? null;
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      return c.json({ error: "Organization context required" }, 403);
    }

    // Verify connection exists and belongs to the user's organization
    const connection = await ctx.storage.connections.findById(
      connectionId,
      organizationId,
    );
    if (!connection) {
      return c.json({ error: "Connection not found" }, 404);
    }

    const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
    await tokenStorage.delete(connectionId);

    return c.json({ success: true });
  });

  /**
   * GET /api/connections/:connectionId/oauth-token/status
   *
   * Check if there's a valid cached token for a connection.
   */
  app.get("/connections/:connectionId/oauth-token/status", async (c) => {
    const ctx = c.get("studioContext");
    const connectionId = c.req.param("connectionId");

    const userId = ctx.auth.user?.id ?? ctx.auth.apiKey?.userId ?? null;
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const organizationId = ctx.organization?.id;
    if (!organizationId) {
      return c.json({ error: "Organization context required" }, 403);
    }

    // Verify connection exists and belongs to the user's organization
    const connection = await ctx.storage.connections.findById(
      connectionId,
      organizationId,
    );
    if (!connection) {
      return c.json({ error: "Connection not found" }, 404);
    }

    const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
    const token = await tokenStorage.get(connectionId);
    const sandboxSignIn = signsInFromSandbox(connection.connection_url);

    if (!token) {
      return c.json({
        hasToken: false,
        isExpired: true,
        canRefresh: false,
        sandboxSignIn,
      });
    }

    const isExpired = tokenStorage.isExpired(token);

    return c.json({
      sandboxSignIn,
      hasToken: true,
      isExpired,
      canRefresh: canRefresh(token),
      expiresAt: token.expiresAt,
    });
  });

  return app;
};
