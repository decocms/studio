import { describe, expect, it } from "bun:test";
import { isDecoOwnedHost } from "./deco-constants";

describe("isDecoOwnedHost", () => {
  it.each([
    "https://decocms.com/register",
    "https://studio.decocms.com/oauth/register",
    "https://github-mcp.decocms.com/oauth/register",
    "https://control-plane.infra.deco.cx/register",
    "https://deco.cx",
    "https://sites-google-drive.deco.site/oauth/register",
    "https://MCP.DECOCMS.COM/register",
    "https://studio.decocms.com./register",
  ])("matches %s", (url) => {
    expect(isDecoOwnedHost(url)).toBe(true);
  });

  it.each([
    "https://oauth.semrush.com/register",
    "https://evildecocms.com/register",
    "https://decocms.com.evil.com/register",
    "https://notdeco.cx/register",
    "https://localhost-abc.deco.host/register",
    "https://example.com/decocms.com",
    "https://example.com/?host=deco.cx",
    "https://decocms.com@evil.com/register",
    "not a url",
    "",
  ])("rejects %s", (url) => {
    expect(isDecoOwnedHost(url)).toBe(false);
  });

  it("accepts URL objects and null", () => {
    expect(isDecoOwnedHost(new URL("https://api.decocms.com/mcp"))).toBe(true);
    expect(isDecoOwnedHost(null)).toBe(false);
  });
});
