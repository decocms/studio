import { describe, expect, it } from "bun:test";
import { pickerCurrent } from "./branch-picker-current";
import type { CmsDraft, ProjectDraft } from "./use-project-drafts";

const draft: ProjectDraft = {
  branch: "main",
  name: "Summer",
  color: "blue",
  runtime: null,
  preview: null,
  createdBy: "u",
  createdAt: "2026-01-01T00:00:00Z",
};
const cmsDraft: CmsDraft = {
  name: "cli-promotion",
  color: "orange",
  via: "cli",
  createdBy: "u",
  createdAt: "2026-11-10T05:07:16.461Z",
};
const none = { draft: null, cmsDraft: null };

describe("pickerCurrent", () => {
  it("v7: the base branch is Production", () => {
    expect(
      pickerCurrent({ value: "main", baseBranch: "main", found: none }),
    ).toEqual({ isBase: true, current: null, cmsDraft: null, unlisted: false });
  });

  it("hosted v8: the base branch holds the draft, shown as a draft entry", () => {
    expect(
      pickerCurrent({
        value: "main",
        baseBranch: "main",
        baseIsDraft: true,
        found: none,
      }),
    ).toEqual({ isBase: false, current: null, cmsDraft: null, unlisted: true });
  });

  it("hosted v8: a named base draft shows its name", () => {
    expect(
      pickerCurrent({
        value: "main",
        baseBranch: "main",
        baseIsDraft: true,
        found: { draft, cmsDraft: null },
      }),
    ).toEqual({
      isBase: false,
      current: draft,
      cmsDraft: null,
      unlisted: false,
    });
  });

  it("a draft branch is the same either way", () => {
    for (const baseIsDraft of [false, true]) {
      expect(
        pickerCurrent({
          value: "ana-1",
          baseBranch: "main",
          baseIsDraft,
          found: none,
        }),
      ).toMatchObject({ isBase: false, unlisted: true });
    }
  });

  it("is not called unlisted before it is looked up", () => {
    expect(
      pickerCurrent({ value: "ana-1", baseBranch: "main", found: undefined }),
    ).toEqual({
      isBase: false,
      current: null,
      cmsDraft: null,
      unlisted: false,
    });
  });

  it("hosted v8: a CLI draft nobody named shows by its own name", () => {
    expect(
      pickerCurrent({
        value: "cli-promotion",
        baseBranch: "main",
        baseIsDraft: true,
        found: { draft: null, cmsDraft },
      }),
    ).toEqual({ isBase: false, current: null, cmsDraft, unlisted: false });
  });

  it("a named draft wins over a CMS draft of the same name", () => {
    expect(
      pickerCurrent({
        value: "cli-promotion",
        baseBranch: "main",
        found: { draft, cmsDraft },
      }),
    ).toMatchObject({ current: draft, cmsDraft: null });
  });
});
