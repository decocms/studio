import { describe, expect, test } from "bun:test";
import {
  ingestBoundTo,
  ingestPlatform,
  platformIngestUrl,
} from "./order-platforms";

describe("platformIngestUrl", () => {
  test("replaces the configured URL's path, whatever it is", () => {
    expect(platformIngestUrl("https://ingest.example.com/mcp", "shopify")).toBe(
      "https://ingest.example.com/shopify/mcp",
    );
    expect(platformIngestUrl("https://ingest.example.com", "shopify")).toBe(
      "https://ingest.example.com/shopify/mcp",
    );
    expect(platformIngestUrl("http://localhost:8787/v2/mcp/", "shopify")).toBe(
      "http://localhost:8787/shopify/mcp",
    );
  });

  test("keeps the query, which is not part of the path", () => {
    expect(
      platformIngestUrl("https://ingest.example.com/mcp?region=us", "shopify"),
    ).toBe("https://ingest.example.com/shopify/mcp?region=us");
  });

  test("is null for a URL that doesn't parse or isn't http(s)", () => {
    expect(platformIngestUrl("", "shopify")).toBeNull();
    expect(platformIngestUrl("not a url", "shopify")).toBeNull();
    expect(platformIngestUrl("ingest.example.com/mcp", "shopify")).toBeNull();
    expect(
      platformIngestUrl("ftp://ingest.example.com/mcp", "shopify"),
    ).toBeNull();
    expect(platformIngestUrl("data:text/plain,mcp", "shopify")).toBeNull();
  });

  test("gives Wake its own path on the same origin", () => {
    expect(platformIngestUrl("https://ingest.example.com/mcp", "wake")).toBe(
      "https://ingest.example.com/wake/mcp",
    );
  });

  test("is null when the configured URL already is a platform's path", () => {
    expect(
      platformIngestUrl("https://ingest.example.com/shopify/mcp", "shopify"),
    ).toBeNull();
    expect(
      platformIngestUrl("https://ingest.example.com/shopify/mcp/", "shopify"),
    ).toBeNull();
    expect(
      platformIngestUrl("https://ingest.example.com/shopify/mcp", "wake"),
    ).toBeNull();
    expect(
      platformIngestUrl("https://ingest.example.com/wake/mcp", "shopify"),
    ).toBeNull();
  });
});

describe("ingestPlatform", () => {
  const urls = {
    vtex: "https://ingest.example.com/mcp",
    shopify: "https://ingest.example.com/shopify/mcp",
    wake: "https://ingest.example.com/wake/mcp",
    ga4: "https://ingest.example.com/ga/mcp",
  };

  test("tells an install's platform by its URL", () => {
    expect(ingestPlatform(urls, urls.vtex)).toBe("vtex");
    expect(ingestPlatform(urls, urls.shopify)).toBe("shopify");
    expect(ingestPlatform(urls, urls.wake)).toBe("wake");
  });

  test("is null for any other URL, or none", () => {
    expect(ingestPlatform(urls, urls.ga4)).toBeNull();
    expect(ingestPlatform(urls, "https://other.example.com/mcp")).toBeNull();
    expect(ingestPlatform(urls, null)).toBeNull();
  });

  test("knows no Shopify install without a Shopify URL", () => {
    const vtexOnly = {
      vtex: "not a url",
      shopify: null,
      wake: null,
      ga4: null,
    };
    expect(ingestPlatform(vtexOnly, "not a url")).toBe("vtex");
    expect(
      ingestPlatform(vtexOnly, "https://ingest.example.com/shopify/mcp"),
    ).toBeNull();
    expect(ingestPlatform(vtexOnly, null)).toBeNull();
  });
});

describe("ingestBoundTo", () => {
  test("reads the binding under the platform's own key", () => {
    const state = {
      VTEX: { __type: "vtex", value: "conn_vtex" },
      SHOPIFY: { __type: "shopify", value: "conn_shopify" },
    };
    expect(ingestBoundTo(state, "vtex")).toBe("conn_vtex");
    expect(ingestBoundTo(state, "shopify")).toBe("conn_shopify");
  });

  test("is undefined while unbound, or bound under the other platform's key", () => {
    expect(ingestBoundTo(null, "shopify")).toBeUndefined();
    expect(ingestBoundTo(undefined, "vtex")).toBeUndefined();
    expect(ingestBoundTo({}, "shopify")).toBeUndefined();
    expect(
      ingestBoundTo({ SHOPIFY: "conn_shopify" }, "shopify"),
    ).toBeUndefined();
    expect(
      ingestBoundTo({ VTEX: { value: "conn_vtex" } }, "shopify"),
    ).toBeUndefined();
  });
});
