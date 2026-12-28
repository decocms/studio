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
  storeDomain: "my-store.myshopify.com",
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

const text = (
  key:
    | "credentialsRequired"
    | "clientSecretRequired"
    | "clientSecretAlone"
    | "storeDomainRequired"
    | "storeDomainInvalid",
) => en[`reportsOnboarding.shopifyConfigForm.${key}`];

describe("the Shopify form's credentials", () => {
  it("accepts a static access token alone", () => {
    expect(issues({ accessToken: "static-token" })).toEqual({});
  });

  it("accepts the Client ID with its Client secret", () => {
    expect(issues({ clientId: "client", clientSecret: "secret" })).toEqual({});
  });

  it("accepts a token with an older app's Client secret, and no Client ID", () => {
    expect(
      issues({ accessToken: "static-token", clientSecret: "secret" }),
    ).toEqual({});
  });

  it("accepts all three", () => {
    expect(
      issues({
        accessToken: "static-token",
        clientId: "client",
        clientSecret: "secret",
      }),
    ).toEqual({});
  });

  it("refuses none of them, blank or whitespace", () => {
    expect(issues({})).toEqual({ accessToken: text("credentialsRequired") });
    expect(
      issues({ accessToken: "  ", clientId: " ", clientSecret: "\t" }),
    ).toEqual({ accessToken: text("credentialsRequired") });
  });

  it("refuses a Client ID without its secret, with a token or not", () => {
    expect(issues({ clientId: "client" })).toEqual({
      clientSecret: text("clientSecretRequired"),
    });
    expect(issues({ accessToken: "static-token", clientId: "client" })).toEqual(
      { clientSecret: text("clientSecretRequired") },
    );
  });

  it("refuses a Client secret with neither a token nor a Client ID", () => {
    expect(issues({ clientSecret: "secret" })).toEqual({
      clientId: text("clientSecretAlone"),
    });
  });
});

describe("the Shopify form's store domain", () => {
  const saved = (storeDomain: string) =>
    shopifyConfigSave(
      { ...blank, storeDomain, accessToken: "static-token" },
      NOTHING_STORED,
    ).values.storeDomain;

  it("is required, and spaces alone are not a domain", () => {
    for (const storeDomain of ["", "   ", "\t\n"]) {
      expect(issues({ storeDomain, accessToken: "static-token" })).toEqual({
        storeDomain: text("storeDomainRequired"),
      });
    }
  });

  it("is saved without the spaces around it, a leading https:// and a trailing slash", () => {
    for (const storeDomain of [
      "my-store.myshopify.com",
      "  my-store.myshopify.com  ",
      "https://my-store.myshopify.com",
      "HTTPS://my-store.myshopify.com/",
      " https://my-store.myshopify.com// ",
    ]) {
      expect(issues({ storeDomain, accessToken: "static-token" })).toEqual({});
      expect(saved(storeDomain)).toBe("my-store.myshopify.com");
    }
  });

  it("keeps what was typed otherwise: any alias under myshopify.com, in the case it came", () => {
    for (const storeDomain of [
      "another-alias-of-the-store.myshopify.com",
      "My-Store.MyShopify.com",
      "store2.myshopify.com",
    ]) {
      expect(issues({ storeDomain, accessToken: "static-token" })).toEqual({});
      expect(saved(storeDomain)).toBe(storeDomain);
    }
  });

  it("must be a myshopify.com domain", () => {
    for (const storeDomain of [
      "shop.example.com",
      "my-store",
      "myshopify.com",
      ".myshopify.com",
      "my-store.myshopify.com.example.com",
      "my-store.myshopify.com/admin",
      "http://my-store.myshopify.com",
      "my store.myshopify.com",
      "admin.shopify.com/store/my-store",
    ]) {
      expect(issues({ storeDomain, accessToken: "static-token" })).toEqual({
        storeDomain: text("storeDomainInvalid"),
      });
    }
  });
});

describe("the Shopify form on edit", () => {
  it("keeps a stored token when the field is left blank", () => {
    const stored = { token: true, clientSecret: false };
    expect(issues({}, stored)).toEqual({});
    expect("connectionToken" in shopifyConfigSave(blank, stored)).toBe(false);
  });

  it("keeps a stored secret when the field is left blank, by sending the placeholder", () => {
    const stored = { token: false, clientSecret: true };
    expect(issues({ clientId: "client" }, stored)).toEqual({});
    expect(shopifyConfigSave({ ...blank, clientId: "client" }, stored)).toEqual(
      {
        values: {
          storeDomain: "my-store.myshopify.com",
          clientId: "client",
          clientSecret: SECRET_CONFIGURATION_PLACEHOLDER,
        },
        remove: [],
      },
    );
  });

  it("keeps a stored secret beside a token when the Client ID is cleared", () => {
    const stored = { token: true, clientSecret: true };
    expect(issues({}, stored)).toEqual({});
    expect(shopifyConfigSave(blank, stored)).toEqual({
      values: {
        storeDomain: "my-store.myshopify.com",
        clientSecret: SECRET_CONFIGURATION_PLACEHOLDER,
      },
      remove: ["clientId"],
    });
  });

  it("refuses a stored secret left with neither a Client ID nor a token", () => {
    expect(issues({}, { token: false, clientSecret: true })).toEqual({
      clientId: text("clientSecretAlone"),
    });
  });

  it("still asks for the secret of a Client ID when none is stored", () => {
    expect(
      issues({ clientId: "client" }, { token: true, clientSecret: false }),
    ).toEqual({ clientSecret: text("clientSecretRequired") });
  });
});

describe("shopifyConfigSave", () => {
  it("writes typed values trimmed, the token never into the state", () => {
    expect(
      shopifyConfigSave(
        {
          storeDomain: " my-store.myshopify.com ",
          accessToken: " static-token ",
          clientId: " client ",
          clientSecret: " secret ",
          apiVersion: " 2026-07 ",
        },
        NOTHING_STORED,
      ),
    ).toEqual({
      values: {
        storeDomain: "my-store.myshopify.com",
        apiVersion: "2026-07",
        clientId: "client",
        clientSecret: "secret",
      },
      remove: [],
      connectionToken: "static-token",
    });
  });

  it("drops the client keys a token-only save leaves blank, and sends no placeholder with nothing stored", () => {
    expect(
      shopifyConfigSave(
        { ...blank, accessToken: "static-token" },
        NOTHING_STORED,
      ),
    ).toEqual({
      values: { storeDomain: "my-store.myshopify.com" },
      remove: ["clientId", "clientSecret"],
      connectionToken: "static-token",
    });
  });

  it("replaces a stored secret with a typed one", () => {
    expect(
      shopifyConfigSave(
        { ...blank, clientId: "client", clientSecret: "new-secret" },
        { token: false, clientSecret: true },
      ).values.clientSecret,
    ).toBe("new-secret");
  });
});
