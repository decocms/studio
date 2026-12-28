import { describe, expect, it } from "bun:test";
import type { Permission } from "../storage/types";
import {
  callerKeyMetadata,
  isOrgHeldKey,
  ORG_CONNECTION_KEY_PURPOSE,
} from "./org-held-keys";

const channelsScope = { labelValueIds: ["chlv_x"], visibility: "external" };

describe("isOrgHeldKey", () => {
  it("holds the key of the organization's own connection", () => {
    expect(
      isOrgHeldKey({
        metadata: { purpose: ORG_CONNECTION_KEY_PURPOSE },
        permissions: { self: ["*"] },
      }),
    ).toBe(true);
  });

  it("holds a channel share key", () => {
    expect(
      isOrgHeldKey({
        metadata: { channelsScope },
        permissions: {
          self: [
            "CHANNELS_MESSAGE_LIST",
            "CHANNELS_MESSAGE_FEED",
            "CHANNELS_ACTION_SEND",
          ],
        },
      }),
    ).toBe(true);
  });

  it("leaves a share key that runs anything else to its owner", () => {
    const wider: (Permission | null)[] = [
      { self: ["*"] },
      { self: ["CHANNELS_MESSAGE_LIST", "API_KEY_CREATE"] },
      { self: ["CHANNELS_MESSAGE_LIST"], conn_1: ["*"] },
      { "*": ["*"] },
      null,
    ];
    for (const permissions of wider) {
      expect(isOrgHeldKey({ metadata: { channelsScope }, permissions })).toBe(
        false,
      );
    }
  });

  it("leaves every other key to its owner", () => {
    for (const metadata of [undefined, null, {}, { purpose: "ci" }]) {
      expect(isOrgHeldKey({ metadata, permissions: { self: ["*"] } })).toBe(
        false,
      );
    }
  });
});

describe("callerKeyMetadata", () => {
  const purpose = ORG_CONNECTION_KEY_PURPOSE;

  it("takes a caller's metadata as it is", () => {
    expect(callerKeyMetadata(undefined)).toEqual({});
    expect(callerKeyMetadata({ purpose: "ci" }, { purpose: "old" })).toEqual({
      purpose: "ci",
    });
  });

  it("refuses a mark the stored key doesn't have", () => {
    for (const [input, stored] of [
      [{ purpose }, undefined],
      [{ channelsScope }, undefined],
      [{ channelsScope }, { purpose: "ci" }],
      [{ channelsScope }, { purpose }],
      [{ purpose }, { channelsScope }],
    ]) {
      expect(() => callerKeyMetadata(input, stored)).toThrow("Only Studio");
    }
  });

  it("keeps the stored key's mark, whatever the caller sends", () => {
    expect(callerKeyMetadata({ note: "x" }, { purpose })).toEqual({
      note: "x",
      purpose,
    });
    expect(callerKeyMetadata({ purpose: "ci" }, { purpose })).toEqual({
      purpose,
    });
    expect(
      callerKeyMetadata({ channelsScope: { wider: true } }, { channelsScope }),
    ).toEqual({ channelsScope });
  });
});
