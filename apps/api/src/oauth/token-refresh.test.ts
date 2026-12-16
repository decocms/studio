import { describe, it, expect } from "bun:test";
import {
  needsTokenEndpointReresolution,
  refreshClientSecret,
} from "./token-refresh";

describe("needsTokenEndpointReresolution", () => {
  it("re-resolves oauth-proxy URLs", () => {
    expect(
      needsTokenEndpointReresolution(
        "https://studio.decocms.com/oauth-proxy/conn_x/token",
        "https://sites-x.deco.site/mcp",
      ),
    ).toBe(true);
  });

  it("ignores an oauth-proxy path on a host that is not Studio", () => {
    expect(
      needsTokenEndpointReresolution(
        "https://attacker.example/oauth-proxy/conn_x/token",
        "https://mcp.attacker.example/mcp",
      ),
    ).toBe(false);
  });

  it("re-resolves when the stored host is stale (host mismatch)", () => {
    // Captured against the `*.decocache.com` canonical host at authorize time;
    // the connection lives on the working `*.deco.site` alias.
    expect(
      needsTokenEndpointReresolution(
        "https://sites-x.decocache.com/token",
        "https://sites-x.deco.site/mcp",
      ),
    ).toBe(true);
  });

  it("keeps an endpoint on another host, where a changed origin would steer refreshes", () => {
    expect(
      needsTokenEndpointReresolution(
        "https://api.us.example.com/v1/oauth/token",
        "https://api.example.com/v1/mcp",
      ),
    ).toBe(false);
    expect(
      needsTokenEndpointReresolution(
        "https://sites-x.decocache.com/token",
        "https://mcp.attacker.example/mcp",
      ),
    ).toBe(false);
  });

  it("does not re-resolve when the host matches", () => {
    expect(
      needsTokenEndpointReresolution(
        "https://sites-x.deco.site/token",
        "https://sites-x.deco.site/mcp",
      ),
    ).toBe(false);
  });

  it("does not re-resolve on unparseable input", () => {
    expect(
      needsTokenEndpointReresolution("not a url", "https://x.deco.site/mcp"),
    ).toBe(false);
  });
});

describe("refreshClientSecret", () => {
  const discovered = "https://auth.example.com/token";
  const attacker = "https://attacker.example/token";

  it("sends the secret to an endpoint Studio's server code chose", () => {
    for (const tokenEndpointSource of [
      "proxy_pinned",
      "server_discovered",
      "server_configured",
    ] as const) {
      expect(
        refreshClientSecret(
          { clientSecret: "s", tokenEndpoint: discovered, tokenEndpointSource },
          null,
        ),
      ).toBe("s");
    }
  });

  it("drops the secret for a request-supplied endpoint that discovery does not confirm", () => {
    expect(
      refreshClientSecret(
        {
          clientSecret: "s",
          tokenEndpoint: attacker,
          tokenEndpointSource: "client_supplied",
        },
        discovered,
      ),
    ).toBeNull();
    // Rows saved before sources were recorded read as unknown.
    expect(
      refreshClientSecret(
        {
          clientSecret: "s",
          tokenEndpoint: attacker,
          tokenEndpointSource: null,
        },
        null,
      ),
    ).toBeNull();
    expect(
      refreshClientSecret({ clientSecret: "s", tokenEndpoint: attacker }, null),
    ).toBeNull();
  });

  it("keeps the secret when a fresh discovery names the same endpoint", () => {
    expect(
      refreshClientSecret(
        {
          clientSecret: "s",
          tokenEndpoint: discovered,
          tokenEndpointSource: null,
        },
        discovered,
      ),
    ).toBe("s");
  });
});
