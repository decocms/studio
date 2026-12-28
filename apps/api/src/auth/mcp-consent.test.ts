import { describe, expect, it } from "bun:test";
import { isAllowedMcpRedirectUri, studioHostsOf } from "./mcp-consent";

const STUDIO = "http://localhost:3000";
const HOSTS = new Set(["localhost:3000"]);

describe("isAllowedMcpRedirectUri", () => {
  it("allows loopback, native app schemes, and third-party HTTPS", () => {
    for (const uri of [
      "http://127.0.0.1:49152/callback",
      "http://localhost:8080/cb",
      "http://[::1]:9000/cb",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://claude.ai/api/mcp/auth_callback",
      `${STUDIO}/oauth/callback`,
    ]) {
      expect(isAllowedMcpRedirectUri(uri, HOSTS)).toBe(true);
    }
  });

  it("rejects pages on Studio that could read a code from their own URL", () => {
    for (const uri of [
      `${STUDIO}/api/acme/fs/workspace/read?path=/x.html`,
      `${STUDIO}/oauth/callback?next=/x`,
      `${STUDIO}/`,
    ]) {
      expect(isAllowedMcpRedirectUri(uri, HOSTS)).toBe(false);
    }
  });

  it("rejects script schemes, plain HTTP hosts, credentials, and junk", () => {
    for (const uri of [
      "javascript:alert(1)",
      "data:text/html,x",
      "http://attacker.example/cb",
      "https://user:pass@attacker.example/cb",
      "not a url",
      "",
    ]) {
      expect(isAllowedMcpRedirectUri(uri, HOSTS)).toBe(false);
    }
  });
});

describe("studioHostsOf", () => {
  it("covers the host a self-hosted instance is reached on without BASE_URL", () => {
    const hosts = studioHostsOf(
      "http://localhost:3000/api/auth",
      new Request("http://studio.acme.test/api/auth/oauth2/register", {
        headers: { "x-forwarded-host": "Studio.Acme.Example" },
      }),
    );
    expect(hosts).toEqual(
      new Set(["localhost:3000", "studio.acme.test", "studio.acme.example"]),
    );
    for (const uri of [
      "https://studio.acme.test/api/acme/fs/workspace/read?path=/x.html",
      "https://studio.acme.example/d/deck",
    ]) {
      expect(isAllowedMcpRedirectUri(uri, hosts)).toBe(false);
    }
    expect(
      isAllowedMcpRedirectUri("https://studio.acme.test/oauth/callback", hosts),
    ).toBe(true);
  });
});
