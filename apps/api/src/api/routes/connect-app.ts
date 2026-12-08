/**
 * Connect-app links: Dex, in WhatsApp, sends a person a link that connects
 * one app (Webflow, Google…) of their org, with no Studio login.
 *
 * - `POST /api/:org/internal/connect-app/claims` (channels service token)
 *   opens a link for one connection of the org: single use, 15 minutes.
 * - `GET /api/_connect-app/:org/:claimId` is what the page shows: the app,
 *   the org's name and the link's state.
 * - `POST /api/_connect-app/:org/:claimId/start` begins the app's OAuth with
 *   the link as the only authorization, and answers the provider's URL.
 * - `GET /api/_connect-app/callback` (reached through `/oauth/callback`)
 *   spends the link, stores the token on that connection as the OAuth proxy
 *   does, and lands back on the page.
 * - `GET /connect-app/:org/:claimId` serves the SPA with a card that says
 *   what the link does, for WhatsApp's unfurl.
 *
 * Every step reads the claim again on the server: org slug, connection and
 * state must all be the claim's own. Nothing else in the org is reachable.
 */

import { Hono, type Context, type Next } from "hono";
import type { Kysely } from "kysely";
import { join } from "node:path";
import { z } from "zod";
import {
  ConnectAppOAuthError,
  exchangeCode,
  parseConnectAppState,
  planAuthorization,
} from "@/connect-app/oauth";
import type { StudioContext } from "@/core/studio-context";
import { getSettings } from "@/settings";
import {
  claimStatus,
  CONNECT_APP_CLAIM_TTL_SECONDS,
  ConnectAppClaimStorage,
} from "@/storage/connect-app-claims";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import type { Database } from "@/storage/types";
import { isChannelsServiceToken } from "./channel-accounts-service";
import {
  botNameOf,
  shareLocale,
  type ShareLocale,
} from "./connect-channel-pages";
import { bearerToken } from "./credential-vault";
import { rewriteHead } from "./report-pages";

type Variables = { studioContext: StudioContext };

export const CONNECT_APP_API_PREFIX = "/api/_connect-app";

const CLAIM_ID = /^cac_[\w-]{1,64}$/;
const ORG_SLUG = /^[\w-]{1,128}$/;

export const connectAppClaimBodySchema = z
  .object({
    connection_id: z.string().trim().min(1).max(200),
    // The bot's name on the page ("Conectar Webflow ao Dex").
    bot_name: z
      .string()
      .trim()
      .regex(/^[\p{L}\p{N} ._-]{1,32}$/u)
      .optional(),
    // The bot's WhatsApp number, for "Voltar ao WhatsApp" (wa.me/<digits>).
    bot_phone: z
      .string()
      .trim()
      .regex(/^\+?\d{8,15}$/)
      .transform((phone) => phone.replace(/^\+/, ""))
      .optional(),
  })
  .strict();

async function requireChannelsServiceToken(c: Context, next: Next) {
  const token = bearerToken(c.req.header("authorization"));
  if (!token || !isChannelsServiceToken(token)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return next();
}

/** Only an app reached over the network can be connected by OAuth. */
function isOAuthCandidate(connection: {
  connection_type: string;
  connection_url: string | null;
}): connection is { connection_type: string; connection_url: string } {
  return (
    (connection.connection_type === "HTTP" ||
      connection.connection_type === "SSE") &&
    !!connection.connection_url
  );
}

/** `POST /api/:org/internal/connect-app/claims`, org-scoped. */
export const createConnectAppServiceRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  app.post(
    "/internal/connect-app/claims",
    requireChannelsServiceToken,
    async (c) => {
      const ctx = c.get("studioContext");
      const org = ctx.organization;
      if (!org?.id || !org.slug) {
        return c.json({ error: "Organization context required" }, 403);
      }
      const parsed = connectAppClaimBodySchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
      const input = parsed.data;
      // Scoped to the org in the path: a connection of another org is "not found".
      const connection = await ctx.storage.connections.findById(
        input.connection_id,
        org.id,
      );
      if (!connection || connection.organization_id !== org.id) {
        return c.json({ error: "connection_not_found" }, 404);
      }
      if (!isOAuthCandidate(connection)) {
        return c.json({ error: "connection_not_oauth" }, 400);
      }
      const claim = await new ConnectAppClaimStorage(ctx.db, ctx.vault).create({
        organizationId: org.id,
        connectionId: connection.id,
        botName: input.bot_name ?? null,
        botPhone: input.bot_phone ?? null,
      });
      return c.json({
        url: `${ctx.baseUrl}/connect-app/${org.slug}/${claim.id}`,
        expires_in: CONNECT_APP_CLAIM_TTL_SECONDS,
      });
    },
  );

  return app;
};

/** The claim, its connection and its org, when the slug in the URL is the claim's org. */
async function loadClaim(ctx: StudioContext, orgSlug: string, id: string) {
  if (!CLAIM_ID.test(id) || !ORG_SLUG.test(orgSlug)) return null;
  const claims = new ConnectAppClaimStorage(ctx.db, ctx.vault);
  const claim = await claims.find(id);
  if (!claim) return null;
  const organization = await ctx.db
    .selectFrom("organization")
    .select(["id", "slug", "name"])
    .where("id", "=", claim.organizationId)
    .executeTakeFirst();
  if (!organization || organization.slug !== orgSlug) return null;
  const connection = await ctx.storage.connections.findById(
    claim.connectionId,
    claim.organizationId,
  );
  if (!connection || connection.organization_id !== claim.organizationId) {
    return null;
  }
  return { claims, claim, organization, connection };
}

function pagePath(orgSlug: string, claimId: string): string {
  return `/connect-app/${encodeURIComponent(orgSlug)}/${encodeURIComponent(claimId)}`;
}

export type ConnectAppResult = "connected" | "declined" | "failed";

/** `/api/_connect-app`: the page's reads and the OAuth leg. No session. */
export const createConnectAppPublicRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  // Before `/:org/:claimId`, so "callback" is never read as an org.
  app.get("/callback", async (c) => {
    const ctx = c.get("studioContext");
    const parsed = parseConnectAppState(c.req.query("state"));
    if (!parsed) return c.redirect("/connect-app/link/invalid", 302);
    const claims = new ConnectAppClaimStorage(ctx.db, ctx.vault);
    const claim = await claims.find(parsed.claimId);
    if (!claim) return c.redirect("/connect-app/link/invalid", 302);
    const organization = await ctx.db
      .selectFrom("organization")
      .select("slug")
      .where("id", "=", claim.organizationId)
      .executeTakeFirst();
    const back = (result: ConnectAppResult) =>
      c.redirect(
        `${pagePath(organization?.slug ?? "link", claim.id)}?result=${result}`,
        302,
      );

    const code = c.req.query("code");
    if (c.req.query("error") || !code) {
      await claims.abandon(claim.id, parsed.nonce);
      return back("declined");
    }

    const spent = await claims.spend(claim.id, parsed.nonce);
    if (!spent) {
      // Replayed, superseded by a newer attempt, or too late: change nothing.
      return c.redirect(pagePath(organization?.slug ?? "link", claim.id), 302);
    }
    try {
      const tokens = await exchangeCode(spent.attempt, code);
      // As the OAuth proxy stores a token exchanged through it: per
      // connection, refreshable server-side against the origin's endpoint.
      await new DownstreamTokenStorage(ctx.db, ctx.vault).upsert({
        connectionId: spent.claim.connectionId,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        scope: tokens.scope,
        expiresAt:
          tokens.expiresIn === null
            ? null
            : new Date(Date.now() + tokens.expiresIn * 1000),
        clientId: spent.attempt.clientId,
        clientSecret: spent.attempt.clientSecret,
        tokenEndpoint: spent.attempt.tokenEndpoint,
      });
      await claims.settle(claim.id, true);
      return back("connected");
    } catch (err) {
      console.error("[connect-app] OAuth exchange failed:", err);
      await claims.settle(claim.id, false);
      return back("failed");
    }
  });

  app.get("/:org/:claimId", async (c) => {
    const ctx = c.get("studioContext");
    const loaded = await loadClaim(
      ctx,
      c.req.param("org"),
      c.req.param("claimId"),
    );
    if (!loaded) {
      return c.json({ error: "not_found" }, 404, {
        "Cache-Control": "no-store",
      });
    }
    const { claim, organization, connection } = loaded;
    return c.json(
      {
        status: claimStatus(claim),
        app: { name: connection.title, icon: connection.icon ?? null },
        org: { name: organization.name },
        bot: {
          name: botNameOf(claim.botName ?? undefined),
          phone: claim.botPhone,
        },
        expires_at: claim.expiresAt.toISOString(),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.post("/:org/:claimId/start", async (c) => {
    const ctx = c.get("studioContext");
    const loaded = await loadClaim(
      ctx,
      c.req.param("org"),
      c.req.param("claimId"),
    );
    if (!loaded) return c.json({ error: "not_found" }, 404);
    const { claims, claim, organization, connection } = loaded;
    const status = claimStatus(claim);
    if (status !== "ready") return c.json({ error: status }, 410);
    if (!isOAuthCandidate(connection)) {
      return c.json({ error: "not_oauth" }, 422);
    }
    try {
      const plan = await planAuthorization({
        claimId: claim.id,
        connection,
        organization,
        redirectUri: `${ctx.baseUrl.replace(/\/+$/, "")}/oauth/callback`,
        clientName: botNameOf(claim.botName ?? undefined),
      });
      // Checked again as it is written: the link may have been spent meanwhile.
      if (
        !(await claims.beginAttempt(claim.id, organization.id, plan.attempt))
      ) {
        return c.json({ error: "expired" }, 410);
      }
      return c.json({ authorize_url: plan.authorizeUrl }, 200, {
        "Cache-Control": "no-store",
      });
    } catch (err) {
      if (err instanceof ConnectAppOAuthError) {
        return c.json({ error: err.code }, 422);
      }
      console.error("[connect-app] OAuth start failed:", err);
      return c.json({ error: "unavailable" }, 502);
    }
  });

  return app;
};

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function appShareCopy(locale: ShareLocale, app: string | null, bot: string) {
  switch (locale) {
    case "pt-BR":
      return {
        title: app ? `Conectar ${app} ao ${bot}` : `Conectar ao ${bot}`,
        description: "Link pessoal, vale por 15 minutos.",
      };
    case "en":
      return {
        title: app ? `Connect ${app} to ${bot}` : `Connect to ${bot}`,
        description: "Personal link, valid for 15 minutes.",
      };
    default: {
      const unknown: never = locale;
      throw new Error(`Unknown locale: ${String(unknown)}`);
    }
  }
}

/** The unfurl card: what the link does, never the org or the person. */
export function buildConnectAppHead(
  path: string,
  app: string | null,
  locale: ShareLocale,
  bot: string,
): string {
  const origin = (
    getSettings().baseUrl ?? "https://studio.decocms.com"
  ).replace(/\/+$/, "");
  const { title, description } = appShareCopy(locale, app, bot);
  const image = `${origin}/connect-channel-og.png`;
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}" />`,
    `<meta name="robots" content="noindex, nofollow" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${esc(bot)}" />`,
    `<meta property="og:locale" content="${locale === "pt-BR" ? "pt_BR" : "en_US"}" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(description)}" />`,
    `<meta property="og:url" content="${esc(`${origin}${path}`)}" />`,
    `<meta property="og:image" content="${esc(image)}" />`,
    `<meta property="og:image:width" content="512" />`,
    `<meta property="og:image:height" content="512" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${esc(title)}" />`,
    `<meta name="twitter:description" content="${esc(description)}" />`,
    `<meta name="twitter:image" content="${esc(image)}" />`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml" />`,
  ].join("\n    ");
}

/** `GET /connect-app/:org/:claimId`: the SPA shell with the link's card. */
export function createConnectAppPagesRoutes(
  clientDir: string | undefined,
  db: Kysely<Database>,
): Hono {
  const app = new Hono();

  app.get("/:org/:claimId", async (c) => {
    const indexFile = clientDir
      ? Bun.file(join(clientDir, "index.html"))
      : null;
    if (!indexFile || !(await indexFile.exists())) return c.notFound();
    const html = await indexFile.text();
    try {
      const id = c.req.param("claimId");
      const org = c.req.param("org");
      const row = CLAIM_ID.test(id)
        ? await db
            .selectFrom("connect_app_claims")
            .innerJoin(
              "connections",
              "connections.id",
              "connect_app_claims.connection_id",
            )
            .select(["connections.title", "connect_app_claims.bot_name"])
            .where("connect_app_claims.id", "=", id)
            .executeTakeFirst()
        : undefined;
      const head = buildConnectAppHead(
        pagePath(org, id),
        row?.title ?? null,
        shareLocale(c.req.header("accept-language")),
        botNameOf(row?.bot_name ?? undefined),
      );
      return c.html(rewriteHead(html, head), 200, {
        "Cache-Control": "no-store",
        Vary: "Accept-Language",
      });
    } catch {
      return c.html(html);
    }
  });

  return app;
}
