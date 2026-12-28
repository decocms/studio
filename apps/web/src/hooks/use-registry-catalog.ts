import { useInfiniteQuery, keepPreviousData } from "@tanstack/react-query";
import { useProjectContext } from "@/sdk";
import { StudioToolError, useStudioTools } from "@/lib/studio-tools";
import { KEYS } from "@/lib/query-keys";
import type { RegistryItem } from "@/components/store/types";

/** A role without `registry:manage` gets a 403 here. The catalog is an extra
 *  next to the org's own connections, so that caller sees no catalog items
 *  instead of an error boundary taking down the surface around it (the chat
 *  composer mounts a caller of this hook in every chat). */
const isAccessDenied = (error: unknown) =>
  error instanceof StudioToolError && error.status === 403;

export function useRegistryCatalog(
  search?: string,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const tokens = search?.trim().split(/\s+/).filter(Boolean) ?? [];
  const query = useInfiniteQuery({
    queryKey: KEYS.storeDiscovery(org.id, `deco-json:${search ?? ""}`),
    queryFn: ({ pageParam }) =>
      studio.call("COLLECTION_REGISTRY_APP_LIST", {
        limit: 24,
        cursor: pageParam,
        where: tokens.length
          ? {
              operator: "or",
              conditions: tokens.flatMap((token) =>
                [["title"], ["description"], ["id"], ["server", "name"]].map(
                  (field) => ({
                    field,
                    operator: "contains" as const,
                    value: token,
                  }),
                ),
              ),
            }
          : undefined,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    enabled,
    throwOnError: (error) => !isAccessDenied(error),
  });
  const items: RegistryItem[] =
    query.data?.pages.flatMap((page) => page.items) ?? [];
  return {
    items,
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    isInitialLoading: query.isLoading,
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage)
        void query.fetchNextPage();
    },
  };
}
