import { describe, expect, it } from "bun:test";
import { WORDPRESS_SELFHOSTED_MCP_URL } from "../../mcp-clients/outbound/service-tokens";
import {
  authorizeUrl,
  checkCallback,
  normalizeSiteUrl,
  readIndexResponse,
  readRestIndex,
  wordpressConnectionData,
  wordpressConnectionId,
} from "./wordpress-connect";

describe("normalizeSiteUrl", () => {
  it("keeps one https form of an address", () => {
    for (const [raw, url] of [
      ["example.com", "https://example.com"],
      [" https://Example.COM/ ", "https://example.com"],
      ["https://example.com:443", "https://example.com"],
      ["https://example.com/blog/", "https://example.com/blog"],
      ["https://example.com/wp-admin/", "https://example.com"],
      ["https://example.com/wp-admin/options.php", "https://example.com"],
      ["https://example.com/blog/wp-login.php", "https://example.com/blog"],
      ["https://example.com/?p=1#top", "https://example.com"],
      ["https://bücher.example", "https://xn--bcher-kva.example"],
    ] as const) {
      expect(normalizeSiteUrl(raw)).toEqual({ url });
    }
  });

  it("refuses http as not https", () => {
    expect(normalizeSiteUrl("http://example.com")).toEqual({
      error: "not_https",
    });
  });

  it("refuses what isn't a public site address", () => {
    for (const raw of [
      "",
      "   ",
      "ftp://example.com",
      "https://user:pass@example.com",
      "https://example.com:8443",
      "https://localhost",
      "example.com:8443",
      "not a url",
      `https://example.com/${"a".repeat(600)}`,
    ]) {
      expect(normalizeSiteUrl(raw)).toEqual({ error: "invalid_url" });
    }
  });
});

describe("readRestIndex", () => {
  const fetched =
    "https://example.com/wp-json/?_fields=url,home,authentication";
  const authorization =
    "https://example.com/wp/wp-admin/authorize-application.php";
  const index = (over: object = {}) => ({
    url: "https://example.com/wp",
    home: "https://example.com",
    authentication: {
      "application-passwords": { endpoints: { authorization } },
    },
    ...over,
  });

  it("reads the WordPress address, the site address and the authorize screen", () => {
    expect(readRestIndex(index(), fetched)).toEqual({
      ok: true,
      siteUrl: "https://example.com/wp",
      homeUrl: "https://example.com",
      authorizeEndpoint: authorization,
    });
    // Older answers without `url`: WordPress lives at the site address.
    expect(readRestIndex(index({ url: undefined }), fetched)).toMatchObject({
      ok: true,
      siteUrl: "https://example.com",
    });
    // Read from www, the site says its apex (or the other way round).
    expect(
      readRestIndex(index(), "https://www.example.com/wp-json/"),
    ).toMatchObject({ ok: true, homeUrl: "https://example.com" });
  });

  it("says when application passwords aren't offered", () => {
    for (const authentication of [[], {}, undefined, { other: {} }]) {
      expect(readRestIndex(index({ authentication }), fetched)).toEqual({
        ok: false,
        error: "no_app_passwords",
      });
    }
    expect(
      readRestIndex(
        index({
          authentication: {
            "application-passwords": {
              endpoints: {
                authorization: authorization.replace("https", "http"),
              },
            },
          },
        }),
        fetched,
      ),
    ).toEqual({ ok: false, error: "no_app_passwords" });
  });

  it("says when the site's own address is http", () => {
    for (const over of [
      { home: "http://example.com" },
      { url: "http://example.com" },
    ]) {
      expect(readRestIndex(index(over), fetched)).toEqual({
        ok: false,
        error: "not_https",
      });
    }
  });

  it("refuses an index that names another host", () => {
    for (const over of [
      { home: "https://169.254.169.254" },
      { url: "https://10.0.0.5/wp" },
      { home: "https://metadata.internal.example" },
      {
        authentication: {
          "application-passwords": {
            endpoints: {
              authorization:
                "https://attacker.example/authorize-application.php",
            },
          },
        },
      },
    ]) {
      expect(readRestIndex(index(over), fetched)).toEqual({
        ok: false,
        error: "not_wordpress",
      });
    }
    expect(
      readRestIndex(index({ home: "https://localhost" }), fetched),
    ).toEqual({ ok: false, error: "not_wordpress" });
  });

  it("says when the answer isn't a WordPress index", () => {
    for (const body of [undefined, null, "<html>", {}, { home: 1 }]) {
      expect(readRestIndex(body, fetched)).toEqual({
        ok: false,
        error: "not_wordpress",
      });
    }
  });
});

describe("readIndexResponse", () => {
  const fetched = "https://example.com/wp-json/";
  const body = JSON.stringify({
    url: "https://example.com",
    home: "https://example.com",
    authentication: {
      "application-passwords": {
        endpoints: {
          authorization:
            "https://example.com/wp-admin/authorize-application.php",
        },
      },
    },
  });

  it("reads a JSON index", async () => {
    expect(
      await readIndexResponse(new Response(body, { status: 200 }), fetched),
    ).toMatchObject({ ok: true, siteUrl: "https://example.com" });
  });

  it("tells a blocked REST API from a missing or broken site", async () => {
    const cases: [number, "rest_blocked" | "not_wordpress" | "unreachable"][] =
      [
        [401, "rest_blocked"],
        [403, "rest_blocked"],
        [404, "not_wordpress"],
        [410, "not_wordpress"],
        [500, "unreachable"],
        [503, "unreachable"],
      ];
    for (const [status, error] of cases) {
      expect(
        await readIndexResponse(new Response("{}", { status }), fetched),
      ).toEqual({ ok: false, error });
    }
  });

  it("reads an HTML page (no pretty permalinks, a firewall) as no index", async () => {
    expect(
      await readIndexResponse(
        new Response("<!doctype html><title>Home</title>", { status: 200 }),
        fetched,
      ),
    ).toEqual({ ok: false, error: "not_wordpress" });
  });

  it("stops reading a body past its cap, even without a length", async () => {
    const chunk = new TextEncoder().encode(" ".repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    expect(
      await readIndexResponse(new Response(stream, { status: 200 }), fetched),
    ).toEqual({ ok: false, error: "not_wordpress" });
    expect(sent).toBeLessThan(2_000_000);
  });
});

describe("authorizeUrl", () => {
  it("names Dex and comes back to the org's callback with the state", () => {
    const url = new URL(
      authorizeUrl(
        "https://example.com/wp-admin/authorize-application.php?lang=pt",
        "acme",
        "state-1",
      ),
    );
    expect(url.origin + url.pathname).toBe(
      "https://example.com/wp-admin/authorize-application.php",
    );
    expect(url.searchParams.get("lang")).toBe("pt");
    expect(url.searchParams.get("app_name")).toBe("Dex");
    expect(url.searchParams.get("app_id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const success = new URL(url.searchParams.get("success_url") ?? "");
    expect(success.pathname).toBe("/api/acme/wordpress/callback");
    expect(success.searchParams.get("state")).toBe("state-1");
    expect(success.searchParams.has("rejected")).toBe(false);
    const reject = new URL(url.searchParams.get("reject_url") ?? "");
    expect(reject.pathname).toBe("/api/acme/wordpress/callback");
    expect(reject.searchParams.get("state")).toBe("state-1");
    expect(reject.searchParams.get("rejected")).toBe("1");
  });
});

describe("checkCallback", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const who = { organizationId: "org_1", userId: "user_1" };
  const state = {
    ...who,
    siteUrl: "https://example.com",
    homeUrl: "https://example.com",
    expiresAt: new Date(now.getTime() + 60_000),
  };
  const approved = {
    state: "s",
    site_url: "https://example.com/",
    user_login: "editor",
    password: "abcd efgh ijkl mnop qrst uvwx",
  };

  it("lets an approval for the site it started connect", () => {
    expect(checkCallback(state, who, approved, now)).toEqual({
      ok: true,
      siteUrl: "https://example.com",
      username: "editor",
      password: "abcd efgh ijkl mnop qrst uvwx",
    });
  });

  it("refuses a state that is gone, expired, or someone else's", () => {
    for (const [s, w] of [
      [null, who],
      [{ ...state, expiresAt: now }, who],
      [{ ...state, expiresAt: new Date(now.getTime() - 1) }, who],
      [state, { ...who, userId: "user_2" }],
      [state, { ...who, organizationId: "org_2" }],
    ] as const) {
      expect(checkCallback(s, w, approved, now)).toEqual({
        ok: false,
        result: "expired",
      });
    }
  });

  it("checks the state before reading a rejection", () => {
    expect(
      checkCallback(null, who, { state: "s", rejected: "1" }, now),
    ).toEqual({ ok: false, result: "expired" });
  });

  it("reads WordPress's reject URL and its success=false", () => {
    const queries: Record<string, string>[] = [
      { state: "s", rejected: "1" },
      { state: "s", rejected: "1", success: "false" },
      { state: "s", success: "false" },
    ];
    for (const query of queries) {
      expect(checkCallback(state, who, query, now)).toEqual({
        ok: false,
        result: "rejected",
      });
    }
  });

  it("connects WordPress installed in its own directory to the site address", () => {
    const own = { ...state, siteUrl: "https://example.com/wp" };
    expect(
      checkCallback(
        own,
        who,
        { ...approved, site_url: "https://example.com/wp" },
        now,
      ),
    ).toMatchObject({ ok: true, siteUrl: "https://example.com" });
    // Without the index, a path under the typed address is the same install.
    expect(
      checkCallback(
        state,
        who,
        { ...approved, site_url: "https://example.com/wp" },
        now,
      ),
    ).toMatchObject({ ok: true, siteUrl: "https://example.com" });
  });

  it("refuses credentials for another site", () => {
    for (const site_url of [
      "https://other.example",
      "https://www.example.com",
      "https://example.com.evil.example",
      "https://example.comx/wp",
      "http://example.com",
      "",
    ]) {
      expect(checkCallback(state, who, { ...approved, site_url }, now)).toEqual(
        { ok: false, result: "site_mismatch" },
      );
    }
    const { site_url: _, ...noSite } = approved;
    expect(checkCallback(state, who, noSite, now)).toEqual({
      ok: false,
      result: "site_mismatch",
    });
  });

  it("refuses a missing, empty or oversized login or password", () => {
    for (const query of [
      { ...approved, user_login: "" },
      { ...approved, password: "  " },
      { ...approved, password: "x".repeat(201) },
      { ...approved, user_login: "x".repeat(201) },
      { state: "s", site_url: approved.site_url },
    ]) {
      expect(checkCallback(state, who, query, now)).toEqual({
        ok: false,
        result: "failed",
      });
    }
  });
});

describe("wordpressConnectionData", () => {
  const input = {
    organizationId: "org_1",
    userId: "user_1",
    siteUrl: "https://example.com/blog",
    username: "editor",
    password: "app-password",
  };

  it("stores the site's credentials in the state and no token", () => {
    const data = wordpressConnectionData(input);
    expect(data).toMatchObject({
      id: wordpressConnectionId("org_1", "https://example.com/blog"),
      organization_id: "org_1",
      created_by: "user_1",
      title: "WordPress",
      description: "example.com/blog",
      app_id: "deco/wordpress-selfhosted",
      app_name: "wordpress-selfhosted",
      connection_type: "HTTP",
      connection_url: WORDPRESS_SELFHOSTED_MCP_URL,
      connection_token: null,
      configuration_state: {
        siteUrl: "https://example.com/blog",
        username: "editor",
        applicationPassword: "app-password",
      },
      configuration_secret_fields: ["applicationPassword"],
      metadata: { siteUrl: "https://example.com/blog" },
      status: "active",
    });
    expect(JSON.stringify(data.metadata)).not.toContain("app-password");
  });

  it("is one connection per org and site", () => {
    const id = wordpressConnectionId("org_1", "https://example.com");
    expect(id).toMatch(/^conn_wp_[0-9a-f]{24}$/);
    expect(wordpressConnectionId("org_1", "https://example.com")).toBe(id);
    expect(wordpressConnectionId("org_2", "https://example.com")).not.toBe(id);
    expect(wordpressConnectionId("org_1", "https://example.org")).not.toBe(id);
  });
});
