import { createOpenAI } from "@ai-sdk/openai";
import { createNoRedirectFetch } from "../../mcp-clients/url-security";
import {
  createGuardedProviderFetch,
  guardProviderBaseUrl,
} from "../base-url-guard";
import type { StudioProvider, ProviderAdapter, ModelInfo } from "../types";
import {
  fetchWithTransientRetry,
  parseJsonResponse,
  throwResponseError,
} from "./fetch-transient-retry";

const LIST_MODELS_LABEL = "OpenAI-compatible listModels";

function fetchModelsWithRetry(
  baseUrl: string,
  headers: Record<string, string>,
): Promise<Response> {
  return fetchWithTransientRetry(
    LIST_MODELS_LABEL,
    `${baseUrl}/models`,
    { headers, signal: AbortSignal.timeout(15_000) },
    createNoRedirectFetch(),
  );
}

function parseCredential(raw: string): { baseUrl: string; apiKey: string } {
  let parsed: { baseUrl?: unknown; apiKey?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid OpenAI-compatible credential: malformed JSON");
  }
  if (!parsed.baseUrl || typeof parsed.baseUrl !== "string") {
    throw new Error(
      "Invalid OpenAI-compatible credential: missing baseUrl field",
    );
  }
  // Normalize: strip trailing slashes, ensure /v1 suffix.
  // The AI SDK appends /chat/completions directly to the baseURL,
  // so it must end with /v1 for standard OpenAI-compatible servers.
  let url = parsed.baseUrl.replace(/\/+$/, "");
  if (!url.endsWith("/v1")) url += "/v1";
  return {
    baseUrl: url,
    apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
  };
}

/** Rejects a credential whose baseUrl Studio must not fetch, before it is stored. */
export async function validateOpenAICompatibleCredential(
  rawCredential: string,
): Promise<void> {
  const { baseUrl } = parseCredential(rawCredential);
  const blocked = await guardProviderBaseUrl(baseUrl);
  if (blocked) throw new Error(blocked);
}

const OPENAI_LOGO =
  "https://assets.decocache.com/decocms/d138aa7e-5b8c-4821-9e64-6aff40df2cdc/ChatGPT_logo.svg";

export const openaiCompatibleAdapter: ProviderAdapter = {
  info: {
    id: "openai-compatible",
    name: "OpenAI Compatible",
    description: "Custom OpenAI-compatible endpoint",
    logo: OPENAI_LOGO,
  },

  supportedMethods: ["api-key"],

  create(rawCredential): StudioProvider {
    const { baseUrl, apiKey } = parseCredential(rawCredential);

    const openai = createOpenAI({
      baseURL: baseUrl,
      apiKey: apiKey || "not-needed",
      name: "openai-compatible",
      fetch: createGuardedProviderFetch(),
    });

    // Wrap so that languageModel() uses the chat completions API
    // (/v1/chat/completions) instead of the OpenAI Responses API (/responses)
    // which most compatible servers don't support.
    const aiSdk: typeof openai = Object.assign(
      (...args: Parameters<typeof openai>) => openai.chat(...args),
      openai,
      { languageModel: openai.chat },
    );

    return {
      info: this.info,
      aiSdk,

      async listModels(): Promise<ModelInfo[]> {
        const headers: Record<string, string> = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const blocked = await guardProviderBaseUrl(baseUrl);
        if (blocked) throw new Error(blocked);

        let body: { data: Array<{ id: string; owned_by?: string }> };
        try {
          const res = await fetchModelsWithRetry(baseUrl, headers);
          if (!res.ok) await throwResponseError(LIST_MODELS_LABEL, res);
          body = await parseJsonResponse(LIST_MODELS_LABEL, res);
        } catch (err) {
          // The endpoint is caller-chosen: echoing its status, body or socket
          // error would turn this tool into a network probe. Keep detail in logs.
          console.warn(`[${LIST_MODELS_LABEL}]`, err);
          throw new Error(
            "Could not list models from the OpenAI-compatible endpoint. Check its base URL and API key.",
          );
        }
        // Skip a catalog entry missing its id instead of crashing the whole call.
        return body.data
          .filter(
            (m): m is { id: string; owned_by?: string } =>
              typeof m.id === "string" && m.id.length > 0,
          )
          .map((m) => ({
            providerId: "openai-compatible",
            modelId: m.id,
            title: m.id,
            description: m.owned_by ? `Owned by ${m.owned_by}` : null,
            logo: null,
            capabilities: [],
            limits: null,
            costs: null,
          }));
      },
    };
  },
};
