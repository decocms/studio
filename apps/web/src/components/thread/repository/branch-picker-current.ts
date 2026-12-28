import type {
  BranchDraft,
  CmsDraft,
  ProjectDraft,
} from "./use-project-drafts.ts";

/**
 * What the version switcher says the current version is. The base branch is
 * read-only production, except where it holds a draft: a hosted Blocks v8
 * editor on the base branch edits a CDN draft (`baseIsDraft`), so it is shown
 * as that draft (an unlisted "Draft" entry, or its named one), never as
 * "Production". v7 passes no `baseIsDraft` and keeps main's labels.
 * A draft the hosted CMS holds but nobody named (`deco push --draft`) is
 * `cmsDraft`, shown by its own name, not as an unnamed "Draft".
 */
export function pickerCurrent(params: {
  value: string | null | undefined;
  baseBranch: string | null | undefined;
  baseIsDraft?: boolean;
  /** The draft on `value`; `undefined` until it is read. */
  found: BranchDraft | undefined;
}): {
  isBase: boolean;
  current: ProjectDraft | null;
  cmsDraft: CmsDraft | null;
  unlisted: boolean;
} {
  const { value, baseBranch, baseIsDraft = false, found } = params;
  const isBase = !baseIsDraft && !!value && value === baseBranch;
  const current = found?.draft ?? null;
  const cmsDraft = isBase || current ? null : (found?.cmsDraft ?? null);
  return {
    isBase,
    current,
    cmsDraft,
    // Neither base nor a draft of any list: shown as an unnamed draft.
    unlisted: !!value && !isBase && !!found && !current && !cmsDraft,
  };
}
