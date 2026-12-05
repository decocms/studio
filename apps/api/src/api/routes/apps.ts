/**
 * First-party app tokens (hosted/app-token.ts), instance-level:
 *
 *   GET  /api/_apps/jwks          the public key of app tokens (no auth)
 *   POST /api/_apps/:app/token    { org, site? } → { token, expiresAt, … }
 *
 * The token route takes a person's MCP OAuth access token or an
 * organization-bound API key, never a session cookie or a Studio JWT.
 */

import { Hono } from "hono";
import { appManifest } from "@decocms/shared/app-catalog";
import type { StudioContext } from "@/core/studio-context";
import { getSettings } from "@/settings";
import { issueAppToken, loadAppSigningKey } from "@/hosted/app-token";

export const APPS_API_PREFIX = "/api/_apps";

type AppsEnv = { Variables: { studioContext: StudioContext } };

export const createAppRoutes = () => {
  const app = new Hono<AppsEnv>();

  app.get("/jwks", async (c) => {
    const signingKey = getSettings().appTokenSigningKey;
    const keys = signingKey
      ? [(await loadAppSigningKey(signingKey)).publicJwk]
      : [];
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ keys });
  });

  app.post("/:app/token", async (c) => {
    c.header("Cache-Control", "private, no-store");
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
