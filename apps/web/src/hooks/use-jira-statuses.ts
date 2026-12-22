/**
 * The statuses a Jira channel connection's `issue_transitioned` trigger can
 * name: the columns of the boards selected on it (its `list_statuses`
 * action), each status once, in board order.
 */

import { useQuery } from "@tanstack/react-query";
import { useProjectContext } from "@/sdk";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";

export interface JiraStatusOption {
  status: string;
  /** The column that groups it, on the first board that has it. */
  column: string;
}

interface ListStatusesResult {
  boards: Array<{
    conversation_id: string;
    columns: Array<{ name: string; statuses: string[] }>;
  }>;
}

/** Each status once, by name, from the boards in order. */
export function statusOptions(result: ListStatusesResult): JiraStatusOption[] {
  const seen = new Set<string>();
  const options: JiraStatusOption[] = [];
  for (const board of result.boards) {
    for (const column of board.columns) {
      for (const status of column.statuses) {
        if (seen.has(status)) continue;
        seen.add(status);
        options.push({ status, column: column.name });
      }
    }
  }
  return options;
}

export function useJiraStatuses(connectionId: string | null) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsJiraStatuses(org.id, connectionId),
    enabled: connectionId !== null,
    staleTime: 60_000,
    queryFn: async () => {
      const { result } = await studio.call("CHANNELS_ACTION_SEND", {
        connection_id: connectionId ?? "",
        tool: "list_statuses",
        arguments: {},
      });
      return statusOptions(result as ListStatusesResult);
    },
  });
}
