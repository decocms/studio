import { describe, expect, test } from "bun:test";
import { connectionSecretFields } from "./secret-fields";

describe("connectionSecretFields", () => {
  test("is what the MCP declares for an app Studio writes no secret for", () => {
    const vtex = { app_id: "deco/vtex", app_name: "vtex" };
    expect(connectionSecretFields(vtex, ["appToken"])).toEqual(["appToken"]);
    expect(connectionSecretFields(vtex, [])).toEqual([]);
    expect(connectionSecretFields(vtex, null)).toBeNull();
    expect(connectionSecretFields(vtex, undefined)).toBeNull();
    expect(connectionSecretFields({}, ["token"])).toEqual(["token"]);
  });

  test("adds the Shopify form's client secret, declared or not", () => {
    const shopify = { app_id: "deco/shopify", app_name: "shopify" };
    expect(connectionSecretFields(shopify, null)).toEqual(["clientSecret"]);
    expect(connectionSecretFields(shopify, [])).toEqual(["clientSecret"]);
    expect(connectionSecretFields(shopify, ["webhookSecret"])).toEqual([
      "webhookSecret",
      "clientSecret",
    ]);
    expect(connectionSecretFields(shopify, ["clientSecret"])).toEqual([
      "clientSecret",
    ]);
  });

  test("knows a Shopify connection by either its app id or its app name", () => {
    expect(
      connectionSecretFields({ app_id: "deco/shopify", app_name: null }, null),
    ).toEqual(["clientSecret"]);
    expect(
      connectionSecretFields({ app_id: null, app_name: "shopify" }, null),
    ).toEqual(["clientSecret"]);
  });
});
