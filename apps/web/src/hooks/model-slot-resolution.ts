import {
  CODEX_DEFAULT_MODEL,
  isCodexModel,
} from "@decocms/shared/harness/codex-models";
import type { ChatTier } from "@decocms/shared/organization/schema";
import {
  simpleModeDefaultSlot,
  type SimpleModeDefaults,
} from "@decocms/shared/sdk";
import type { ModelSlot, SimpleModeConfig } from "./use-organization-settings";

export interface ModelTierPreferences {
  tiers: Partial<Record<ChatTier, ModelSlot | null>>;
}

export function firstAvailableModelSlot(
  slots: readonly (ModelSlot | null | undefined)[],
  availableKeyIds: ReadonlySet<string>,
): ModelSlot | null {
  return (
    slots.find(
      (slot): slot is ModelSlot =>
        slot !== null && slot !== undefined && availableKeyIds.has(slot.keyId),
    ) ?? null
  );
}

/**
 * What each tier runs on, in the order `resolveTier` applies: the user's
 * override (chat tiers only), the org slot, then the default pick. A slot is
 * null only when no connected provider has a model for that tier.
 */
export function resolveEffectiveSimpleMode(
  org: SimpleModeConfig,
  user: ModelTierPreferences,
  availableKeyIds: ReadonlySet<string>,
  defaults: SimpleModeDefaults,
): SimpleModeConfig {
  const resolve = (
    tier: keyof SimpleModeConfig["tiers"],
    userSlot?: ModelSlot | null,
  ) =>
    firstAvailableModelSlot(
      [userSlot, org.tiers[tier], simpleModeDefaultSlot(defaults, tier)],
      availableKeyIds,
    );

  return {
    tiers: {
      fast: resolve("fast", user.tiers.fast),
      smart: resolve("smart", user.tiers.smart),
      thinking: resolve("thinking", user.tiers.thinking),
      image: resolve("image"),
      web_search: resolve("web_search"),
      deep_research: resolve("deep_research"),
    },
  };
}

/**
 * The model a Codex chat runs for a chat tier, in the server's order for the
 * codex harness (`resolvePerRequestModels`): the user's override, then the org
 * slot, each only when its key and model can run Codex, then the default pick
 * among Codex models, then Codex's own default on a linked ChatGPT
 * subscription. `codexDefaults` is the default pick over Codex models only.
 */
export function resolveCodexTierModelName(
  tier: ChatTier,
  org: SimpleModeConfig,
  user: ModelTierPreferences,
  keys: readonly { id: string; providerId: string }[],
  codexDefaults: SimpleModeDefaults,
): string {
  const runsCodex = (slot: ModelSlot | null | undefined): slot is ModelSlot => {
    const key = slot ? keys.find((k) => k.id === slot.keyId) : undefined;
    return !!slot && !!key && isCodexModel(key.providerId, slot.modelId);
  };
  const slot =
    [user.tiers[tier], org.tiers[tier]].find(runsCodex) ??
    simpleModeDefaultSlot(codexDefaults, tier);
  return slot ? (slot.title ?? slot.modelId) : CODEX_DEFAULT_MODEL;
}
