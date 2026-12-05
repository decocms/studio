/**
 * First-party app tokens (hosted/app-token.ts), instance-level:
 *
 *   GET  /api/_apps/jwks          the public keys of app tokens: the current
 *                                 one and, during a rotation, the previous
 *                                 one (no auth)
 *   POST /api/_apps/:app/token    { org, site? } → { token, expiresAt, … }
 *
 * The token route takes a person's MCP OAuth access token or an
 * organization-bound API key, never a session cookie or a Studio JWT.
 */

import { Hono } from "hono";
import { appManifest } from "@decocms/shared/app-catalog";
import type { StudioContext } from "@/core/studio-context";
import { getSettings } from "@/settings";
import {
  issueAppToken,
  loadAppSigningKey,
  previousAppPublicJwk,
} from "@/hosted/app-token";

/** Token requests per user per minute, per instance (a client caches tokens for minutes). */
const TOKEN_RATE_PER_MINUTE = 60;
const MAX_TRACKED_USERS = 10_000;
const windows = new Map<string, { start: number; n: number }>();

/** A fixed one-minute window per user; false past the limit. */
export function allowTokenRequest(userId: string, now = Date.now()): boolean {
  const w = windows.get(userId);
  if (!w || now - w.start >= 60_000) {
    if (windows.size >= MAX_TRACKED_USERS) windows.clear();
    windows.set(userId, { start: now, n: 1 });
    return true;
  }
  w.n++;
  return w.n <= TOKEN_RATE_PER_MINUTE;
}

/** For tests. */
export function resetTokenRate() {
  windows.clear();
}

export const APPS_API_PREFIX = "/api/_apps";

type AppsEnv = { Variables: { studioContext: StudioContext } };

export const createAppRoutes = () => {
  const app = new Hono<AppsEnv>();

  app.get("/jwks", async (c) => {
    const settings = getSettings();
    const keys = [];
    if (settings.appTokenSigningKey) {
      keys.push(
        (await loadAppSigningKey(settings.appTokenSigningKey)).publicJwk,
      );
    }
    const previous = await previousAppPublicJwk(
      settings.appTokenPreviousPublicKey,
    );
    if (previous && !keys.some((k) => k.kid === previous.kid)) {
      keys.push(previous);
    }
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ keys });
  });

  app.post("/:app/token", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const userId = c.get("studioContext").auth.user?.id;
    if (userId && !allowTokenRequest(userId)) {
      c.header("Retry-After", "60");
      return c.json(
        { error: "too many token requests", code: "rate_limited" },
        429,
      );
    }
    const manifest = appManifest(c.req.param("app"));
    if (!manifest)
      return c.json({ error: "unknown app", code: "not_found" }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      org?: unknown;
      site?: unknown;
    } | null;
    if (
      !body ||
      typeof body.org !== "string" ||
      (body.site !== undefined && typeof body.site !== "string")
    ) {
      return c.json(
        {
          error: "body must be { org: string, site?: string }",
          code: "bad_request",
        },
        400,
      );
    }
    const result = await issueAppToken(c.get("studioContext"), manifest, {
      org: body.org,
      site: body.site as string | undefined,
      signingKey: getSettings().appTokenSigningKey,
    });
    if ("status" in result) {
      return c.json({ error: result.error, code: result.code }, result.status);
    }
    return c.json({
      token: result.token,
      tokenType: "at+jwt",
      expiresAt: new Date(result.claims.exp * 1000).toISOString(),
    });
  });

  return app;
};
