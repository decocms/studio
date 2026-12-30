import { describe, expect, it } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { API_KEY_UPDATE } from "./update";

const organization = { id: "org_1", slug: "org-1", name: "Org 1" };

/** Runs the tool on a key that stores `stored`; returns the metadata it saves. */
async function savedMetadata(
  stored: Record<string, unknown>,
  input: { name?: string; metadata?: Record<string, unknown> },
) {
  const saved: unknown[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization,
    access: { check: async () => {}, canGrant: async () => true },
    boundAuth: {
      apiKey: {
        get: async () => ({
          id: "key_1",
          metadata: { ...stored, organization },
        }),
        update: async (data: { name?: string; metadata?: unknown }) => {
          // As Better Auth stores it: a field set to undefined is left out.
          saved.push(JSON.parse(JSON.stringify(data.metadata)));
          return {
            id: "key_1",
            name: data.name,
            referenceId: "user_1",
            permissions: {},
            expiresAt: null,
            createdAt: new Date(),
          };
        },
      },
    },
  } as unknown as StudioContext;
  await API_KEY_UPDATE.handler({ keyId: "key_1", ...input }, ctx);
  expect(saved).toHaveLength(1);
  return saved[0];
}

describe("API_KEY_UPDATE on a run's key", () => {
  const run = {
    threadGrant: "grant_stored",
    runMetadata: { taskBoardItemId: "item_stored" },
  };
  const others = {
    threadGrant: "grant_other",
    runMetadata: { taskBoardItemId: "item_other" },
  };

  it("keeps its thread and run on a rename", async () => {
    expect(await savedMetadata(run, { name: "renamed" })).toStrictEqual({
      ...run,
      organization,
    });
  });

  it("keeps the stored thread and run over the caller's", async () => {
    expect(
      await savedMetadata(run, { metadata: { note: "x", ...others } }),
    ).toStrictEqual({ note: "x", ...run, organization });
  });

  it("gives neither to a key that has none", async () => {
    expect(
      await savedMetadata({}, { metadata: { note: "x", ...others } }),
    ).toStrictEqual({ note: "x", organization });
  });
});
