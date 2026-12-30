import { describe, expect, it } from "bun:test";
import { MockImageModelV4 } from "ai/test";
import {
  parseStudioStorageKey,
  toStudioStorageUri,
} from "@/harnesses/lib/decopilot/studio-storage-uri";
import { GENERATE_IMAGE } from "./generate-image";
import { chatToolContext } from "./test-helpers";

const PNG_BYTES = Buffer.from("png-bytes");
const PNG_BASE64 = PNG_BYTES.toString("base64");

function contextWithImageModel(
  calls: string[],
  requests: unknown[] = [],
  overrides: Record<string, unknown> = {},
) {
  return chatToolContext({
    ...overrides,
    aiProviders: {
      listModels: async () => [],
      activate: async (credentialId: string) => ({
        info: { id: "openrouter" },
        aiSdk: {
          imageModel: (modelId: string) => {
            calls.push(`${credentialId}/${modelId}`);
            return new MockImageModelV4({
              doGenerate: async (options) => {
                requests.push(options);
                return {
                  images: [PNG_BASE64],
                  warnings: [],
                  response: { timestamp: new Date(), modelId, headers: {} },
                };
              },
            });
          },
        },
      }),
    },
  });
}

describe("generate_image", () => {
  it("generates on the org's image tier and stores the image", async () => {
    const calls: string[] = [];
    const ctx = contextWithImageModel(calls);
    const result = await GENERATE_IMAGE.handler({ prompt: "a red fox" }, ctx);

    expect(calls).toEqual(["key_1/image-model"]);
    expect(result.model).toBe("image-model");
    expect(result.images).toHaveLength(1);
    const key = parseStudioStorageKey(result.images[0]!.uri);
    expect(key).toStartWith("generated-images/");
  });

  it("puts a sandbox run's image in the run's output folder", async () => {
    const writes: Array<{ volume: string; path: string; threadId?: string }> =
      [];
    const ctx = contextWithImageModel([]);
    const result = await GENERATE_IMAGE.handler({ prompt: "a red fox" }, {
      ...ctx,
      auth: { ...ctx.auth, boundThreadId: "thrd_1" },
      orgFs: {
        write: async (
          volume: string,
          path: string,
          _bytes: Uint8Array,
          opts: { threadId?: string },
        ) => {
          writes.push({ volume, path, threadId: opts.threadId });
        },
      },
    } as unknown as typeof ctx);

    const name = writes[0]!.path.split("/")[1]!;
    expect(writes).toEqual([
      { volume: "outputs", path: `thrd_1/${name}`, threadId: "thrd_1" },
    ]);
    expect(parseStudioStorageKey(result.images[0]!.uri)).toBe(
      `_fs/outputs/thrd_1/${name}`,
    );
    expect(result.images[0]!.path).toBe(`/app/org/output/${name}`);
  });

  it("runs the requested model, size and OpenAI options on the OpenRouter key", async () => {
    const calls: string[] = [];
    const requests: unknown[] = [];
    const keys = [
      { id: "key_deco", providerId: "deco" },
      { id: "key_or", providerId: "openrouter" },
    ];
    const ctx = contextWithImageModel(calls, requests, {
      storage: { aiProviderKeys: { list: async () => keys } },
    });
    const result = await GENERATE_IMAGE.handler(
      {
        prompt: "a red fox",
        provider: "openrouter",
        model: "openai/gpt-image",
        size: "1536x1920",
        aspectRatio: "1:1",
        quality: "high",
        moderation: "low",
      },
      ctx,
    );

    expect(calls).toEqual(["key_or/openai/gpt-image"]);
    expect(result.model).toBe("openai/gpt-image");
    expect(requests[0]).toMatchObject({
      size: "1536x1920",
      aspectRatio: undefined,
      providerOptions: {
        openrouter: {
          quality: "high",
          provider: { options: { openai: { moderation: "low" } } },
        },
      },
    });
  });

  it("refuses a reference image on a private address", async () => {
    const ctx = contextWithImageModel([]);
    await expect(
      GENERATE_IMAGE.handler(
        {
          prompt: "like this",
          referenceImages: [{ uri: "https://169.254.169.254/latest" }],
        },
        ctx,
      ),
    ).rejects.toThrow(/private network/);
  });

  it("uses reference images of the caller, the organization and the chat", async () => {
    const requests: unknown[] = [];
    const ctx = contextWithImageModel([], requests);
    const keys = [
      "_fs/home/users/user_1/photo.png",
      "_fs/home/brand/logo.png",
      "generated-images/photo.png",
    ];
    for (const key of keys) await ctx.objectStorage!.put(key, PNG_BYTES);
    const result = await GENERATE_IMAGE.handler(
      {
        prompt: "like these",
        referenceImages: keys.map((key) => ({ uri: toStudioStorageUri(key) })),
      },
      ctx,
    );

    expect(result.usedReferenceImages).toBe(3);
    expect((requests[0] as { files: unknown[] }).files).toHaveLength(3);
  });

  it("refuses a reference image in another member's folder, stored or not", async () => {
    const calls: string[] = [];
    const ctx = contextWithImageModel(calls);
    await ctx.objectStorage!.put("_fs/home/users/user_2/photo.png", PNG_BYTES);
    for (const name of ["photo.png", "missing.png"]) {
      const uri = toStudioStorageUri(`_fs/home/users/user_2/${name}`);
      await expect(
        GENERATE_IMAGE.handler(
          { prompt: "like this", referenceImages: [{ uri }] },
          ctx,
        ),
      ).rejects.toThrow("Image 1 is in another member's folder");
    }
    expect(calls).toEqual([]);
  });

  it("fails before generating when there is no object storage", async () => {
    const calls: string[] = [];
    const ctx = contextWithImageModel(calls);
    await expect(
      GENERATE_IMAGE.handler(
        { prompt: "a red fox" },
        { ...ctx, objectStorage: null },
      ),
    ).rejects.toThrow(/Object storage is unavailable/);
    expect(calls).toEqual([]);
  });
});
