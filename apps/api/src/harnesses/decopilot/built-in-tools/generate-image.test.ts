import { describe, expect, test } from "bun:test";
import { MockImageModelV4 } from "ai/test";
import { chatToolContext } from "@/tools/chat/test-helpers";
import { createGenerateImageTool } from "./generate-image";
import { getBuiltInTools } from "./index";

const writer = { write: () => {} } as never;
const objectStorage = {
  put: async () => ({ key: "k" }),
  presignedGetUrl: async (k: string) => `https://s.example/${k}`,
} as never;
const provider = { aiSdk: { imageModel: () => ({}) as never } } as never;

describe("createGenerateImageTool", () => {
  test("builds a tool from objectStorage hook (no ctx)", () => {
    const tool = createGenerateImageTool(writer, {
      provider,
      imageModelInfo: { id: "image-model-1" },
      objectStorage,
      allowHttpExternalUrls: false,
    });
    expect(tool).toBeDefined();
    expect(typeof tool.execute).toBe("function");
  });
});

describe("generate_image in a hosted run", () => {
  /** The run's `generate_image`, with what it generated and what it enqueued. */
  async function hostedRun() {
    const generated: unknown[] = [];
    const enqueued: unknown[] = [];
    const ctx = chatToolContext();
    for (const user of ["user_1", "user_2"]) {
      await ctx.objectStorage!.put(
        `_fs/home/users/${user}/photo.png`,
        Buffer.from("png-bytes"),
      );
    }
    const imageModel = new MockImageModelV4({
      doGenerate: async (options) => {
        generated.push(options.files?.length);
        return {
          images: [Buffer.from("png-bytes").toString("base64")],
          warnings: [],
          response: { timestamp: new Date(), modelId: "m", headers: {} },
        };
      },
    });
    const { generate_image } = await getBuiltInTools(
      writer,
      {
        provider: null,
        imageProvider: { aiSdk: { imageModel: () => imageModel } } as never,
        webSearchProvider: null,
        deepResearchProvider: null,
        organization: { id: "org_1" } as never,
        models: { image: { id: "image-model" } } as never,
        toolOutputMap: new Map(),
        pendingImages: [],
        passthroughClient: {} as never,
        taskId: "thrd_1",
        agentId: "vmcp_1",
        backgroundDispatcher: {
          start: async ({ input }) => {
            enqueued.push(input);
            return { jobId: "job_1" };
          },
        },
      },
      ctx,
    );
    const call = async (key: string, background: boolean) =>
      generate_image.execute!(
        {
          prompt: "like this",
          referenceImages: [{ uri: `studio-storage://${key}` }],
          background,
        } as never,
        { toolCallId: "call_1", messages: [] } as never,
      );
    return { call, generated, enqueued };
  }

  test("runs with the caller's own image, inline and in the background", async () => {
    const { call, generated, enqueued } = await hostedRun();
    const key = "_fs/home/users/user_1/photo.png";
    expect(await call(key, false)).toMatchObject({ usedReferenceImages: 1 });
    expect(await call(key, true)).toMatchObject({ jobId: "job_1" });
    expect(generated).toEqual([1]);
    expect(enqueued).toEqual([
      {
        prompt: "like this",
        referenceImages: [{ uri: `studio-storage://${key}` }],
      },
    ]);
  });

  test("refuses an image in another member's folder before it runs or enqueues", async () => {
    const { call, generated, enqueued } = await hostedRun();
    for (const background of [false, true]) {
      await expect(
        call("_fs/home/users/user_2/photo.png", background),
      ).rejects.toThrow("Image 1 is in another member's folder");
    }
    expect(generated).toEqual([]);
    expect(enqueued).toEqual([]);
  });
});
