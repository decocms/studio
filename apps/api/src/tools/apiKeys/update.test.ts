import { expect, it } from "bun:test";
// Load the tool registry first, as in create.test.ts.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import { API_KEY_UPDATE } from "./update";

const organization = { id: "org_1", slug: "org-1" };

/** Updates a key stored with `stored`; answers the metadata it then has. */
async function updated(
  stored: Record<string, unknown>,
  metadata: Record<string, unknown>,
) {
  let saved: unknown;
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
        update: async (data: { metadata: unknown }) => {
          saved = data.metadata;
          return {
            id: "key_1",
            name: "k",
            referenceId: "user_1",
            permissions: {},
            expiresAt: null,
            createdAt: new Date(),
          };
        },
      },
    },
  } as unknown as StudioContext;
  await API_KEY_UPDATE.handler({ keyId: "key_1", metadata }, ctx);
  return saved;
}

it("keeps what marks a key as the organization's, and refuses to add it", async () => {
  const purpose = "default-org-connections";
  const channelsScope = { labelValueIds: ["chlv_x"] };
  expect(await updated({ purpose }, { note: "x" })).toEqual({
    note: "x",
    purpose,
    organization,
  });
  expect(await updated({ channelsScope }, {})).toEqual({
    channelsScope,
    organization,
  });
  await expect(updated({}, { channelsScope })).rejects.toThrow("Only Studio");
  await expect(updated({}, { purpose })).rejects.toThrow("Only Studio");
});
