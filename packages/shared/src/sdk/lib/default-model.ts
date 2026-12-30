import type {
  AiProviderModel,
  AiProviderKey,
  ProviderId,
} from "../types/ai-providers";
import type { SimpleModeTier } from "../../organization/schema";
import {
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  PREVIOUS_CLAUDE_OPUS,
  PREVIOUS_CLAUDE_SONNET,
} from "./claude-lineup";

/** Decision models accept text but cannot generate a chat response. */
export function isDecisionModel(model: {
  capabilities?: readonly string[];
}): boolean {
  return model.capabilities?.includes("decisions") === true;
}

export function isChatModel(model: {
  capabilities?: readonly string[];
  asyncResearch?: boolean;
}): boolean {
  const imageOnly =
    model.capabilities?.includes("image") === true &&
    !model.capabilities.includes("text");
  return !isDecisionModel(model) && model.asyncResearch !== true && !imageOnly;
}

/**
 * Preferred default models for each well-known provider.
 *
 * Each entry is an ordered list of candidate model ID strings — lower indexes
 * have higher priority. The selector first tries exact matches across the full
 * list, then falls back to substring matches in the same priority order.
 */
export const DEFAULT_MODEL_PREFERENCES: Partial<Record<ProviderId, string[]>> =
  {
    anthropic: ["claude-sonnet-5", "claude-sonnet", "claude"],
    openrouter: [
      "anthropic/claude-opus-4.8:extended",
      "anthropic/claude-opus-4.8",
      "anthropic/claude-sonnet-5",
      "anthropic/claude-sonnet",
      "anthropic/claude",
    ],
    deco: [
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-haiku",
      "anthropic/claude",
    ],
    llmapi: ["claude-sonnet-4-6", "claude-sonnet", "gpt-5.1"],
    google: ["gemini-3-flash"],
  };

/**
 * Preferred fast/cheap models per provider — used for lightweight tasks
 * like title generation where latency and cost matter more than capability.
 */
export const FAST_MODEL_PREFERENCES: Partial<Record<ProviderId, string[]>> = {
  anthropic: ["claude-haiku-4-5", "claude-haiku"],
  openrouter: [
    "qwen/qwen3.5-flash",
    "anthropic/claude-haiku-4.5",
    "anthropic/claude-haiku",
    "google/gemini-3-flash",
  ],
  deco: ["qwen/qwen3.5-flash", "anthropic/claude-haiku"],
  llmapi: ["claude-haiku-4-5", "claude-haiku", "gpt-4o-mini"],
  google: ["gemini-2.5-flash", "gemini-3-flash"],
};

/**
 * Return the preferred fast model ID for a given provider.
 * Returns the first candidate or `null` if no preference is configured.
 */
export function getFastModel(providerId: ProviderId): string | null {
  const candidates = FAST_MODEL_PREFERENCES[providerId];
  return candidates?.[0] ?? null;
}

/**
 * Preferred smart (balanced) models per provider — used as the "Smart" tier
 * in Simple Model Mode.
 */
export const SMART_MODEL_PREFERENCES: Partial<Record<ProviderId, string[]>> = {
  anthropic: [
    CLAUDE_SONNET.anthropic,
    PREVIOUS_CLAUDE_SONNET.anthropic,
    "claude-sonnet-5",
    "claude-sonnet",
  ],
  openrouter: [
    CLAUDE_SONNET.openrouter,
    PREVIOUS_CLAUDE_SONNET.openrouter,
    "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet",
    "anthropic/claude-opus-4.8",
    "google/gemini-3-pro",
  ],
  deco: [
    CLAUDE_SONNET.openrouter,
    PREVIOUS_CLAUDE_SONNET.openrouter,
    "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet",
    "anthropic/claude",
  ],
  llmapi: ["claude-sonnet-4-6", "claude-sonnet"],
  google: ["gemini-3-pro", "gemini-3-flash"],
};

/**
 * Preferred thinking/reasoning models per provider — used as the "Thinking" tier
 * in Simple Model Mode.
 */
export const THINKING_MODEL_PREFERENCES: Partial<Record<ProviderId, string[]>> =
  {
    anthropic: [
      CLAUDE_OPUS.anthropic,
      PREVIOUS_CLAUDE_OPUS.anthropic,
      "claude-opus-4-8",
      "claude-sonnet-5",
      "claude-sonnet",
      // Fable 5 suspended by US government directive (2026-06-13)
      "claude-fable-5",
    ],
    openrouter: [
      CLAUDE_OPUS.openrouter,
      PREVIOUS_CLAUDE_OPUS.openrouter,
      "anthropic/claude-opus-4.8:extended",
      "anthropic/claude-opus-4.8",
      "anthropic/claude-sonnet-5:extended",
      "anthropic/claude-sonnet-5",
      "google/gemini-3-pro",
      // Fable 5 suspended by US government directive (2026-06-13)
      "anthropic/claude-fable-5",
    ],
    deco: [
      CLAUDE_OPUS.openrouter,
      PREVIOUS_CLAUDE_OPUS.openrouter,
      "anthropic/claude-opus",
      "anthropic/claude-sonnet-4.6",
      "anthropic/claude-sonnet",
      // Fable suspended by US government directive (2026-06-13)
      "anthropic/claude-fable",
    ],
    llmapi: ["claude-opus-4-8", "claude-opus", "claude-sonnet-4-6"],
    google: ["gemini-3-pro"],
  };

/**
 * Preferred image generation models per provider.
 * Falls back to first model with "image" capability.
 */
export const IMAGE_MODEL_PREFERENCES: Partial<Record<ProviderId, string[]>> = {
  // Real, current OpenRouter ids. The previous pair (openai/gpt-image-1,
  // google/gemini-2.0-flash-image) were BOTH retired from the catalog, so
  // neither the exact nor the substring pass could ever match and the slot fell
  // through to the capability predicate below — which picks openrouter/auto,
  // the auto-router. That advertises every modality, then resolves an image
  // request to whatever text model it likes ("No endpoints available for any
  // resolved phaser models: z-ai/glm-5.2"). Keep this list ahead of the
  // catalog, newest first.
  openrouter: [
    "google/gemini-3-pro-image",
    "openai/gpt-5-image",
    "google/gemini-2.5-flash-image",
  ],
  deco: [
    "google/gemini-3-pro-image",
    "openai/gpt-5-image",
    "google/gemini-2.5-flash-image",
  ],
  llmapi: ["gemini-2.5-flash-image", "gpt-image-1"],
  google: ["gemini-2.0-flash-image"],
};

/**
 * Preferred quick web-search models per provider — fast, streaming search
 * (e.g. Perplexity Sonar). This is the curated default *pick*; the broader
 * `isQuickSearchModel` predicate is what governs which models are *available*
 * in the slot (so non-Perplexity search models still show up). Deliberately
 * excludes deep-research models: pinning a deep/async model here would make
 * every quick search launch a slow research job.
 */
export const WEB_SEARCH_MODEL_PREFERENCES: Partial<
  Record<ProviderId, string[]>
> = {
  openrouter: ["perplexity/sonar", "perplexity/sonar-pro"],
  deco: ["perplexity/sonar", "perplexity/sonar-pro"],
};

/**
 * Preferred deep-research models per provider — slow, multi-source reports
 * (e.g. Perplexity deep-research, Gemini Deep Research async). Falls back to
 * the first model whose id includes "deepresearch" or whose catalog entry
 * advertises `asyncResearch`.
 */
export const DEEP_RESEARCH_MODEL_PREFERENCES: Partial<
  Record<ProviderId, string[]>
> = {
  openrouter: ["perplexity/deep-research", "perplexity/sonar-pro"],
  deco: ["perplexity/deep-research", "perplexity/sonar-pro"],
};

function normalizeModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** True when a model id reads as a deep-research model (substring match). */
export function isDeepResearchModelId(modelId: string): boolean {
  return normalizeModelId(modelId).includes("deepresearch");
}

/**
 * Quick web-search model id markers. Broader than Perplexity Sonar so a
 * non-Perplexity search model still lands in the quick `web_search` slot:
 *   - "sonar"         — Perplexity Sonar family
 *   - "searchpreview" — OpenAI `gpt-4o(-mini)-search-preview`
 *   - "online"        — OpenRouter `:online` variants
 * Bare "search" is intentionally avoided — it is a substring of "research".
 */
const QUICK_SEARCH_MODEL_ID_MARKERS = ["sonar", "searchpreview", "online"];

/** True when a model id reads as a quick web-search model. Deep-research ids
 *  are excluded so a deep model never classifies as quick. */
export function isQuickSearchModelId(modelId: string): boolean {
  const n = normalizeModelId(modelId);
  if (n.includes("deepresearch")) return false;
  return QUICK_SEARCH_MODEL_ID_MARKERS.some((marker) => n.includes(marker));
}

/** Quick web-search models: search-capable but NOT async-only. An async model
 *  must go to the `deep_research` slot — pinning it to `web_search` would make
 *  a quick lookup launch a slow research job. The id heuristic is a secondary
 *  signal; `asyncResearch` is the load-bearing exclusion. */
export function isQuickSearchModel(m: {
  modelId: string;
  asyncResearch?: boolean;
}): boolean {
  return m.asyncResearch !== true && isQuickSearchModelId(m.modelId);
}

/** Deep-research models: async-research models, ids that read "deep research",
 *  or a quick-search model as a capable fallback (e.g. sonar-pro). */
export function isDeepResearchModel(m: {
  modelId: string;
  asyncResearch?: boolean;
}): boolean {
  return (
    m.asyncResearch === true ||
    isDeepResearchModelId(m.modelId) ||
    isQuickSearchModelId(m.modelId)
  );
}

export interface SimpleModeModelSlot {
  keyId: string;
  modelId: string;
  title?: string;
}

export interface SimpleModeDefaults {
  chat: {
    fast: SimpleModeModelSlot | null;
    smart: SimpleModeModelSlot | null;
    thinking: SimpleModeModelSlot | null;
  };
  image: SimpleModeModelSlot | null;
  /** Quick web search (Sonar). */
  webSearch: SimpleModeModelSlot | null;
  /** Deep research (deep-research / async). */
  deepResearch: SimpleModeModelSlot | null;
}

function resolveSlot(
  models: AiProviderModel[],
  keyId: string,
  preferences: string[],
  fallback?: (m: AiProviderModel) => boolean,
): SimpleModeModelSlot | null {
  for (const candidate of preferences) {
    const exact = models.find((m) => m.modelId === candidate);
    if (exact) return { keyId, modelId: exact.modelId, title: exact.title };
  }
  for (const candidate of preferences) {
    const partial = models.find((m) => m.modelId.includes(candidate));
    if (partial)
      return { keyId, modelId: partial.modelId, title: partial.title };
  }
  if (fallback) {
    const found = models.find(fallback);
    if (found) return { keyId, modelId: found.modelId, title: found.title };
  }
  return null;
}

/**
 * Compute sensible Simple Mode defaults from the currently-connected keys and
 * their available models. Each slot picks the best candidate per the tier
 * preference lists, falling back to capability-based detection for image/web.
 *
 * @param keys       The org's connected AI provider keys.
 * @param modelsByKeyId  Map of keyId → available model list.
 */
export function pickSimpleModeDefaults(
  keys: AiProviderKey[],
  modelsByKeyId: Record<string, AiProviderModel[]>,
): SimpleModeDefaults {
  const result: SimpleModeDefaults = {
    chat: { fast: null, smart: null, thinking: null },
    image: null,
    webSearch: null,
    deepResearch: null,
  };

  for (const key of keys) {
    const models = (modelsByKeyId[key.id] ?? []).filter(
      (m) => !isDecisionModel(m),
    );
    const providerId = key.providerId as ProviderId;

    if (!result.chat.fast) {
      result.chat.fast = resolveSlot(
        models,
        key.id,
        FAST_MODEL_PREFERENCES[providerId] ?? [],
      );
    }
    if (!result.chat.smart) {
      result.chat.smart = resolveSlot(
        models,
        key.id,
        SMART_MODEL_PREFERENCES[providerId] ?? [],
      );
    }
    if (!result.chat.thinking) {
      result.chat.thinking = resolveSlot(
        models,
        key.id,
        THINKING_MODEL_PREFERENCES[providerId] ?? [],
      );
    }
    if (!result.image) {
      result.image = resolveSlot(
        models,
        key.id,
        IMAGE_MODEL_PREFERENCES[providerId] ?? [],
        // ponytail: the auto-router is excluded, not special-cased further.
        // openrouter/auto{,-beta} advertises EVERY modality including image, so
        // it always wins a bare capability scan — and then resolves the call to
        // an arbitrary text model that has no image endpoint. Anything else
        // claiming image output is a genuine generator.
        (m) =>
          m.capabilities?.includes("image") === true &&
          !m.modelId.startsWith("openrouter/auto"),
      );
    }
    if (!result.webSearch) {
      result.webSearch = resolveSlot(
        models,
        key.id,
        WEB_SEARCH_MODEL_PREFERENCES[providerId] ?? [],
        isQuickSearchModel,
      );
    }
    if (!result.deepResearch) {
      result.deepResearch = resolveSlot(
        models,
        key.id,
        DEEP_RESEARCH_MODEL_PREFERENCES[providerId] ?? [],
        isDeepResearchModel,
      );
    }
  }

  return result;
}

/**
 * The default pick for one tier. `resolveTier` and the web both read it, so a
 * page showing what an unset slot resolves to cannot name another model.
 */
export function simpleModeDefaultSlot(
  defaults: SimpleModeDefaults,
  tier: SimpleModeTier,
): SimpleModeModelSlot | null {
  switch (tier) {
    case "fast":
      return defaults.chat.fast;
    case "smart":
      return defaults.chat.smart;
    case "thinking":
      return defaults.chat.thinking;
    case "image":
      return defaults.image;
    case "web_search":
      return defaults.webSearch;
    case "deep_research":
      return defaults.deepResearch;
  }
}

/**
 * Select the best default model from a loaded list for a given provider.
 *
 * Resolution order:
 *   1. Exact `modelId` match — walk candidates in priority order.
 *   2. Substring match — walk candidates in priority order, return the first
 *      model whose `modelId` contains the candidate string.
 *   3. First model in the list.
 *   4. `null` if the list is empty.
 *
 * @param models      Full model list returned by the provider for this key.
 * @param providerId  The provider that owns the key.
 * @param keyId       Credential key ID to attach — mirrors what
 *                    `handleModelSelect` does on explicit user selection.
 */
export function selectDefaultModel(
  models: AiProviderModel[],
  providerId: ProviderId,
  keyId?: string,
): AiProviderModel | null {
  models = models.filter(isChatModel);
  if (models.length === 0) return null;

  const candidates = DEFAULT_MODEL_PREFERENCES[providerId] ?? [];

  const withKey = (model: AiProviderModel): AiProviderModel =>
    keyId !== undefined ? { ...model, keyId } : model;

  for (const candidate of candidates) {
    const exact = models.find((m) => m.modelId === candidate);
    if (exact) return withKey(exact);
  }

  for (const candidate of candidates) {
    const partial = models.find((m) => m.modelId.includes(candidate));
    if (partial) return withKey(partial);
  }

  return withKey(models[0] as AiProviderModel);
}
