import { describe, expect, it } from "bun:test";
import { SHOPIFY_APP, shopifyCard } from "./shopify-card";

const shopify = (
  id: string,
  fields: {
    configuration_state?: Record<string, unknown> | null;
    has_connection_token?: boolean;
    status?: string;
    updated_at?: string;
  } = {},
) => ({
  id,
  app_name: "shopify",
  app_id: "deco/shopify",
  status: "active",
  updated_at: "2026-12-01T00:00:00.000Z",
  ...fields,
});

const store = { storeDomain: "store.myshopify.com" };

describe("shopifyCard", () => {
  it("is made from the reports flow's own registry app", () => {
    expect(SHOPIFY_APP).toBe("deco/shopify");
  });

  it("has no connection when the org has no Shopify one: the first save creates it", () => {
    const vtex = { id: "conn_vtex", app_name: "vtex", app_id: "deco/vtex" };
    for (const connections of [[], [vtex]]) {
      expect(shopifyCard(connections)).toMatchObject({
        bindingType: "shopify",
        title: "Shopify",
        icon: "/connections/shopify.png",
        linkedConnectionId: null,
        candidateConnectionId: null,
        configurationState: null,
        hasConnectionToken: false,
      });
    }
  });

  it("opens the org's Shopify connection to finish, with its store and whether it holds a token", () => {
    expect(
      shopifyCard([
        shopify("conn_shopify", {
          configuration_state: store,
          has_connection_token: true,
        }),
      ]),
    ).toMatchObject({
      linkedConnectionId: "conn_shopify",
      configurationState: store,
      hasConnectionToken: true,
      configured: true,
    });
  });

  it("prefers a connection that names its store over a newer one that doesn't", () => {
    const card = shopifyCard([
      shopify("conn_oauth", { updated_at: "2026-12-03T00:00:00.000Z" }),
      shopify("conn_named", {
        configuration_state: store,
        updated_at: "2026-12-01T00:00:00.000Z",
      }),
    ]);
    expect(card.linkedConnectionId).toBe("conn_named");
  });

  it("falls back to a connection with no store, rather than making a second one", () => {
    const card = shopifyCard([shopify("conn_oauth")]);
    expect(card).toMatchObject({
      linkedConnectionId: "conn_oauth",
      configurationState: null,
      configured: false,
    });
  });

  it("takes the active, most recently changed one among several that name a store", () => {
    const card = shopifyCard([
      shopify("conn_old", { configuration_state: store }),
      shopify("conn_inactive", {
        configuration_state: store,
        status: "inactive",
        updated_at: "2026-12-04T00:00:00.000Z",
      }),
      shopify("conn_new", {
        configuration_state: store,
        updated_at: "2026-12-02T00:00:00.000Z",
      }),
    ]);
    expect(card.linkedConnectionId).toBe("conn_new");
  });
});
