/**
 * Connects a self-hosted WordPress site to an org through WordPress's own
 * authorize-application screen (application passwords), for the connect-wp
 * link a channel bot sends (`/connect-wp/<org>`).
 *
 * - `POST /api/:org/wordpress/connect` `{ siteUrl }` checks the site from its
 *   REST index (HTTPS, application passwords offered, REST reachable), mints
 *   a single-use state bound to the org, the user and the site, and answers
 *   the authorize URL the page sends the browser to.
 * - `GET /api/:org/wordpress/callback?state=` is where WordPress sends the
 *   browser back, with `site_url`, `user_login` and `password` appended, or
 *   `success=false` on the reject URL. The state is spent first; then the
 *   org's connection for that site is created or updated, Dex gets it, and
 *   the WhatsApp worker hears it was connected.
 *
 * WordPress refuses an http success URL outside a local environment, so the
 * callback only works where Studio's public URL is https.
 */

import { createHash } from "node:crypto";
import type { ConnectionEntity } from "@decocms/shared/sdk";
import {
  BOT_EXTRAS_ROLE,
  hasAdminRole,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { dexUserId, ensureBotExtrasRole } from "@/auth/bot-role";
import { ForbiddenError } from "@/core/access-control";
import { getPublicUrl } from "@/core/server-constants";
import type { StudioContext } from "@/core/studio-context";
import { invalidateConnectionCaches } from "@/mcp-clients/mcp-cache-invalidation";
import {
  createGuardedRedirectFetch,
  guardAgainstPrivateUrl,
} from "@/mcp-clients/url-security";
import { getSettings } from "@/settings";
import {
  type WordpressConnectState,
  WordpressConnectStateStorage,
} from "@/storage/wordpress-connect-states";
import { notifyConnected } from "@/tools/channels/worker";
import { connectionSecretFields } from "@/tools/connection/secret-fields";
import type { Env } from "../hono-env";

export const WORDPRESS_SELFHOSTED_MCP_URL =
  "https://sites-wordpress-selfhosted.deco.site/mcp";
const APP_ID = "deco/wordpress-selfhosted";
const APP_NAME = "wordpress-selfhosted";
const ICON = "https://s.w.org/style/images/about/WordPress-logotype-wmark.png";
/** WordPress lists approved apps by this id; fixed so they group together. */
const WORDPRESS_APP_UUID = "1389629f-a673-4db5-946d-ec939bf28065";
const WORDPRESS_APP_NAME = "Dex";
const DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_INDEX_BYTES = 1_000_000;

export type SiteProblem =
  | "invalid_url"
  | "not_https"
  | "unreachable"
  | "not_wordpress"
  | "rest_blocked"
  | "no_app_passwords";

/** What the link's page shows after the callback (`?wp=`). */
export type ConnectResult =
  | "connected"
  | "rejected"
  | "expired"
  | "site_mismatch"
  | "forbidden"
  | "unavailable"
  | "failed";

/**
 * A site address as the flow keeps and compares it: https, no credentials,
 * port, query or trailing slash, and without a pasted `/wp-admin` or
 * `/wp-login.php`. A bare host gets https.
 */
export function normalizeSiteUrl(
  raw: string,
): { url: string } | { error: "invalid_url" | "not_https" } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return { error: "invalid_url" };
  let url: URL;
  try {
    url = new URL(
      /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
    );
  } catch {
    return { error: "invalid_url" };
  }
  if (url.protocol === "http:") return { error: "not_https" };
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes(".")
  ) {
    return { error: "invalid_url" };
  }
  const path = url.pathname
    .replace(/\/(wp-admin(\/.*)?|wp-login\.php)$/, "")
    .replace(/\/+$/, "");
  return { url: `${url.origin}${path}` };
}

const RestIndexSchema = z.object({
  home: z.string(),
  // WordPress sends `[]` when no authentication scheme is offered.
  authentication: z
    .object({
      "application-passwords": z
        .object({ endpoints: z.object({ authorization: z.string() }) })
        .optional(),
    })
    .optional()
    .catch(undefined),
});

export type SiteDiscovery =
  | { ok: true; siteUrl: string; authorizeEndpoint: string }
  | { ok: false; error: SiteProblem };

/** The site's address and authorize screen, from its REST index. */
export function readRestIndex(body: unknown): SiteDiscovery {
  const index = RestIndexSchema.safeParse(body);
  if (!index.success) return { ok: false, error: "not_wordpress" };
  const home = normalizeSiteUrl(index.data.home);
  if ("error" in home) return { ok: false, error: "not_https" };
  const endpoint =
    index.data.authentication?.["application-passwords"]?.endpoints
      .authorization;
  if (!endpoint?.startsWith("https://")) {
    return { ok: false, error: "no_app_passwords" };
  }
  return { ok: true, siteUrl: home.url, authorizeEndpoint: endpoint };
}

/**
 * Reads the site's REST index (`/wp-json/`, or `?rest_route=/` without
 * pretty permalinks). Every hop must be a public address.
 */
async function discoverSite(siteUrl: string): Promise<SiteDiscovery> {
  const guardedFetch = createGuardedRedirectFetch(guardAgainstPrivateUrl);
  const fields = "_fields=home,authentication";
  for (const url of [
    `${siteUrl}/wp-json/?${fields}`,
    `${siteUrl}/?rest_route=/&${fields}`,
  ]) {
    let res: Response;
    try {
      res = await guardedFetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "unreachable" };
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      continue;
    }
    if (
      !res.ok ||
      Number(res.headers.get("content-length")) > MAX_INDEX_BYTES
    ) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: "rest_blocked" };
      }
      return {
        ok: false,
        error: res.status >= 500 ? "unreachable" : "not_wordpress",
      };
    }
    const body = await res.json().catch(() => undefined);
    return readRestIndex(body);
  }
  return { ok: false, error: "not_wordpress" };
}

function callbackUrl(orgSlug: string, state: string, rejected: boolean) {
  const url = new URL(
    `/api/${encodeURIComponent(orgSlug)}/wordpress/callback`,
    getPublicUrl(),
  );
  url.searchParams.set("state", state);
  if (rejected) url.searchParams.set("rejected", "1");
  return url.toString();
}

/** WordPress's authorize screen for Dex, coming back with `state`. */
export function authorizeUrl(
  endpoint: string,
  orgSlug: string,
  state: string,
): string {
  const url = new URL(endpoint);
  url.searchParams.set("app_name", WORDPRESS_APP_NAME);
  url.searchParams.set("app_id", WORDPRESS_APP_UUID);
  url.searchParams.set("success_url", callbackUrl(orgSlug, state, false));
  url.searchParams.set("reject_url", callbackUrl(orgSlug, state, true));
  return url.toString();
}

const CallbackQuerySchema = z.object({
  rejected: z.string().optional(),
  success: z.string().optional(),
  site_url: z.string().max(500).optional(),
  user_login: z.string().trim().min(1).max(200).optional(),
  password: z.string().trim().min(1).max(200).optional(),
});

export type CallbackCheck =
  | { ok: true; siteUrl: string; username: string; password: string }
  | { ok: false; result: ConnectResult };

/**
 * Whether a spent state lets this callback connect: unexpired, started by
 * the same user in the same org, approved, for the site it started with.
 */
export function checkCallback(
  state: WordpressConnectState | null,
  who: { organizationId: string; userId: string },
  query: Record<string, string>,
  now = new Date(),
): CallbackCheck {
  if (
    !state ||
    state.expiresAt <= now ||
    state.organizationId !== who.organizationId ||
    state.userId !== who.userId
  ) {
    return { ok: false, result: "expired" };
  }
  const parsed = CallbackQuerySchema.safeParse(query);
  if (!parsed.success) return { ok: false, result: "failed" };
  const { rejected, success, site_url, user_login, password } = parsed.data;
  if (rejected === "1" || success === "false") {
    return { ok: false, result: "rejected" };
  }
  const site = normalizeSiteUrl(site_url ?? "");
  if ("error" in site || site.url !== state.siteUrl) {
    return { ok: false, result: "site_mismatch" };
  }
  if (!user_login || !password) return { ok: false, result: "failed" };
  return { ok: true, siteUrl: state.siteUrl, username: user_login, password };
}

/** One connection per org and site, so approving again updates it. */
export function wordpressConnectionId(
  organizationId: string,
  siteUrl: string,
): string {
  const hash = createHash("sha256")
    .update(`${organizationId}\n${siteUrl}`)
    .digest("hex");
  return `conn_wp_${hash.slice(0, 24)}`;
}

/** The connection as stored: same shape as vtex/shopify/wake's. */
export function wordpressConnectionData(input: {
  organizationId: string;
  userId: string;
  siteUrl: string;
  username: string;
  password: string;
  token: string;
}): Partial<ConnectionEntity> & { id: string } {
  const app = { app_id: APP_ID, app_name: APP_NAME };
  return {
    id: wordpressConnectionId(input.organizationId, input.siteUrl),
    organization_id: input.organizationId,
    created_by: input.userId,
    updated_by: input.userId,
    title: "WordPress",
    description: input.siteUrl.replace(/^https:\/\//, ""),
    icon: ICON,
    ...app,
    connection_type: "HTTP",
    connection_url: WORDPRESS_SELFHOSTED_MCP_URL,
    connection_token: input.token,
    configuration_state: {
      siteUrl: input.siteUrl,
      username: input.username,
      applicationPassword: input.password,
    },
    configuration_secret_fields: connectionSecretFields(app, null),
    metadata: { siteUrl: input.siteUrl },
    status: "active",
  };
}

async function saveConnection(
  ctx: StudioContext,
  data: Partial<ConnectionEntity> & { id: string },
): Promise<ConnectionEntity> {
  try {
    return await ctx.storage.connections.create(data);
  } catch (error) {
    // Another callback for the same site inserted it first.
    if (
      error instanceof Error &&
      error.message === "Connection ID already exists"
    ) {
      return ctx.storage.connections.update(data.id, data);
    }
    throw error;
  }
}

/**
 * Lets Dex use the connection now, as an approved permission request would:
 * the whole connection, added to the org's `bot-extras` role. Only when the
 * person connecting may edit roles (owner or admin) and Dex is a member with
 * that role; otherwise Dex asks for it with a permission request.
 */
async function grantToDex(
  ctx: StudioContext,
  organizationId: string,
  connectionId: string,
): Promise<void> {
  if (!hasAdminRole(ctx.organization?.role)) return;
  const dexId = await dexUserId(ctx.db);
  if (!dexId) return;
  const member = await ctx.db
    .selectFrom("member")
    .select("role")
    .where("organizationId", "=", organizationId)
    .where("userId", "=", dexId)
    .executeTakeFirst();
  if (!rolesOf(member?.role).includes(BOT_EXTRAS_ROLE)) return;
  await ensureBotExtrasRole(ctx.db, organizationId);
  await ctx.storage.permissionRequests.addToRole(
    organizationId,
    BOT_EXTRAS_ROLE,
    { [connectionId]: ["*"] },
  );
}

/** A browser session of a member who may create connections, or why not. */
async function refusal(
  c: Context<Env>,
): Promise<{ error: string; status: 401 | 403 } | null> {
  const ctx = c.get("studioContext");
  if (!ctx.auth.user?.id || !ctx.organization) {
    return { error: "Unauthorized", status: 401 };
  }
  if (ctx.auth.method !== "session") {
    return { error: "Open the link signed in to Studio.", status: 403 };
  }
  try {
    await ctx.access.check("COLLECTION_CONNECTIONS_CREATE");
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return { error: "forbidden", status: 403 };
    }
    throw error;
  }
  return null;
}

const StartBodySchema = z.object({
  siteUrl: z.string().max(500),
  /** Skip the REST check: some sites block it only for visitors. */
  force: z.boolean().optional(),
});

export const createWordpressConnectRoutes = () => {
  const app = new Hono<Env>();

  app.use("/wordpress/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.get("/wordpress/connect", async (c) => {
    if (!c.get("studioContext").auth.user?.id) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return c.json({
      available: !!getSettings().wordpressSelfhostedMcpToken,
    });
  });

  app.post("/wordpress/connect", async (c) => {
    const refused = await refusal(c);
    if (refused) return c.json({ error: refused.error }, refused.status);
    const site = c.req.header("sec-fetch-site");
    if (
      c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/json" ||
      (site && site !== "same-origin")
    ) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    const userId = ctx.auth.user?.id;
    if (!org || !userId) return c.json({ error: "Unauthorized" }, 401);
    if (!getSettings().wordpressSelfhostedMcpToken) {
      return c.json({ error: "unavailable" }, 503);
    }
    const body = StartBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return c.json({ error: "invalid_url" }, 400);
    const typed = normalizeSiteUrl(body.data.siteUrl);
    if ("error" in typed) return c.json({ error: typed.error }, 400);
    if (await guardAgainstPrivateUrl(typed.url)) {
      return c.json({ error: "invalid_url" }, 400);
    }
    const found: SiteDiscovery = body.data.force
      ? {
          ok: true,
          siteUrl: typed.url,
          authorizeEndpoint: `${typed.url}/wp-admin/authorize-application.php`,
        }
      : await discoverSite(typed.url);
    if (!found.ok) return c.json({ error: found.error }, 422);
    const state = await new WordpressConnectStateStorage(ctx.db).create({
      organizationId: org.id,
      userId,
      siteUrl: found.siteUrl,
    });
    return c.json({
      authorizeUrl: authorizeUrl(
        found.authorizeEndpoint,
        org.slug ?? org.id,
        state,
      ),
    });
  });

  app.get("/wordpress/callback", async (c) => {
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    if (!org) return c.json({ error: "Unauthorized" }, 401);
    const back = (result: ConnectResult) =>
      c.redirect(
        new URL(
          `/connect-wp/${encodeURIComponent(org.slug ?? org.id)}?wp=${result}`,
          getPublicUrl(),
        ).toString(),
      );

    const stateId = c.req.query("state");
    const state =
      stateId && stateId.length <= 100
        ? await new WordpressConnectStateStorage(ctx.db).consume(stateId)
        : null;
    const refused = await refusal(c);
    if (refused)
      return back(refused.error === "forbidden" ? "forbidden" : "expired");
    const userId = ctx.auth.user?.id ?? "";
    const checked = checkCallback(
      state,
      { organizationId: org.id, userId },
      c.req.query(),
    );
    if (!checked.ok) return back(checked.result);
    const token = getSettings().wordpressSelfhostedMcpToken;
    if (!token) return back("unavailable");

    let connection: ConnectionEntity;
    try {
      connection = await saveConnection(
        ctx,
        wordpressConnectionData({
          organizationId: org.id,
          userId,
          siteUrl: checked.siteUrl,
          username: checked.username,
          password: checked.password,
          token,
        }),
      );
    } catch (error) {
      console.error("[wordpress-connect] saving the connection failed", {
        organizationId: org.id,
        message: error instanceof Error ? error.message : String(error),
      });
      return back("failed");
    }
    invalidateConnectionCaches(connection.id);
    try {
      await grantToDex(ctx, org.id, connection.id);
    } catch (error) {
      console.error(
        "[wordpress-connect] granting the connection to Dex failed",
        {
          organizationId: org.id,
          message: error instanceof Error ? error.message : String(error),
        },
      );
    }
    // A channel bot that sent the link goes on without waiting.
    void notifyConnected(org.id, connection.id);
    return back("connected");
  });

  return app;
};
