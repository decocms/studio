/**
 * What the Shopify connection form accepts and what a submit saves.
 *
 * `storeDomain` and `apiVersion` are the MCP's configuration state. The
 * credentials are one of three:
 *
 * - a static Admin API access token, kept on the connection's
 *   `connection_token` (an app created before 2026-12-01);
 * - the app's Client ID and Client secret, kept in the configuration state as
 *   `clientId` and `clientSecret`, from which the Shopify MCP and the order
 *   ingest each mint their own short-lived tokens. Studio mints none;
 * - a token with the older app's Client secret (its API secret key), which the
 *   order ingest uses only to verify the signature of the store's webhooks.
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
 * The store domain as it is saved: what was typed, without the spaces around
 * it, a leading `https://` and a trailing slash. Nothing compares it with the
 * store's admin handle: an alias under myshopify.com is as good, and the order
 * ingest keeps the canonical domain itself.
 */
function normalizeStoreDomain(typed: string): string {
  return typed
    .trim()
    .replace(/^https:\/\//i, "")
    .replace(/\/+$/, "");
}

const MYSHOPIFY_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

export const makeShopifyConfigSchema = (
  stored: StoredShopifyCredentials,
  t: TFunction,
) =>
  z
    .object({
      storeDomain: z.string(),
      accessToken: z.string().optional(),
      clientId: z.string().optional(),
      clientSecret: z.string().optional(),
      apiVersion: z.string().optional(),
    })
    .superRefine((values, ctx) => {
      const issue = (
        path: keyof ShopifyConfigValues,
        message:
          | "storeDomainRequired"
          | "storeDomainInvalid"
          | "clientSecretRequired"
          | "clientSecretAlone"
          | "credentialsRequired",
      ) =>
        ctx.addIssue({
          code: "custom",
          path: [path],
          message: t(`reportsOnboarding.shopifyConfigForm.${message}`),
        });

      const storeDomain = normalizeStoreDomain(values.storeDomain);
      if (storeDomain === "") issue("storeDomain", "storeDomainRequired");
      else if (!MYSHOPIFY_DOMAIN.test(storeDomain)) {
        issue("storeDomain", "storeDomainInvalid");
      }

      // A blank secret field stands for the stored one.
      const token = filled(values.accessToken) || stored.token;
      const clientId = filled(values.clientId);
      const clientSecret = filled(values.clientSecret) || stored.clientSecret;
      if (clientId && !clientSecret) {
        issue("clientSecret", "clientSecretRequired");
      } else if (clientSecret && !clientId && !token) {
        issue("clientId", "clientSecretAlone");
      } else if (!token && !clientId) {
        issue("accessToken", "credentialsRequired");
      }
    });

/**
 * What a valid submit writes: the state values to merge, the state keys to
 * drop, and the token, absent when the stored one stays. A blank secret keeps
 * the stored one by going out as the placeholder, which the server swaps back.
 */
export function shopifyConfigSave(
  values: ShopifyConfigValues,
  stored: StoredShopifyCredentials,
): {
  values: Record<string, string>;
  remove: string[];
  connectionToken?: string;
} {
  const apiVersion = values.apiVersion?.trim();
  const accessToken = values.accessToken?.trim();
  const clientId = values.clientId?.trim();
  const clientSecret =
    values.clientSecret?.trim() ||
    (stored.clientSecret ? SECRET_CONFIGURATION_PLACEHOLDER : undefined);
  return {
    values: {
      storeDomain: normalizeStoreDomain(values.storeDomain),
      // Only persist apiVersion when set: the MCP defaults it otherwise.
      ...(apiVersion ? { apiVersion } : {}),
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
    },
    remove: [
      ...(clientId ? [] : ["clientId"]),
      ...(clientSecret ? [] : ["clientSecret"]),
    ],
    ...(accessToken ? { connectionToken: accessToken } : {}),
  };
}
