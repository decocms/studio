import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import type { Database } from "@/storage/types";
import {
  botNameOf,
  buildConnectChannelHead,
  createChannelClaimPreviewRoutes,
  createConnectChannelPagesRoutes,
  maskedAccount,
  shareLocale,
} from "./connect-channel-pages";

const attr = (head: string, re: RegExp) => head.match(re)?.[1] ?? null;

describe("maskedAccount", () => {
  test("a phone number shows only its last four digits", () => {
    expect(maskedAccount("5511999991234")).toBe("•••• 1234");
    expect(maskedAccount("+5511999991234")).toBe("•••• 1234");
  });

  test("ids that aren't phone numbers stay hidden", () => {
    expect(maskedAccount("lid:123456789012345")).toBeNull();
    expect(maskedAccount("T0123:U0456")).toBeNull();
    expect(maskedAccount("1234")).toBeNull();
    expect(maskedAccount("")).toBeNull();
  });
});

describe("shareLocale", () => {
  test("Portuguese, or no preference, unfurls in pt-BR", () => {
    expect(shareLocale(undefined)).toBe("pt-BR");
    expect(shareLocale("*")).toBe("pt-BR");
    expect(shareLocale("pt-BR,pt;q=0.9")).toBe("pt-BR");
  });

  test("another first language unfurls in English", () => {
    expect(shareLocale("en-US,en;q=0.9")).toBe("en");
  });
});

describe("botNameOf", () => {
  test("the link names the bot, or it is Dex", () => {
    expect(botNameOf("Ana Bot")).toBe("Ana Bot");
    expect(botNameOf(undefined)).toBe("Dex");
    expect(botNameOf("<script>")).toBe("Dex");
    expect(botNameOf("x".repeat(40))).toBe("Dex");
  });
});

describe("buildConnectChannelHead", () => {
  test("the card says what the link does, with an absolute square image", () => {
    const head = buildConnectChannelHead(
      "/connect-channel/acme/chc_x",
      "whatsapp",
      "pt-BR",
      "Dex",
    );
    expect(attr(head, /property="og:title" content="([^"]*)"/)).toBe(
      "Conectar WhatsApp ao Dex",
    );
    expect(attr(head, /property="og:description" content="([^"]*)"/)).toContain(
      "15 minutos",
    );
    expect(attr(head, /property="og:image" content="([^"]*)"/)).toMatch(
      /^https?:\/\/.+\/channels\/og\/whatsapp\.png$/,
    );
    expect(head).toContain('name="robots" content="noindex, nofollow"');
  });

  test("a used or expired link still gets a card, without the channel", () => {
    const head = buildConnectChannelHead(
      "/connect-channel/acme/chc_x",
      null,
      "en",
      "Dex",
    );
    expect(attr(head, /<title>([^<]*)<\/title>/)).toBe("Connect to Dex");
  });
});

/** A database holding one live claim: just enough of Kysely's chain. */
function dbWith(row: { channel: string; account_id: string } | null) {
  const query = {
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => row ?? undefined,
  };
  return { selectFrom: () => query } as unknown as Kysely<Database>;
}

describe("the connect link's public routes", () => {
  const whatsapp = { channel: "whatsapp", account_id: "5511999991234" };

  test("the preview is the channel and the masked number, nothing else", async () => {
    const app = createChannelClaimPreviewRoutes(dbWith(whatsapp));
    const res = await app.request("/chc_abc");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      channel: "whatsapp",
      account: "•••• 1234",
    });
  });

  test("a used, expired or malformed claim has no preview", async () => {
    expect(
      (await createChannelClaimPreviewRoutes(dbWith(null)).request("/chc_abc"))
        .status,
    ).toBe(404);
    expect(
      (
        await createChannelClaimPreviewRoutes(dbWith(whatsapp)).request(
          "/not-a-claim",
        )
      ).status,
    ).toBe(404);
  });

  test("the page shell carries the link's card instead of Studio's home card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connect-channel-"));
    writeFileSync(
      join(dir, "index.html"),
      '<html><head><title>deco Studio</title><meta property="og:title" content="deco Studio" /><script src="/app.js"></script></head><body></body></html>',
    );
    const app = createConnectChannelPagesRoutes(dir, dbWith(whatsapp));
    const html = await (await app.request("/acme/chc_abc?bot=Dex")).text();
    expect(html).toContain(
      'property="og:title" content="Conectar WhatsApp ao Dex"',
    );
    expect(html).not.toContain('property="og:title" content="deco Studio"');
    expect(html).toMatch(
      /property="og:url" content="https?:\/\/[^"]+\/connect-channel\/acme\/chc_abc"/,
    );
    expect(html).toContain('<script src="/app.js"></script>');
    expect(html).not.toContain("1234");
  });
});
