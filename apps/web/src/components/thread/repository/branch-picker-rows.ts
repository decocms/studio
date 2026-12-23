import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import type {
  BranchDraft,
  CmsDraft,
  DraftPage,
  ProjectDraft,
} from "./use-project-drafts.ts";

/** Whether the draft's branch may hold code. One without a runtime opens in
 *  the project's default: without Fast Preview, that is code. */
export function isCodeDraft(
  draft: Pick<ProjectDraft, "runtime">,
  projectDefault: ThreadRuntime,
): boolean {
  return (draft.runtime ?? projectDefault) === "sandbox";
}

/**
 * The version switcher's rows, from the pages read so far: content drafts, the
 * ones only the CMS has, then code drafts. The current version is `top` when
 * the first page doesn't show it, and stays there once a later page has it.
 */
export function pickerRows(params: {
  pages: readonly DraftPage[];
  current: BranchDraft | undefined;
  projectDefault: ThreadRuntime;
}): {
  /** Every draft read so far. */
  drafts: ProjectDraft[];
  top: BranchDraft;
  content: ProjectDraft[];
  cmsDrafts: CmsDraft[];
  code: ProjectDraft[];
} {
  const { pages, current } = params;
  const isCode = (draft: ProjectDraft) =>
    isCodeDraft(draft, params.projectDefault);
  // The CMS's own come after every content draft, so only once those are read.
  const endsContent = (page: DraftPage) =>
    !page.nextCursor || page.drafts.some(isCode);
  // A draft that became code between two pages is on both: one row for it.
  const drafts = [
    ...new Map(
      pages
        .flatMap((page) => page.drafts)
        .map((draft) => [draft.branch, draft] as const),
    ).values(),
  ];
  const [first] = pages;
  const { draft, cmsDraft } = current ?? {};
  const top: BranchDraft = {
    draft:
      first && draft && !first.drafts.some((d) => d.branch === draft.branch)
        ? draft
        : null,
    cmsDraft:
      first &&
      cmsDraft &&
      !(
        endsContent(first) &&
        first.cmsDrafts.some((d) => d.name === cmsDraft.name)
      )
        ? cmsDraft
        : null,
  };
  const listed = drafts.filter((d) => d.branch !== top.draft?.branch);
  return {
    drafts,
    top,
    content: listed.filter((d) => !isCode(d)),
    cmsDrafts: pages.some(endsContent)
      ? (first?.cmsDrafts ?? []).filter((d) => d.name !== top.cmsDraft?.name)
      : [],
    code: listed.filter(isCode),
  };
}
