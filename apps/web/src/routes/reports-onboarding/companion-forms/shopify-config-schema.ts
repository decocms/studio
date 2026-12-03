/**
 * What the Shopify connection form accepts and what a submit saves.
 *
 * `storeDomain` and `apiVersion` are the MCP's configuration state. The
 * credential is one of two: a static Admin API access token, kept on the
 * connection's `connection_token` (apps created before 2026-12-01), or the
 * app's Client ID and Client secret, kept in the configuration state as
 * `clientId` and `clientSecret`, from which the Shopify MCP and the order
 * ingest each mint their own short-lived tokens. Studio mints none.
 *
 * Both secrets are write-only: the form never holds a stored one, and a field
 * left blank on edit keeps what is stored.
 */

import { SECRET_CONFIGURATION_PLACEHOLDER } from "@decocms/shared/sdk";
import { z } from "zod";
import type { TFunction } from "@/i18n/use-t.ts";

/** What the connection already holds: whether, never the values. */
export interface StoredShopifyCredentials {
  token: boolean;
  clientSecret: boolean;
}

export interface ShopifyConfigValues {
  storeDomain: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  apiVersion?: string;
}

const filled = (value: string | undefined) => !!value?.trim();

/**
 * The credentials a submit leaves the connection with. The client pair is
 * `none` with both fields blank, which is also how a stored secret is dropped
 * to go back to a static token; `partial` with only one of the two.
 */
function shopifyCredentials(
  values: ShopifyConfigValues,
  stored: StoredShopifyCredentials,
): { token: boolean; clientPair: "complete" | "partial" | "none" } {
  const id = filled(values.clientId);
  const typedSecret = filled(values.clientSecret);
  const secret = typedSecret || (id && stored.clientSecret);
  return {
    token: filled(values.accessToken) || stored.token,
    clientPair:
      id && secret ? "complete" : id || typedSecret ? "partial" : "none",
  };
}

export const makeShopifyConfigSchema = (
  stored: StoredShopifyCredentials,
  t: TFunction,
) =>
  z
    .object({
      storeDomain: z
        .string()
        .min(1, t("reportsOnboarding.shopifyConfigForm.storeDomainRequired")),
      accessToken: z.string().optional(),
      clientId: z.string().optional(),
      clientSecret: z.string().optional(),
      apiVersion: z.string().optional(),
    })
    .superRefine((values, ctx) => {
      const { token, clientPair } = shopifyCredentials(values, stored);
      if (clientPair === "partial") {
        ctx.addIssue({
          code: "custom",
          path: [filled(values.clientId) ? "clientSecret" : "clientId"],
          message: t("reportsOnboarding.shopifyConfigForm.clientPairRequired"),
        });
      } else if (!token && clientPair === "none") {
        ctx.addIssue({
          code: "custom",
          path: ["accessToken"],
          message: t("reportsOnboarding.shopifyConfigForm.credentialsRequired"),
        });
      }
    });

/**
 * What a valid submit writes: the state values to merge, the state keys to
 * drop, and the token, absent when the stored one stays. A blank secret beside
 * a Client ID is sent as the placeholder, which the server swaps for the
 * stored value.
 */
export function shopifyConfigSave(values: ShopifyConfigValues): {
  values: Record<string, string>;
  remove: string[];
  connectionToken?: string;
} {
  const apiVersion = values.apiVersion?.trim();
  const accessToken = values.accessToken?.trim();
  const clientId = values.clientId?.trim();
  const clientSecret = values.clientSecret?.trim();
  return {
    values: {
      storeDomain: values.storeDomain.trim(),
      // Only persist apiVersion when set: the MCP defaults it otherwise.
      ...(apiVersion ? { apiVersion } : {}),
      ...(clientId
        ? {
            clientId,
            clientSecret: clientSecret || SECRET_CONFIGURATION_PLACEHOLDER,
          }
        : {}),
    },
    remove: clientId ? [] : ["clientId", "clientSecret"],
    ...(accessToken ? { connectionToken: accessToken } : {}),
  };
}
