import { describe, expect, it } from "bun:test";
// Load the tool registry first: create reaches it through its imports, and
// importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import { API_KEY_CREATE } from "./create";

const DAY = 86_400;

function contextRecordingCreate() {
  const calls: { expiresIn?: number }[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: "org_1", slug: "org-1" },
    access: { check: async () => {}, canGrant: async () => true },
    boundAuth: {
      apiKey: {
        create: async (data: { name: string; expiresIn?: number }) => {
          calls.push({ expiresIn: data.expiresIn });
          return {
            id: "key_1",
            name: data.name,
            key: "secret",
            permissions: {},
            expiresAt: data.expiresIn
              ? new Date(Date.now() + data.expiresIn * 1000)
              : null,
            createdAt: new Date(),
          };
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, calls };
}

const create = (ctx: StudioContext, expiresIn?: number | null) =>
  API_KEY_CREATE.handler(
    {
      name: "k",
      permissions: { self: ["ORGANIZATION_GET"] },
      ...(expiresIn !== undefined ? { expiresIn } : {}),
    },
    ctx,
  );

describe("API_KEY_CREATE expiry", () => {
  it("expires in 90 days when expiresIn is omitted", async () => {
    const { ctx, calls } = contextRecordingCreate();
    const result = await create(ctx);
    expect(calls).toEqual([{ expiresIn: 90 * DAY }]);
    expect(result.expiresAt).not.toBeNull();
  });

  it("never expires when expiresIn is null", async () => {
    const { ctx, calls } = contextRecordingCreate();
    const result = await create(ctx, null);
    expect(calls).toEqual([{ expiresIn: undefined }]);
    expect(result.expiresAt).toBeNull();
  });

  it("passes an explicit expiresIn through", async () => {
    const { ctx, calls } = contextRecordingCreate();
    await create(ctx, 7 * DAY);
    expect(calls).toEqual([{ expiresIn: 7 * DAY }]);
  });
});

it("refuses to mark a caller's key as the organization's", async () => {
  const { ctx, calls } = contextRecordingCreate();
  await expect(
    API_KEY_CREATE.handler(
      {
        name: "k",
        permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
        metadata: { channelsScope: { labelValueIds: ["chlv_x"] } },
      },
      ctx,
    ),
  ).rejects.toThrow("Only Studio");
  expect(calls).toEqual([]);
});
