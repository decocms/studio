import { describe, expect, test } from "bun:test";
import { orderIngestId, storePlatform } from "./order-ingest-install";

const vtex = (configuration_state: Record<string, unknown> | null) => ({
  app_id: "deco/vtex",
  app_name: "vtex",
  configuration_state,
  connection_token: null,
});

const shopify = (
  configuration_state: Record<string, unknown> | null,
  connection_token: string | null,
) => ({
  app_id: "deco/shopify",
  app_name: "shopify",
  configuration_state,
  connection_token,
});

describe("storePlatform", () => {
  test("a VTEX connection counts once it has its account and both keys", () => {
    const keys = { accountName: "store", appKey: "key", appToken: "token" };
    expect(storePlatform(vtex(keys))).toBe("vtex");
    expect(storePlatform({ ...vtex(keys), app_id: null })).toBe("vtex");
    expect(storePlatform({ ...vtex(keys), app_name: null })).toBe("vtex");
    expect(storePlatform(vtex({ ...keys, appToken: "" }))).toBeNull();
    expect(storePlatform(vtex({ accountName: "store" }))).toBeNull();
    expect(storePlatform(vtex(null))).toBeNull();
  });

  test("a Shopify connection counts with its store and a static token", () => {
    const state = { storeDomain: "store.example.com" };
    expect(storePlatform(shopify(state, "token"))).toBe("shopify");
    expect(storePlatform({ ...shopify(state, "token"), app_id: null })).toBe(
      "shopify",
    );
    expect(storePlatform({ ...shopify(state, "token"), app_name: null })).toBe(
      "shopify",
    );
  });

  test("a Shopify connection counts with its store and the app's client credentials", () => {
    const state = {
      storeDomain: "store.example.com",
      clientId: "client",
      clientSecret: "secret",
    };
    expect(storePlatform(shopify(state, null))).toBe("shopify");
    expect(
      storePlatform(shopify({ ...state, clientSecret: "" }, null)),
    ).toBeNull();
    expect(
      storePlatform(shopify({ ...state, clientId: undefined }, null)),
    ).toBeNull();
  });

  test("a Shopify connection missing its store or any credential doesn't count", () => {
    expect(
      storePlatform(shopify({ storeDomain: "store.example.com" }, null)),
    ).toBeNull();
    expect(
      storePlatform(shopify({ storeDomain: "store.example.com" }, "")),
    ).toBeNull();
    expect(storePlatform(shopify({}, "token"))).toBeNull();
    expect(storePlatform(shopify({ storeDomain: "  " }, "token"))).toBeNull();
    expect(storePlatform(shopify({ storeDomain: 42 }, "token"))).toBeNull();
    expect(storePlatform(shopify(null, "token"))).toBeNull();
  });

  test("a Wake connection counts once it has its admin API token", () => {
    const wake = (configuration_state: Record<string, unknown> | null) => ({
      app_id: "deco/wake",
      app_name: "wake",
      configuration_state,
      connection_token: null,
    });
    expect(storePlatform(wake({ apiToken: "token" }))).toBe("wake");
    expect(
      storePlatform({ ...wake({ apiToken: "token" }), app_id: null }),
    ).toBe("wake");
    expect(storePlatform(wake({ apiToken: " ", account: "store" }))).toBeNull();
    expect(storePlatform(wake({ storefrontToken: "token" }))).toBeNull();
    expect(storePlatform(wake(null))).toBeNull();
  });

  test("a Google Analytics connection counts once it has its property", () => {
    const ga = (configuration_state: Record<string, unknown> | null) => ({
      app_id: "deco/google-analytics",
      app_name: "google-analytics",
      configuration_state,
      connection_token: null,
    });
    expect(storePlatform(ga({ propertyId: "123456" }))).toBe("ga4");
    expect(storePlatform(ga({ propertyId: " " }))).toBeNull();
    expect(storePlatform(ga(null))).toBeNull();
  });

  test("no other connection is a store, whatever it holds", () => {
    expect(
      storePlatform({
        app_id: "deco/google-analytics",
        app_name: "google-analytics",
        configuration_state: {
          accountName: "store",
          appKey: "key",
          appToken: "token",
          storeDomain: "store.example.com",
        },
        connection_token: "token",
      }),
    ).toBeNull();
    expect(
      storePlatform({
        app_id: null,
        app_name: null,
        configuration_state: null,
        connection_token: null,
      }),
    ).toBeNull();
  });
});

describe("orderIngestId", () => {
  test("is one id per store connection, the same for either platform", () => {
    expect(orderIngestId("conn_store")).toBe("conn_store_order_ingest");
  });
});
