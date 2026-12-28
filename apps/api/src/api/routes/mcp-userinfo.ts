/**
 * UserInfo endpoint of the MCP OAuth server (OIDC Core 5.3), at the path the
 * removed mcp() plugin advertised.
 *
 *   GET|POST /api/auth/mcp/userinfo   Authorization: Bearer <access token>
 *
 * Mounted ahead of the Better Auth catch-all. Clients that discovered the
 * server before the move to `/api/auth/oauth2/*` still call it; the provider's
 * own `/api/auth/oauth2/userinfo` serves new ones. Unlike the provider's, it
 * answers any live token with at least `sub`, as it always has.
 */

import { Hono, type Context } from "hono";
import { auth } from "../../auth";
import type { McpSession } from "../../auth/mcp-session";
import {
  bearerToken,
  grantedScopes,
  isTokenUsable,
  userinfoClaims,
  type UserinfoUser,
} from "../../auth/mcp-userinfo";

function invalidToken(c: Context) {
  c.header("WWW-Authenticate", 'Bearer error="invalid_token"');
  c.header("Cache-Control", "no-store");
  return c.json({ error: "invalid_token" }, 401);
}

async function userinfo(c: Context) {
  const token = bearerToken(c.req.header("Authorization"));
  if (!token) {
    c.header("WWW-Authenticate", "Bearer");
    return c.json({ error: "invalid_request" }, 401);
  }
  const session = (await auth.api.getMcpSession({
    headers: new Headers({ Authorization: `Bearer ${token}` }),
  })) as McpSession | null;
  if (!session || !isTokenUsable(session, new Date())) return invalidToken(c);
  const ctx = await auth.$context;
  const user = (await ctx.internalAdapter.findUserById(
    session.userId,
  )) as UserinfoUser | null;
  if (!user) return invalidToken(c);
  c.header("Cache-Control", "no-store");
  return c.json(userinfoClaims(user, grantedScopes(session.scopes)));
}

const app = new Hono();
app.get("/", userinfo);
app.post("/", userinfo);

export default app;
