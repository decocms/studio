import { afterEach, describe, expect, test } from "bun:test";
import { BLOCKED_PROVIDER_BASE_URL } from "../base-url-guard";
import {
  openaiCompatibleAdapter,
  validateOpenAICompatibleCredential,
} from "./openai-compatible";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const CREDENTIAL = JSON.stringify({
  // TEST-NET-3 IP literal: public, and vetted without a DNS lookup.
  baseUrl: "https://203.0.113.10/v1",
  apiKey: "secret-key",
});

const GENERIC_ERROR =
  "Could not list models from the OpenAI-compatible endpoint";

const MODELS_BODY = {
  data: [{ id: "llama-3", owned_by: "meta" }],
};

describe("openaiCompatibleAdapter.create", () => {
  test("rejects a malformed stored credential instead of throwing a raw SyntaxError", () => {
    expect(() => openaiCompatibleAdapter.create("not json")).toThrow(
      "Invalid OpenAI-compatible credential: malformed JSON",
    );
  });
});

describe("openaiCompatibleAdapter.listModels", () => {
  test("retries a transient 5xx and succeeds once the endpoint recovers", async () => {
    let calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      if (calls < 3) {
        return new Response("upstream hiccup", { status: 503 });
      }
      return new Response(JSON.stringify(MODELS_BODY), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);
    const models = await provider.listModels?.();

    expect(calls).toBe(3);
    expect(models).toHaveLength(1);
    expect(models?.[0]?.modelId).toBe("llama-3");
  });

  test("does not retry a non-transient 4xx and surfaces it immediately", async () => {
    let calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      return new Response("bad key", { status: 401 });
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);

    await expect(provider.listModels?.()).rejects.toThrow(GENERIC_ERROR);
    expect(calls).toBe(1);
  });

  test("skips a catalog entry missing an id instead of crashing the whole call", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          data: [{ owned_by: "unknown" }, ...MODELS_BODY.data],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);
    const models = await provider.listModels?.();

    expect(models).toHaveLength(1);
    expect(models?.[0]?.modelId).toBe("llama-3");
  });

  test("degrades a malformed 2xx body instead of throwing a raw SyntaxError", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response("not json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);

    const rejection = provider.listModels?.();
    await expect(rejection).rejects.toThrow(GENERIC_ERROR);
    await expect(rejection).rejects.not.toThrow("not json");
  });
});

const credentialFor = (baseUrl: string) =>
  JSON.stringify({ baseUrl, apiKey: "secret-key" });

const PRIVATE_BASE_URLS = [
  "http://169.254.169.254/latest/meta-data",
  "http://127.0.0.1:11434",
  "http://localhost:8080",
  "http://10.0.0.5",
  "http://[::1]:8080",
  "file:///etc/passwd",
];

describe("openai-compatible baseUrl SSRF guard", () => {
  for (const baseUrl of PRIVATE_BASE_URLS) {
    test(`listModels refuses ${baseUrl} without sending a request`, async () => {
      let calls = 0;
      globalThis.fetch = (async (): Promise<Response> => {
        calls++;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      const provider = openaiCompatibleAdapter.create(credentialFor(baseUrl));

      await expect(provider.listModels?.()).rejects.toThrow(
        BLOCKED_PROVIDER_BASE_URL,
      );
      expect(calls).toBe(0);
    });

    test(`credential validation rejects ${baseUrl}`, async () => {
      await expect(
        validateOpenAICompatibleCredential(credentialFor(baseUrl)),
      ).rejects.toThrow(BLOCKED_PROVIDER_BASE_URL);
    });
  }

  test("credential validation accepts a public base URL", async () => {
    await expect(
      validateOpenAICompatibleCredential(CREDENTIAL),
    ).resolves.toBeUndefined();
  });

  test("credential validation rejects malformed JSON", async () => {
    await expect(
      validateOpenAICompatibleCredential("not json"),
    ).rejects.toThrow("malformed JSON");
  });

  test("listModels does not follow a redirect to another address", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      seen.push(`${String(url)} ${init?.redirect}`);
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data" },
      });
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);

    await expect(provider.listModels?.()).rejects.toThrow(GENERIC_ERROR);
    expect(seen.every((s) => s.endsWith(" manual"))).toBe(true);
    expect(seen.some((s) => s.includes("169.254"))).toBe(false);
  });

  test("listModels does not echo connection errors or upstream bodies", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      throw new Error("connect ECONNREFUSED 203.0.113.10:443");
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(CREDENTIAL);
    const rejection = provider.listModels?.();

    await expect(rejection).rejects.toThrow(GENERIC_ERROR);
    await expect(rejection).rejects.not.toThrow("ECONNREFUSED");
  });

  test("chat requests through aiSdk refuse a private base URL", async () => {
    let calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const provider = openaiCompatibleAdapter.create(
      credentialFor("http://169.254.169.254"),
    );
    const model = provider.aiSdk.languageModel("any-model");

    await expect(
      model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toThrow();
    expect(calls).toBe(0);
  });
});
