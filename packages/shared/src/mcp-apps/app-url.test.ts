import { describe, expect, it } from "bun:test";
import {
  allowedMcpAppUrl,
  DEFAULT_MCP_APP_URL_ORIGINS,
  parseMcpAppUrlOrigins,
  readMcpAppUrl,
} from "./app-url.ts";

describe("readMcpAppUrl", () => {
  it("reads _meta['deco/appUrl'] when it is an http(s) URL", () => {
    expect(
      readMcpAppUrl({ "deco/appUrl": "https://editor.decocms.com/app" }),
    ).toBe("https://editor.decocms.com/app");
  });
  it("ignores anything else", () => {
    expect(readMcpAppUrl(undefined)).toBeNull();
    expect(readMcpAppUrl({ ui: {} })).toBeNull();
    expect(readMcpAppUrl({ "deco/appUrl": 1 })).toBeNull();
    expect(readMcpAppUrl({ "deco/appUrl": "javascript:alert(1)" })).toBeNull();
    expect(readMcpAppUrl({ "deco/appUrl": "not a url" })).toBeNull();
  });
});

describe("allowedMcpAppUrl", () => {
  const allow = ["https://editor.decocms.com"];
  it("passes a URL whose origin is allowlisted", () => {
    expect(allowedMcpAppUrl("https://editor.decocms.com/app", allow)).toEqual({
      url: "https://editor.decocms.com/app",
      origin: "https://editor.decocms.com",
    });
  });
  it("rejects other origins, lookalikes, credentials and empty lists", () => {
    expect(allowedMcpAppUrl("https://evil.test/app", allow)).toBeNull();
    expect(
      allowedMcpAppUrl("https://editor.decocms.com.evil.test/app", allow),
    ).toBeNull();
    expect(allowedMcpAppUrl("http://editor.decocms.com/app", allow)).toBeNull();
    expect(
      allowedMcpAppUrl("https://u:p@editor.decocms.com/app", allow),
    ).toBeNull();
    expect(allowedMcpAppUrl("https://editor.decocms.com/app", [])).toBeNull();
    expect(
      allowedMcpAppUrl("https://editor.decocms.com/app", undefined),
    ).toBeNull();
    expect(allowedMcpAppUrl(null, allow)).toBeNull();
  });
});

describe("parseMcpAppUrlOrigins", () => {
  it("defaults to editor.decocms.com", () => {
    expect(parseMcpAppUrlOrigins(undefined)).toEqual(
      DEFAULT_MCP_APP_URL_ORIGINS,
    );
  });
  it("parses a list, dropping invalid entries; empty disables", () => {
    expect(
      parseMcpAppUrlOrigins(
        "https://a.test, http://127.0.0.1:8798 https://b.test/path nope",
      ),
    ).toEqual(["https://a.test", "http://127.0.0.1:8798"]);
    expect(parseMcpAppUrlOrigins("")).toEqual([]);
  });
});
