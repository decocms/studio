import { describe, expect, it } from "bun:test";
import type { Permission } from "../storage/types";
import {
  isOrgHeldKey,
  ORG_CONNECTION_KEY_PURPOSE,
  refuseOrgConnectionPurpose,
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

describe("refuseOrgConnectionPurpose", () => {
  it("refuses only the reserved purpose", () => {
    expect(() =>
      refuseOrgConnectionPurpose({ purpose: ORG_CONNECTION_KEY_PURPOSE }),
    ).toThrow("reserved");
    expect(() => refuseOrgConnectionPurpose({ purpose: "ci" })).not.toThrow();
    expect(() => refuseOrgConnectionPurpose(undefined)).not.toThrow();
  });
});
