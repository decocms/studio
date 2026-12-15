import { describe, it, expect } from "bun:test";
import { needsTokenEndpointReresolution } from "./token-refresh";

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
