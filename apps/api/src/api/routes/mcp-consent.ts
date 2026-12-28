/**
 * Backing endpoint for the MCP OAuth consent page (`/oauth/consent`).
 *
 *   GET /api/auth/custom/mcp-consent   describe the client asking for access
 *
 * The OAuth provider sends the browser to the page with a signed copy of the
 * authorization request. The page shows what this returns, then posts the
 * user's answer and that signed query to `/api/auth/oauth2/consent`, which
 * records the consent and redirects back to the client.
 */

import { Hono } from "hono";
import { z } from "zod";
import { auth } from "../../auth";
import {
  isAllowedMcpRedirectUri,
  parseScopes,
  studioHostsOf,
} from "../../auth/mcp-consent";

interface ClientRow {
  clientId: string;
  name: string | null;
  redirectUris: string[] | string | null;
  disabled: boolean | null;
}

const describeQuery = z.object({
  client_id: z.string().min(1).max(256),
  redirect_uri: z.string().min(1).max(2048),
  scope: z.string().max(1024).optional(),
});

async function findClient(clientId: string): Promise<ClientRow | null> {
  const ctx = await auth.$context;
  const client = await ctx.adapter.findOne<ClientRow>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  return client && !client.disabled ? client : null;
}

function redirectUrisOf(client: ClientRow): string[] {
  const uris = client.redirectUris;
  if (Array.isArray(uris)) return uris;
  if (typeof uris !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(uris);
    return Array.isArray(parsed)
      ? parsed.filter((uri): uri is string => typeof uri === "string")
      : [];
  } catch {
    return [];
  }
}

/** `scheme://host` for display; a native app scheme has no web origin. */
function redirectTarget(raw: string): string {
  const url = new URL(raw);
  return url.host ? `${url.protocol}//${url.host}` : url.protocol;
}

const app = new Hono();

app.get("/", async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const parsed = describeQuery.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
  const { client_id, redirect_uri, scope } = parsed.data;

  const client = await findClient(client_id);
  if (!client) return c.json({ error: "Unknown client" }, 404);
  if (!redirectUrisOf(client).includes(redirect_uri)) {
    return c.json({ error: "redirect_uri is not registered" }, 400);
  }
  // A script URI registered before the registration rule existed must not
  // reach the page.
  const { baseURL } = await auth.$context;
  if (
    !isAllowedMcpRedirectUri(redirect_uri, studioHostsOf(baseURL, c.req.raw))
  ) {
    return c.json({ error: "redirect_uri is not allowed" }, 400);
  }

  return c.json({
    clientName: client.name,
    redirectTarget: redirectTarget(redirect_uri),
    scopes: parseScopes(scope),
  });
});

export default app;
