import { describe, expect, it } from "bun:test";
import {
  INHERITED_KEY_METADATA_FIELDS,
  inheritedKeyMetadata,
} from "./key-metadata";

describe("inheritedKeyMetadata", () => {
  it("covers a channels share key's scope", () => {
    expect(INHERITED_KEY_METADATA_FIELDS).toContain("channelsScope");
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
