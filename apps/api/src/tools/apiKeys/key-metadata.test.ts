import { describe, expect, it } from "bun:test";
import {
  childKeyUnder,
  INHERITED_KEY_METADATA_FIELDS,
  inheritedKeyMetadata,
} from "./key-metadata";

describe("inheritedKeyMetadata", () => {
  it("covers a channels share key's scope and a run's conversation scope", () => {
    expect(INHERITED_KEY_METADATA_FIELDS).toContain("channelsScope");
    expect(INHERITED_KEY_METADATA_FIELDS).toContain("runScope");
  });

  it("keeps only the narrowing fields the parent holds", () => {
    const channelsScope = { labelValueIds: ["chlv_example"] };
    expect(
      inheritedKeyMetadata({
        channelsScope,
        runMetadata: { run: "x" },
        organization: { id: "org_example" },
      }),
    ).toEqual({ channelsScope });
    expect(inheritedKeyMetadata({ runMetadata: { run: "x" } })).toEqual({});
    expect(inheritedKeyMetadata(undefined)).toEqual({});
  });
});

describe("childKeyUnder", () => {
  const NOW = Date.parse("2026-01-01T00:00:00Z");
  const child = {
    permissions: { self: ["TASK_BOARD_LIST", "ORGANIZATION_DELETE"] },
    expiresIn: 3600,
  };

  it("returns the child as asked when no key is the parent", () => {
    expect(childKeyUnder(null, child, NOW)).toEqual({ ...child, metadata: {} });
  });

  it("cuts the child to the parent's allowlist and carries its narrowing", () => {
    const runScope = "signed.run.scope";
    const channelsScope = { labelValueIds: ["chlv_example"] };
    expect(
      childKeyUnder(
        {
          permissions: { self: ["TASK_BOARD_LIST"] },
          metadata: {
            runScope,
            channelsScope,
            organization: { id: "org_example" },
          },
        },
        child,
        NOW,
      ),
    ).toEqual({
      permissions: { self: ["TASK_BOARD_LIST"] },
      expiresIn: 3600,
      metadata: { runScope, channelsScope },
    });
  });

  it("never outlives the parent", () => {
    const parent = {
      permissions: { self: ["*"] },
      expiresAt: new Date(NOW + 20 * 60_000),
    };
    expect(childKeyUnder(parent, child, NOW)).toMatchObject({
      expiresIn: 20 * 60 - 1,
    });
  });

  it("is refused when the parent allows none of it", () => {
    expect(
      childKeyUnder({ permissions: { conn_a: ["*"] } }, child, NOW),
    ).toEqual({ refused: expect.any(String) });
    expect(childKeyUnder({ permissions: {} }, child, NOW)).toEqual({
      refused: expect.any(String),
    });
  });

  it("is refused when the parent has expired or is about to", () => {
    for (const msLeft of [-1, 0, 60_000]) {
      expect(
        childKeyUnder(
          {
            permissions: { self: ["*"] },
            expiresAt: new Date(NOW + msLeft),
          },
          child,
          NOW,
        ),
      ).toEqual({ refused: expect.any(String) });
    }
  });
});
