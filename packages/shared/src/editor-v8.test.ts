import { describe, expect, it } from "bun:test";
import { editorSiteSettingsUrl } from "./editor-v8";

describe("editorSiteSettingsUrl", () => {
  const origin = "https://editor.decocms.com";
  it("links the site's Settings section in deco Editor", () => {
    expect(editorSiteSettingsUrl(origin, "acme", "shop")).toBe(
      "https://editor.decocms.com/acme/shop/settings",
    );
  });
  it("falls back to the org's page without a site slug", () => {
    expect(editorSiteSettingsUrl(origin, "acme", null)).toBe(
      "https://editor.decocms.com/acme",
    );
  });
  it("is null without an Editor origin", () => {
    expect(editorSiteSettingsUrl(null, "acme", "shop")).toBeNull();
  });
});
