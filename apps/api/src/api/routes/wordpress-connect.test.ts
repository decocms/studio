import { describe, expect, it } from "bun:test";
import {
  authorizeUrl,
  checkCallback,
  normalizeSiteUrl,
  readRestIndex,
  WORDPRESS_SELFHOSTED_MCP_URL,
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
    ]) {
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
  const authorization =
    "https://example.com/wp/wp-admin/authorize-application.php";

  it("reads the site's home and its authorize screen", () => {
    expect(
      readRestIndex({
        home: "https://Example.com/",
        authentication: {
          "application-passwords": { endpoints: { authorization } },
        },
      }),
    ).toEqual({
      ok: true,
      siteUrl: "https://example.com",
      authorizeEndpoint: authorization,
    });
  });

  it("says when application passwords aren't offered", () => {
    for (const authentication of [[], {}, undefined, { other: {} }]) {
      expect(
        readRestIndex({ home: "https://example.com", authentication }),
      ).toEqual({ ok: false, error: "no_app_passwords" });
    }
    expect(
      readRestIndex({
        home: "https://example.com",
        authentication: {
          "application-passwords": {
            endpoints: {
              authorization: authorization.replace("https", "http"),
            },
          },
        },
      }),
    ).toEqual({ ok: false, error: "no_app_passwords" });
  });

  it("says when the site's own address is http", () => {
    expect(
      readRestIndex({
        home: "http://example.com",
        authentication: {
          "application-passwords": { endpoints: { authorization } },
        },
      }),
    ).toEqual({ ok: false, error: "not_https" });
  });

  it("says when the answer isn't a WordPress index", () => {
    for (const body of [undefined, null, "<html>", {}, { home: 1 }]) {
      expect(readRestIndex(body)).toEqual({
        ok: false,
        error: "not_wordpress",
      });
    }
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
    for (const query of [
      { state: "s", rejected: "1" },
      { state: "s", rejected: "1", success: "false" },
      { state: "s", success: "false" },
    ]) {
      expect(checkCallback(state, who, query, now)).toEqual({
        ok: false,
        result: "rejected",
      });
    }
  });

  it("refuses credentials for another site", () => {
    for (const site_url of [
      "https://other.example",
      "https://www.example.com",
      "https://example.com/blog",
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
    token: "mcp-token",
  };

  it("stores the MCP's token and the site's credentials in the state", () => {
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
      connection_token: "mcp-token",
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
