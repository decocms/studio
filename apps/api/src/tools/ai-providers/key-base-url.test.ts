import { describe, expect, it, mock } from "bun:test";
import { BLOCKED_PROVIDER_BASE_URL } from "../../ai-providers/base-url-guard";
import { AI_PROVIDER_KEY_CREATE } from "./key-create";
import { AI_PROVIDER_KEY_UPDATE } from "./key-update";

const KEY_INFO = {
  id: "aik_1",
  providerId: "openai-compatible",
  label: "Custom",
  presetId: null,
  createdAt: new Date(0).toISOString(),
};

function makeCtx() {
  const create = mock(async () => KEY_INFO);
  const updateKey = mock(async () => KEY_INFO);
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: "org_1" },
    access: { check: mock(async () => {}) },
    storage: {
      aiProviderKeys: {
        create,
        updateKey,
        findById: mock(async () => KEY_INFO),
      },
    },
  } as unknown as Parameters<typeof AI_PROVIDER_KEY_CREATE.handler>[1];
  return { ctx, create, updateKey };
}

const credential = (baseUrl: string) =>
  JSON.stringify({ baseUrl, apiKey: "k" });

describe("openai-compatible key baseUrl validation", () => {
  it("refuses to store a key that points at the metadata endpoint", async () => {
    const { ctx, create } = makeCtx();

    await expect(
      AI_PROVIDER_KEY_CREATE.handler(
        {
          providerId: "openai-compatible",
          label: "Custom",
          apiKey: credential("http://169.254.169.254/latest"),
        },
        ctx,
      ),
    ).rejects.toThrow(BLOCKED_PROVIDER_BASE_URL);
    expect(create).not.toHaveBeenCalled();
  });

  it("stores a key with a public baseUrl", async () => {
    const { ctx, create } = makeCtx();

    await AI_PROVIDER_KEY_CREATE.handler(
      {
        providerId: "openai-compatible",
        label: "Custom",
        apiKey: credential("https://203.0.113.10/v1"),
      },
      ctx,
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses to rotate a key to a loopback baseUrl", async () => {
    const { ctx, updateKey } = makeCtx();

    await expect(
      AI_PROVIDER_KEY_UPDATE.handler(
        { keyId: "aik_1", apiKey: credential("http://127.0.0.1:8080") },
        ctx,
      ),
    ).rejects.toThrow(BLOCKED_PROVIDER_BASE_URL);
    expect(updateKey).not.toHaveBeenCalled();
  });

  it("allows a label-only update without re-validating", async () => {
    const { ctx, updateKey } = makeCtx();

    await AI_PROVIDER_KEY_UPDATE.handler({ keyId: "aik_1", label: "New" }, ctx);
    expect(updateKey).toHaveBeenCalledTimes(1);
  });
});
