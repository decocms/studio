import { describe, expect, test } from "bun:test";
import {
  ingestBoundTo,
  ingestPlatform,
  shopifyIngestUrl,
} from "./order-platforms";

describe("shopifyIngestUrl", () => {
  test("replaces the configured URL's path, whatever it is", () => {
    expect(shopifyIngestUrl("https://ingest.example.com/mcp")).toBe(
      "https://ingest.example.com/shopify/mcp",
    );
    expect(shopifyIngestUrl("https://ingest.example.com")).toBe(
      "https://ingest.example.com/shopify/mcp",
    );
    expect(shopifyIngestUrl("http://localhost:8787/v2/mcp/")).toBe(
      "http://localhost:8787/shopify/mcp",
    );
  });

  test("keeps the query, which is not part of the path", () => {
    expect(shopifyIngestUrl("https://ingest.example.com/mcp?region=us")).toBe(
      "https://ingest.example.com/shopify/mcp?region=us",
    );
  });

  test("is null for a URL that doesn't parse or isn't http(s)", () => {
    expect(shopifyIngestUrl("")).toBeNull();
    expect(shopifyIngestUrl("not a url")).toBeNull();
    expect(shopifyIngestUrl("ingest.example.com/mcp")).toBeNull();
    expect(shopifyIngestUrl("ftp://ingest.example.com/mcp")).toBeNull();
    expect(shopifyIngestUrl("data:text/plain,mcp")).toBeNull();
  });

  test("is null when the configured URL already is the Shopify path", () => {
    expect(
      shopifyIngestUrl("https://ingest.example.com/shopify/mcp"),
    ).toBeNull();
    expect(
      shopifyIngestUrl("https://ingest.example.com/shopify/mcp/"),
    ).toBeNull();
  });
});

describe("ingestPlatform", () => {
  const urls = {
    vtex: "https://ingest.example.com/mcp",
    shopify: "https://ingest.example.com/shopify/mcp",
  };

  test("tells an install's platform by its URL", () => {
    expect(ingestPlatform(urls, urls.vtex)).toBe("vtex");
    expect(ingestPlatform(urls, urls.shopify)).toBe("shopify");
  });

  test("is null for any other URL, or none", () => {
    expect(
      ingestPlatform(urls, "https://ingest.example.com/ga/mcp"),
    ).toBeNull();
    expect(ingestPlatform(urls, "https://other.example.com/mcp")).toBeNull();
    expect(ingestPlatform(urls, null)).toBeNull();
  });

  test("knows no Shopify install without a Shopify URL", () => {
    const vtexOnly = { vtex: "not a url", shopify: null };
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
