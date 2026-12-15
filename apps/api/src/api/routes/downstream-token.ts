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
  type DownstreamTokenData,
} from "../../storage/downstream-token";
import { announceConnected } from "../../tools/channels/provider";
import { handRegisteredClientSecret } from "./oauth-proxy-metadata";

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
  ) => Promise<string | null> = resolveOriginTokenEndpoint,
): Promise<{ clientSecret: string; tokenEndpoint: string } | null> {
  const clientSecret = handRegisteredClientSecret(
    connection.oauth_config,
    clientId,
  );
  if (!clientSecret || !connection.connection_url) return null;
  const tokenEndpoint = await discoverTokenEndpoint(
    connection.connection_url,
  ).catch(() => null);
  return tokenEndpoint ? { clientSecret, tokenEndpoint } : null;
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
    const pinnedEndpoint =
      stored?.tokenEndpoint && !stored.tokenEndpoint.includes("/oauth-proxy/")
        ? stored.tokenEndpoint
        : null;
    const discoverTokenEndpoint = async (connectionUrl: string) =>
      pinnedEndpoint ?? (await resolveOriginTokenEndpoint(connectionUrl));

    // If tokenEndpoint is a proxy URL (goes through /oauth-proxy/), resolve the
    // origin's actual token endpoint so server-side refresh calls origin directly
    // instead of making a self-referential call through the proxy.
    let resolvedTokenEndpoint = body.tokenEndpoint ?? null;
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
            const u = new URL(originEndpoint);
            if (u.protocol === "http:" || u.protocol === "https:") {
              resolvedTokenEndpoint = originEndpoint;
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
