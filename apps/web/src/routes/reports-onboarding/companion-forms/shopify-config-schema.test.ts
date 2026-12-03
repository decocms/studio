import { describe, expect, it } from "bun:test";
import { SECRET_CONFIGURATION_PLACEHOLDER } from "@decocms/shared/sdk";
import { en } from "@/i18n/en/index.ts";
import { interpolate } from "@/i18n/interpolate.ts";
import type { TFunction } from "@/i18n/use-t.ts";
import {
  makeShopifyConfigSchema,
  shopifyConfigSave,
  type ShopifyConfigValues,
  type StoredShopifyCredentials,
} from "./shopify-config-schema.ts";

const t: TFunction = (key, vars) => interpolate(en[key], vars);

const NOTHING_STORED = { token: false, clientSecret: false };
const blank: ShopifyConfigValues = {
  storeDomain: "store.example.com",
  accessToken: "",
  clientId: "",
  clientSecret: "",
  apiVersion: "",
};

/** The fields the form flags, by name; empty when it accepts the values. */
function issues(
  values: Partial<ShopifyConfigValues>,
  stored: StoredShopifyCredentials = NOTHING_STORED,
): Record<string, string> {
  const parsed = makeShopifyConfigSchema(stored, t).safeParse({
    ...blank,
    ...values,
  });
  return parsed.success
    ? {}
    : Object.fromEntries(
        parsed.error.issues.map((i) => [i.path.join("."), i.message]),
      );
}

const CREDENTIALS =
  en["reportsOnboarding.shopifyConfigForm.credentialsRequired"];
const PAIR = en["reportsOnboarding.shopifyConfigForm.clientPairRequired"];

describe("the Shopify form's credentials", () => {
  it("accepts a static access token alone", () => {
    expect(issues({ accessToken: "static-token" })).toEqual({});
  });

  it("accepts the client pair alone", () => {
    expect(issues({ clientId: "client", clientSecret: "secret" })).toEqual({});
  });

  it("accepts both a token and the client pair", () => {
    expect(
      issues({
        accessToken: "static-token",
        clientId: "client",
        clientSecret: "secret",
      }),
    ).toEqual({});
  });

  it("refuses neither, blank or whitespace", () => {
    expect(issues({})).toEqual({ accessToken: CREDENTIALS });
    expect(
      issues({ accessToken: "  ", clientId: " ", clientSecret: "\t" }),
    ).toEqual({ accessToken: CREDENTIALS });
  });

  it("refuses one of the pair alone, naming the missing one", () => {
    expect(issues({ clientId: "client" })).toEqual({ clientSecret: PAIR });
    expect(issues({ clientSecret: "secret" })).toEqual({ clientId: PAIR });
    // A token beside half a pair doesn't make the half valid.
    expect(issues({ accessToken: "static-token", clientId: "client" })).toEqual(
      { clientSecret: PAIR },
    );
    expect(
      issues({ accessToken: "static-token", clientSecret: "secret" }),
    ).toEqual({ clientId: PAIR });
  });

  it("still requires the store domain", () => {
    expect(issues({ storeDomain: "", accessToken: "static-token" })).toEqual({
      storeDomain:
        en["reportsOnboarding.shopifyConfigForm.storeDomainRequired"],
    });
  });
});

describe("the Shopify form's store domain", () => {
  it("is taken as typed: no check against a handle, nothing rewritten but the spaces around it", () => {
    for (const storeDomain of [
      "my-handle.myshopify.com",
      "My-Handle.MyShopify.com",
      "shop.example.com",
      "https://my-handle.myshopify.com/",
    ]) {
      expect(issues({ storeDomain, accessToken: "static-token" })).toEqual({});
      expect(
        shopifyConfigSave({ ...blank, storeDomain: ` ${storeDomain} ` }).values
          .storeDomain,
      ).toBe(storeDomain);
    }
  });
});

describe("the Shopify form on edit", () => {
  it("keeps a stored token when the field is left blank", () => {
    expect(issues({}, { token: true, clientSecret: false })).toEqual({});
  });

  it("keeps a stored secret when the field is left blank beside its Client ID", () => {
    const stored = { token: false, clientSecret: true };
    expect(issues({ clientId: "client" }, stored)).toEqual({});
    expect(shopifyConfigSave({ ...blank, clientId: "client" })).toEqual({
      values: {
        storeDomain: "store.example.com",
        clientId: "client",
        clientSecret: SECRET_CONFIGURATION_PLACEHOLDER,
      },
      remove: [],
    });
  });

  it("doesn't count a stored secret once the Client ID is cleared", () => {
    const stored = { token: false, clientSecret: true };
    expect(issues({}, stored)).toEqual({ accessToken: CREDENTIALS });
    // Going back to a static token: valid, and the save drops the pair.
    expect(issues({ accessToken: "static-token" }, stored)).toEqual({});
    expect(
      shopifyConfigSave({ ...blank, accessToken: " static-token " }),
    ).toEqual({
      values: { storeDomain: "store.example.com" },
      remove: ["clientId", "clientSecret"],
      connectionToken: "static-token",
    });
  });

  it("doesn't let a stored token excuse half a pair", () => {
    expect(
      issues({ clientSecret: "secret" }, { token: true, clientSecret: true }),
    ).toEqual({ clientId: PAIR });
  });
});

describe("shopifyConfigSave", () => {
  it("writes a typed secret as typed, trimmed, and never the token into the state", () => {
    expect(
      shopifyConfigSave({
        storeDomain: " store.example.com ",
        accessToken: "static-token",
        clientId: " client ",
        clientSecret: " secret ",
        apiVersion: " 2026-07 ",
      }),
    ).toEqual({
      values: {
        storeDomain: "store.example.com",
        apiVersion: "2026-07",
        clientId: "client",
        clientSecret: "secret",
      },
      remove: [],
      connectionToken: "static-token",
    });
  });

  it("leaves the stored token alone when none is typed", () => {
    expect(
      "connectionToken" in shopifyConfigSave({ ...blank, clientId: "client" }),
    ).toBe(false);
  });
});
