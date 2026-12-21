/**
 * What the `channel_trigger` starter reads: the org's channel connections,
 * the events each one emits (CHANNELS_EVENT_LIST), and its conversations,
 * which a trigger may be narrowed to.
 */
import { useQuery } from "@tanstack/react-query";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

/** Conversations offered to narrow a trigger to: the most recent ones. */
const CONVERSATION_PAGE = 200;

/** The org's channel connections (the same query the Channels view runs). */
export function useChannelConnections({ enabled = true } = {}) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsConnections(org.id),
    queryFn: () => studio.call("CHANNELS_CONNECTION_LIST", {}),
    select: (data) => data.connections,
    enabled,
    staleTime: 30_000,
  });
}

/** The events a channel connection emits. */
export function useChannelEvents(connectionId: string | null | undefined) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsEvents(org.id, connectionId ?? ""),
    queryFn: async () =>
      (
        await studio.call("CHANNELS_EVENT_LIST", {
          connection_id: connectionId!,
        })
      ).events,
    enabled: !!connectionId,
    staleTime: 5 * 60_000,
    // A removed connection answers not found; asking again won't change it.
    retry: false,
  });
}

/** A connection's most recent conversations. */
export function useChannelTriggerConversations(
  connectionId: string | null | undefined,
) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsTriggerConversations(org.id, connectionId ?? ""),
    queryFn: async () =>
      (
        await studio.call("CHANNELS_CONVERSATION_LIST", {
          connection_id: connectionId!,
          limit: CONVERSATION_PAGE,
        })
      ).conversations,
    enabled: !!connectionId,
    staleTime: 30_000,
  });
}
