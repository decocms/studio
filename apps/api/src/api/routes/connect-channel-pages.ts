/**
 * The public side of a channel connect link (`/connect-channel/:org/:claimId`,
 * sent by a bot in WhatsApp, Slack…).
 *
 * Link unfurlers don't run the SPA, so production serves the built index.html
 * with metadata that says what the link does ("Conectar WhatsApp ao Dex", the
 * channel's logo)
 * instead of Studio's generic home card. And the page shows, before sign-in,
 * which channel and which account the link is for, from
 * `GET /api/_channel-claims/:claimId`.
 *
 * Anyone holding the link sees only the channel and a masked account (the
 * last digits of a phone number). The name, the email, the org and the return
 * URL stay behind sign-in (CHANNEL_ACCOUNT_CLAIM_GET).
 */

import { Hono } from "hono";
import type { Kysely } from "kysely";
import { join } from "node:path";
import { getSettings } from "@/settings";
import { ChannelAccountStorage } from "@/storage/channel-accounts";
import type { Database } from "@/storage/types";
import { rewriteHead } from "./report-pages";

const CLAIM_ID = /^chc_[\w-]{1,96}$/;

/** How a channel is named in the card. Product names stay as they are. */
const CHANNEL_NAMES: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
  gchat: "Google Chat",
  whatsapp: "WhatsApp",
};

/** Channels with their own logo tile and card image (apps/web/public/channels). */
const CHANNEL_LOGOS = new Set([
  "whatsapp",
  "slack",
  "discord",
  "gchat",
  "teams",
]);

/** Who the link connects to when the bot didn't say (`?bot=`). */
const DEFAULT_BOT_NAME = "Dex";

/** The bot's name from the link, or the default: letters, digits and spaces only. */
export function botNameOf(raw: string | undefined): string {
  const name = raw?.trim();
  return name && /^[\p{L}\p{N} ._-]{1,32}$/u.test(name)
    ? name
    : DEFAULT_BOT_NAME;
}

function channelLabel(channel: string): string {
  return (
    CHANNEL_NAMES[channel] ?? channel.charAt(0).toUpperCase() + channel.slice(1)
  );
}

/**
 * The last four digits of a phone-number account (`5511999991234` →
 * `•••• 1234`). Other ids (Slack's `T…:U…`, WhatsApp's `lid:…`) say nothing
 * to a person, so they stay hidden.
 */
export function maskedAccount(accountId: string): string | null {
  const digits = /^\+?(\d{8,15})$/.exec(accountId)?.[1];
  return digits ? `•••• ${digits.slice(-4)}` : null;
}

export type ShareLocale = "pt-BR" | "en";

/** Brazilian Portuguese unless the unfurler asks for something else. */
export function shareLocale(acceptLanguage: string | undefined): ShareLocale {
  const first = acceptLanguage?.split(",")[0]?.trim().toLowerCase();
  if (!first || first === "*" || first.startsWith("pt")) return "pt-BR";
  return "en";
}

function shareCopy(locale: ShareLocale, channel: string | null, bot: string) {
  const name = channel ? channelLabel(channel) : null;
  switch (locale) {
    case "pt-BR":
      return {
        title: name ? `Conectar ${name} ao ${bot}` : `Conectar ao ${bot}`,
        description: "Link pessoal, vale por 15 minutos.",
      };
    case "en":
      return {
        title: name ? `Connect ${name} to ${bot}` : `Connect to ${bot}`,
        description: "Personal link, valid for 15 minutes.",
      };
    default: {
      const unknown: never = locale;
      throw new Error(`Unknown locale: ${String(unknown)}`);
    }
  }
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function buildConnectChannelHead(
  path: string,
  channel: string | null,
  locale: ShareLocale,
  bot: string,
): string {
  const origin = (
    getSettings().baseUrl ?? "https://studio.decocms.com"
  ).replace(/\/+$/, "");
  const { title, description } = shareCopy(locale, channel, bot);
  // The channel's logo, square, so WhatsApp and iMessage show it beside the
  // text. Absolute: no unfurler resolves a relative og:image.
  const image =
    channel && CHANNEL_LOGOS.has(channel)
      ? `${origin}/channels/og/${channel}.png`
      : `${origin}/connect-channel-og.png`;
  const imageAlt = channel ? channelLabel(channel) : bot;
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
    `<meta property="og:image:alt" content="${esc(imageAlt)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${esc(title)}" />`,
    `<meta name="twitter:description" content="${esc(description)}" />`,
    `<meta name="twitter:image" content="${esc(image)}" />`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml" />`,
  ].join("\n    ");
}

/** `GET /api/_channel-claims/:claimId`: what the page shows before sign-in. */
export function createChannelClaimPreviewRoutes(db: Kysely<Database>): Hono {
  const app = new Hono();
  const claims = new ChannelAccountStorage(db);

  app.get("/:claimId", async (c) => {
    const id = c.req.param("claimId");
    const claim = CLAIM_ID.test(id) ? await claims.previewClaim(id) : null;
    if (!claim) return c.json({ error: "not_found" }, 404);
    return c.json(
      { channel: claim.channel, account: maskedAccount(claim.accountId) },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  return app;
}

/** `GET /connect-channel/:org/:claimId`: the SPA shell with a card that says what the link does. */
export function createConnectChannelPagesRoutes(
  clientDir: string | undefined,
  db: Kysely<Database>,
): Hono {
  const app = new Hono();
  const claims = new ChannelAccountStorage(db);

  app.get("/:org/:claimId", async (c) => {
    const indexFile = clientDir
      ? Bun.file(join(clientDir, "index.html"))
      : null;
    if (!indexFile || !(await indexFile.exists())) {
      // Dev (Vite fronts the SPA) or no client build: nothing to rewrite.
      return c.notFound();
    }
    const html = await indexFile.text();
    try {
      const id = c.req.param("claimId");
      const claim = CLAIM_ID.test(id) ? await claims.previewClaim(id) : null;
      const head = buildConnectChannelHead(
        `/connect-channel/${encodeURIComponent(c.req.param("org"))}/${encodeURIComponent(id)}`,
        claim?.channel ?? null,
        shareLocale(c.req.header("accept-language")),
        botNameOf(c.req.query("bot")),
      );
      return c.html(rewriteHead(html, head), 200, {
        "Cache-Control": "no-store",
        Vary: "Accept-Language",
      });
    } catch {
      // Never fail the page: the plain shell still boots.
      return c.html(html);
    }
  });

  return app;
}
