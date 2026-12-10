import { afterAll, describe, expect, it } from "bun:test";
import { getSettings, setGlobalSettings } from "../../settings";
import { buildConnectionRequestHeaders } from "../../tools/connection/fetch-tools";
import {
  serviceTokenFor,
  WORDPRESS_SELFHOSTED_MCP_URL,
} from "./service-tokens";

describe("serviceTokenFor", () => {
  const original = getSettings();
  afterAll(() => setGlobalSettings(original));

  it("is the WordPress MCP's token for its exact URL only", () => {
    setGlobalSettings({ ...original, wordpressSelfhostedMcpToken: "secret" });
    expect(serviceTokenFor(WORDPRESS_SELFHOSTED_MCP_URL)).toBe("secret");
    for (const url of [
      `${WORDPRESS_SELFHOSTED_MCP_URL}/`,
      `${WORDPRESS_SELFHOSTED_MCP_URL}?x=1`,
      "https://sites-wordpress-selfhosted.deco.site.evil.example/mcp",
      "https://evil.example/mcp",
      null,
      undefined,
    ]) {
      expect(serviceTokenFor(url)).toBeNull();
    }
  });

  it("is nothing when the token isn't set", () => {
    setGlobalSettings({ ...original, wordpressSelfhostedMcpToken: undefined });
    expect(serviceTokenFor(WORDPRESS_SELFHOSTED_MCP_URL)).toBeNull();
  });

  it("goes on a tool fetch as Bearer, after a token the connection holds", () => {
    setGlobalSettings({ ...original, wordpressSelfhostedMcpToken: "secret" });
    const base = {
      id: "conn_1",
      title: "WordPress",
      connection_type: "HTTP" as const,
      connection_url: WORDPRESS_SELFHOSTED_MCP_URL,
    };
    expect(buildConnectionRequestHeaders(base).Authorization).toBe(
      "Bearer secret",
    );
    expect(
      buildConnectionRequestHeaders({
        ...base,
        connection_url: "https://evil.example/mcp",
      }).Authorization,
    ).toBeUndefined();
  });
});
