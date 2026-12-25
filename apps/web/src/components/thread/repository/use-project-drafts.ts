/**
 * A project's drafts, from the `PROJECT_DRAFT_*` tools: the one on a branch,
 * the pages the version switcher shows while it is open, and the writes.
 */

import {
  type InfiniteData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { retry } from "@decocms/shared/std";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import type { DraftKind } from "@/lib/draft-kind";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { isDecopilot, useProjectContext } from "@/sdk";

export type DraftPage = StudioToolIO["PROJECT_DRAFT_LIST"]["output"];
export type ProjectDraft = DraftPage["drafts"][number];
/** A draft the hosted CMS holds that nobody named (`deco push --draft`, a site
 *  token, an agent). */
export type CmsDraft = DraftPage["cmsDrafts"][number];

/** What a branch is: a named draft, one only the CMS has, or neither. */
export interface BranchDraft {
  draft: ProjectDraft | null;
  cmsDraft: CmsDraft | null;
}

type DraftPages = InfiniteData<DraftPage, string | undefined>;

/** The draft on `branch`; `undefined` until it is read. */
export function useProjectDraft(
  projectId: string | null | undefined,
  branch: string | null | undefined,
): BranchDraft | undefined {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: KEYS.projectDraft(org.id, projectId ?? "", branch ?? ""),
    enabled: !!projectId && !!branch && !isDecopilot(projectId),
    // One picked in the switcher is on a page it read: its name shows at once.
    placeholderData: (): BranchDraft | undefined => {
      const pages = queryClient
        .getQueriesData<DraftPages>({
          queryKey: KEYS.projectDraftPagesAll(org.id, projectId ?? ""),
        })
        .flatMap(([, list]) => list?.pages ?? []);
      const draft = pages
        .flatMap((page) => page.drafts)
        .find((d) => d.branch === branch);
      const cmsDraft = pages
        .flatMap((page) => page.cmsDrafts)
        .find((d) => d.name === branch);
      return draft || cmsDraft
        ? { draft: draft ?? null, cmsDraft: cmsDraft ?? null }
        : undefined;
    },
    queryFn: async (): Promise<BranchDraft> => {
      const { drafts, cmsDrafts } = await studio.call("PROJECT_DRAFT_LIST", {
        projectId: projectId!,
        branches: [branch!],
      });
      return { draft: drafts[0] ?? null, cmsDraft: cmsDrafts[0] ?? null };
    },
  });
  return data;
}

/** The version switcher's pages of drafts, read while it is `open`: all of
 *  them, or the ones `search` finds by name or author. */
export function useProjectDraftPages(
  projectId: string,
  kind: DraftKind | null,
  open: boolean,
  search = "",
) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const queryKey = KEYS.projectDraftPages(org.id, projectId, kind, search);
  const query = useInfiniteQuery({
    queryKey,
    enabled: open,
    // Read again on every open.
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: ({ pageParam }) =>
      studio.call("PROJECT_DRAFT_LIST", {
        projectId,
        kind: kind ?? undefined,
        search: search || undefined,
        cursor: pageParam,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // What was on screen stays while a search loads, but never another
    // project's drafts or another kind's.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === projectId &&
      previousQuery.queryKey[3] === kind
        ? previous
        : undefined,
  });
  return {
    pages: query.data?.pages ?? [],
    /** Drafts are still to come: the first page, or one after the last. */
    hasMore: query.isPending || query.hasNextPage,
    isFetching: query.isFetching,
    isError: query.isError,
    loadMore: () => void query.fetchNextPage(),
    retry: () =>
      void (query.isFetchNextPageError
        ? query.fetchNextPage()
        : query.refetch()),
    /** For the next open: it reads the first page again, not all it had. */
    keepFirstPage: () =>
      queryClient.setQueryData<DraftPages>(
        queryKey,
        (list) =>
          list && {
            pages: list.pages.slice(0, 1),
            pageParams: list.pageParams.slice(0, 1),
          },
      ),
  };
}

/**
 * The branches among `branches` whose draft holds code (`sandbox`);
 * `undefined` until read. A read that keeps failing answers none.
 */
export function useCodeDraftBranches(
  projectId: string,
  branches: string[],
): ReadonlySet<string> | undefined {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const { data } = useQuery({
    queryKey: KEYS.codeDraftBranches(org.id, projectId, branches),
    enabled: branches.length > 0,
    // Read once per entry, and dropped after it. An entry can ask twice about
    // the same branches: a second read would take back the first answer, and
    // the entry would start over without end.
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async (): Promise<string[]> => {
      try {
        const { drafts } = await retry(
          () => studio.call("PROJECT_DRAFT_LIST", { projectId, branches }),
          { maxAttempts: 3 },
        );
        return drafts
          .filter((draft) => draft.runtime === "sandbox")
          .map((draft) => draft.branch);
      } catch {
        // An answer, not an error: one in error is read again on every ask.
        return [];
      }
    },
  });
  if (branches.length === 0) return new Set();
  return data && new Set(data);
}

/**
 * The writes to a project's drafts. A rename or a removal shows in the list at
 * once, and every write reads the drafts again after it. One that fails
 * rejects, for the caller to say so.
 */
export function useProjectDraftActions(projectId: string) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();

  const write = async (
    branch: string,
    /** What the draft on `branch` becomes, or null when it goes. */
    change: (draft: ProjectDraft) => ProjectDraft | null,
    send: () => Promise<ProjectDraft | null>,
  ): Promise<void> => {
    const one = { queryKey: KEYS.projectDraft(org.id, projectId, branch) };
    const pages = { queryKey: KEYS.projectDraftPagesAll(org.id, projectId) };
    // A read under way would bring back what this changes.
    await Promise.all([
      queryClient.cancelQueries(one),
      queryClient.cancelQueries(pages),
    ]);
    queryClient.setQueriesData<DraftPages>(
      pages,
      (list) =>
        list && {
          ...list,
          pages: list.pages.map((page) => ({
            ...page,
            drafts: page.drafts.flatMap((draft) =>
              draft.branch === branch ? (change(draft) ?? []) : draft,
            ),
          })),
        },
    );
    // One that goes stays here until the server answers: an open branch
    // without a draft gets named again. It still does when the answer comes
    // before the session leaves the branch.
    queryClient.setQueryData<BranchDraft>(one.queryKey, (found) => {
      const draft = found?.draft && change(found.draft);
      return draft ? { draft, cmsDraft: null } : found;
    });
    try {
      const draft = await send();
      queryClient.setQueryData<BranchDraft>(one.queryKey, (found) => ({
        draft,
        cmsDraft: draft ? null : (found?.cmsDraft ?? null),
      }));
    } finally {
      void queryClient.invalidateQueries(one);
      void queryClient.invalidateQueries(pages);
    }
  };

  return {
    /** Lists a branch as a draft, named or (`autoName`) numbered. */
    addDraft: (
      draft: Omit<StudioToolIO["PROJECT_DRAFT_ADD"]["input"], "projectId">,
    ) =>
      write(
        draft.branch,
        (same) => same,
        async () => {
          const input = { projectId, ...draft };
          return (await studio.call("PROJECT_DRAFT_ADD", input)).draft;
        },
      ),
    updateDraft: (
      branch: string,
      change: { name?: string; runtime?: "sandbox" },
    ) =>
      write(
        branch,
        (draft) => ({ ...draft, ...change }),
        async () => {
          const input = { projectId, branch, ...change };
          return (await studio.call("PROJECT_DRAFT_UPDATE", input)).draft;
        },
      ),
    /** Takes a draft off the list: its branch and content stay. */
    removeDraft: (branch: string) =>
      write(
        branch,
        () => null,
        async () => {
          await studio.call("PROJECT_DRAFT_REMOVE", { projectId, branch });
          return null;
        },
      ),
  };
}
