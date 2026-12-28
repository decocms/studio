/**
 * The org's alerts and their rules. Kept fresh by the `alerts.updated` SSE
 * event the sweep and every ack emit; the poll is only the fallback. Acking
 * drops the row from the open list at once; the server confirms.
 */

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { toast } from "sonner";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import {
  type DayRange,
  rangeBounds,
} from "@/components/monitor/history-filter";
import { alertsWatchView } from "./watch-sse-pool";

export type Alert = StudioToolIO["ALERTS_LIST"]["output"]["alerts"][number];
export type AlertRule =
  StudioToolIO["ALERT_RULES_LIST"]["output"]["rules"][number];

/** Fallback only: the SSE stream is the real signal, this covers a dead one. */
const POLL_MS = 5 * 60_000;
/** Open alerts are one per store and rule, so a single read holds them. */
const OPEN_LIMIT = 200;
/** Acked alerts pile up; the history loads this many at a time. */
const PAGE = 25;

/** Refresh every alerts read of the org when one opens or is acked. */
function useLiveAlerts(orgSlug: string) {
  const queryClient = useQueryClient();
  useSyncExternalStore(
    (onStoreChange) => {
      if (!orgSlug) return () => {};
      const refresh = () => {
        void queryClient.invalidateQueries({
          queryKey: KEYS.alertsAll(orgSlug),
        });
        onStoreChange();
      };
      // A reconnect may have missed events: resync.
      return alertsWatchView.subscribe(orgSlug, refresh, refresh);
    },
    () => 0,
    () => 0,
  );
}

/** The open alerts, and acking one. */
export function useAlerts(orgSlug: string) {
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const queryKey = KEYS.alerts(orgSlug, "open");
  const query = useQuery({
    queryKey,
    queryFn: async () =>
      (await studio.call("ALERTS_LIST", { status: "open", limit: OPEN_LIMIT }))
        .alerts,
    refetchInterval: POLL_MS,
  });
  useLiveAlerts(orgSlug);

  const ack = useMutation({
    mutationFn: ({ id, note }: { id: string; note?: string }) =>
      studio.call("ALERT_ACK", note ? { id, note } : { id }),
    onMutate: async ({ id }) => {
      // Cancel a stale in-flight refetch, or it can bring the row back.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<Alert[]>(queryKey, (alerts) =>
        alerts?.filter((a) => a.id !== id),
      );
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.alertsAll(orgSlug) }),
  });

  return {
    alerts: query.data ?? [],
    loading: query.isLoading,
    /** A read has succeeded: `alerts` stands even if a later refresh failed. */
    loaded: query.data !== undefined,
    error: query.error,
    retry: () => void query.refetch(),
    ack: (id: string, note?: string, onFailed?: () => void) =>
      ack.mutate({ id, note }, { onError: () => onFailed?.() }),
  };
}

/** Acked alerts, newest first; `range` (local days, both included) bounds them. */
export function useAckedAlerts(orgSlug: string, range: DayRange | null = null) {
  const studio = useStudioTools();
  const query = useInfiniteQuery({
    queryKey: KEYS.alertsHistory(orgSlug, range?.from ?? "", range?.to ?? ""),
    queryFn: ({ pageParam }) =>
      studio.call("ALERTS_LIST", {
        status: "acked",
        limit: PAGE,
        ...(range ? rangeBounds(range) : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  useLiveAlerts(orgSlug);
  // Not while a live event refetches the loaded pages: a next page would
  // cancel that refetch and append to the stale list.
  const loadMore = () => {
    if (query.hasNextPage && !query.isFetching) {
      void query.fetchNextPage({ cancelRefetch: false });
    }
  };
  return {
    pages: query.data?.pages.map((p) => p.alerts) ?? [],
    alerts: query.data?.pages.flatMap((p) => p.alerts) ?? [],
    loading: query.isLoading,
    hasMore: query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore,
  };
}

/** Most alerts a 30-day count reads; past it the counts are a floor. */
const RECENT_MAX = 1_000;

/** The org's alerts of the last 30 days, open and acked, for how often each
 * rule fires. */
export function useRecentAlerts(orgSlug: string) {
  const studio = useStudioTools();
  const query = useQuery({
    queryKey: KEYS.alerts(orgSlug, "recent"),
    queryFn: async () => {
      const since = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
      const alerts: Alert[] = [];
      let cursor: string | undefined;
      do {
        const page = await studio.call("ALERTS_LIST", {
          status: "all",
          limit: OPEN_LIMIT,
          since,
          ...(cursor ? { cursor } : {}),
        });
        alerts.push(...page.alerts);
        cursor = page.nextCursor ?? undefined;
      } while (cursor && alerts.length < RECENT_MAX);
      return alerts;
    },
  });
  useLiveAlerts(orgSlug);
  return { alerts: query.data ?? [], loading: query.isLoading };
}

/** The rules' thresholds, the org's own or the defaults. */
export function useAlertRules(orgSlug: string) {
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const queryKey = KEYS.alertRules(orgSlug);
  const query = useQuery({
    queryKey,
    queryFn: async () => (await studio.call("ALERT_RULES_LIST", {})).rules,
  });
  const update = useMutation({
    mutationFn: (input: StudioToolIO["ALERT_RULE_UPDATE"]["input"]) =>
      studio.call("ALERT_RULE_UPDATE", input),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  return {
    rules: query.data ?? [],
    loading: query.isLoading,
    save: update.mutateAsync,
    saving: update.isPending,
  };
}

/**
 * Which of the org's new alerts reach the user by email. `onlyCritical`
 * stays undefined against a server that only knows on/off.
 */
const AlertEmailSettings = z.object({
  subscribed: z.boolean(),
  onlyCritical: z.boolean().optional(),
});
type AlertEmailSettings = z.infer<typeof AlertEmailSettings>;

export function useAlertEmails(orgSlug: string) {
  const url = `/api/${encodeURIComponent(orgSlug)}/order-monitor/alert-emails`;
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const userId = session?.user?.id ?? "";
  const queryKey = KEYS.alertEmails(orgSlug, userId);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const res = await fetch(url, { signal });
      if (!res.ok) {
        throw Object.assign(new Error(`request failed (${res.status})`), {
          status: res.status,
        });
      }
      return AlertEmailSettings.parse(await res.json());
    },
    enabled: !!orgSlug && !!userId,
    retry: false,
  });
  const set = useMutation({
    mutationFn: async (next: Partial<AlertEmailSettings>) => {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...query.data, ...next }),
      });
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return AlertEmailSettings.parse(await res.json());
    },
    onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
    onError: (err) => toast.error(err.message),
  });
  return {
    settings: query.data,
    subscribed: query.data?.subscribed,
    failed: query.isError,
    /** The plan leaves monitoring out (403): no retry turns the emails on. */
    notInPlan:
      query.error !== null &&
      "status" in query.error &&
      query.error.status === 403,
    retry: () => void query.refetch(),
    set: set.mutate,
    saving: set.isPending,
  };
}
