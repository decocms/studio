import { describe, expect, test } from "bun:test";
import { buildConnectAppHead, connectAppClaimBodySchema } from "./connect-app";

const attr = (head: string, re: RegExp) => head.match(re)?.[1] ?? null;

describe("what the channels service may send for an app link", () => {
  test("a connection, and optionally the bot's name and number", () => {
    expect(
      connectAppClaimBodySchema.parse({
        connection_id: "conn_abc",
        bot_name: "Dex",
        bot_phone: "+5511999990000",
      }),
    ).toEqual({
      connection_id: "conn_abc",
      bot_name: "Dex",
      bot_phone: "5511999990000",
    });
    expect(
      connectAppClaimBodySchema.parse({ connection_id: "conn_abc" }),
    ).toEqual({ connection_id: "conn_abc" });
  });

  test("nothing else, and nothing malformed", () => {
    for (const bad of [
      {},
      { connection_id: "" },
      { connection_id: "x".repeat(201) },
      { connection_id: "conn_abc", bot_phone: "wa.me/5511999990000" },
      { connection_id: "conn_abc", bot_phone: "1234" },
      { connection_id: "conn_abc", bot_name: "<script>" },
      { connection_id: "conn_abc", bot_name: "x".repeat(33) },
      // The org comes from the path, never the body.
      { connection_id: "conn_abc", organization_id: "org_other" },
    ]) {
      expect(connectAppClaimBodySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("buildConnectAppHead", () => {
  test("the card says what the link does", () => {
    const head = buildConnectAppHead(
      "/connect-app/acme/cac_x",
      "Webflow",
      "pt-BR",
      "Dex",
    );
    expect(attr(head, /property="og:title" content="([^"]*)"/)).toBe(
      "Conectar Webflow ao Dex",
    );
    expect(attr(head, /property="og:description" content="([^"]*)"/)).toContain(
      "15 minutos",
    );
    expect(head).toContain('name="robots" content="noindex, nofollow"');
    expect(head).not.toContain("Studio");
  });

  test("an app name can't break out of the tag", () => {
    const head = buildConnectAppHead(
      "/connect-app/acme/cac_x",
      'Evil"><script>',
      "en",
      "Dex",
    );
    expect(head).not.toContain("<script>");
    expect(attr(head, /<title>([^<]*)<\/title>/)).toBe(
      "Connect Evil&quot;&gt;&lt;script&gt; to Dex",
    );
  });
});
