import { describe, expect, it } from "bun:test";
import { pickerRows } from "./branch-picker-rows";
import type { CmsDraft, DraftPage, ProjectDraft } from "./use-project-drafts";

const draft = (
  branch: string,
  runtime: ProjectDraft["runtime"] = "cms",
): ProjectDraft => ({
  branch,
  name: branch,
  color: "orange",
  runtime,
  preview: null,
  createdBy: null,
  createdAt: "2026-01-01T00:00:00Z",
});
const cms = (name: string): CmsDraft => ({
  name,
  color: "orange",
  via: "cli",
  createdBy: "u",
  createdAt: "2026-01-01T00:00:00Z",
});
const page = (
  drafts: ProjectDraft[],
  nextCursor: string | null = null,
  cmsDrafts: CmsDraft[] = [],
): DraftPage => ({ drafts, cmsDrafts, nextCursor });

/** The rows as names, top first. */
const rows = (
  pages: DraftPage[],
  current?: { draft?: ProjectDraft; cmsDraft?: CmsDraft },
  projectDefault: "cms" | "sandbox" = "cms",
) => {
  const { top, content, cmsDrafts, code } = pickerRows({
    pages,
    current: current && {
      draft: current.draft ?? null,
      cmsDraft: current.cmsDraft ?? null,
    },
    projectDefault,
  });
  return {
    top: top.draft?.branch ?? top.cmsDraft?.name,
    content: content.map((d) => d.branch),
    cms: cmsDrafts.map((d) => d.name),
    code: code.map((d) => d.branch),
  };
};

describe("pickerRows", () => {
  it("splits content from code; one without a runtime opens in the default", () => {
    const pages = [page([draft("a"), draft("b", null), draft("c", "sandbox")])];
    expect(rows(pages)).toMatchObject({ content: ["a", "b"], code: ["c"] });
    expect(rows(pages, undefined, "sandbox")).toMatchObject({
      content: ["a"],
      code: ["b", "c"],
    });
  });

  it("lists the CMS's own drafts once every content draft is in", () => {
    const first = page([draft("a")], "next", [cms("pushed")]);
    expect(rows([first]).cms).toEqual([]);
    expect(rows([first, page([draft("b")])]).cms).toEqual(["pushed"]);
    expect(
      rows([first, page([draft("b"), draft("c", "sandbox")], "more")]).cms,
    ).toEqual(["pushed"]);
  });

  it("puts the current draft on top until the first page has it", () => {
    const first = page([draft("a")], "next");
    const second = page([draft("old")]);
    const current = { draft: draft("old") };
    expect(rows([first], current)).toMatchObject({
      top: "old",
      content: ["a"],
    });
    // Scrolling to it doesn't move it, or list it twice.
    expect(rows([first, second], current)).toMatchObject({
      top: "old",
      content: ["a"],
    });
    expect(rows([first], { draft: draft("a") })).toMatchObject({
      top: undefined,
      content: ["a"],
    });
    // Nothing to compare with before the first page.
    expect(rows([], current).top).toBeUndefined();
  });

  it("puts the current CMS draft on top while its group isn't shown", () => {
    const current = { cmsDraft: cms("pushed") };
    const list = [cms("newer"), cms("pushed")];
    expect(rows([page([draft("a")], "next", list)], current)).toMatchObject({
      top: "pushed",
      cms: [],
    });
    expect(rows([page([draft("a")], null, list)], current)).toMatchObject({
      top: undefined,
      cms: ["newer", "pushed"],
    });
  });

  it("lists once a draft two pages have", () => {
    expect(
      rows([page([draft("a")], "next"), page([draft("a", "sandbox")])]),
    ).toMatchObject({ content: [], code: ["a"] });
  });
});
