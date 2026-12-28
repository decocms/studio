/**
 * The Shopify connection the Monitor connects or finishes, as the reports
 * flow's own card, so its form opens here as it does there.
 */

import { COMMERCE_COMPANION_MCPS } from "@/routes/reports-onboarding/companions.ts";
import {
  buildCompanionCards,
  type CandidateConnection,
  type CompanionCardModel,
  type RegistryItemLike,
  resolveCandidate,
} from "@/routes/reports-onboarding/companions-core.ts";
import { countsAsShopifyStore } from "./board";

const SHOPIFY = "shopify";

/** The registry app a Shopify connection is made from. */
export const SHOPIFY_APP =
  COMMERCE_COMPANION_MCPS[SHOPIFY]?.registryAppId ?? "";

/**
 * Stands in for the registry's Shopify app until a save reads the real one to
 * create the connection from: enough to name the dialog.
 */
const SHOPIFY_ITEM: RegistryItemLike = {
  id: SHOPIFY_APP,
  title: "Shopify",
  server: { icons: [{ src: "/connections/shopify.png" }] },
};

/**
 * The card of the org's Shopify connection, as the reports app shows one it
 * has linked: its saved store, and whether it holds a token. Which connection:
 * one that names its store when there is one, since those are the ones waiting
 * to be monitored, else any; among several, the reports flow's own pick (an
 * active one, the most recently changed). With none the card has no
 * connection, and the form's first save creates one.
 */
export function shopifyCard(
  connections: readonly CandidateConnection[],
): CompanionCardModel {
  const named = connections.filter((c) =>
    countsAsShopifyStore(c.configuration_state, true),
  );
  const target = resolveCandidate(
    named.length > 0 ? named : [...connections],
    SHOPIFY,
    SHOPIFY_APP,
  );
  const [card] = buildCompanionCards({
    requirements: [{ fieldKey: "SHOPIFY", bindingType: SHOPIFY }],
    itemsById: { [SHOPIFY_APP]: SHOPIFY_ITEM },
    itemsByName: {},
    connections: [...connections],
    configurationState: target ? { SHOPIFY: { value: target } } : null,
    curated: COMMERCE_COMPANION_MCPS,
  });
  if (!card) throw new Error("The Shopify card has no registry app");
  return card;
}
