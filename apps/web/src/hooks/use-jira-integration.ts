/**
 * Per-org Jira integration (`JIRA_*` tools) — managed from Settings → Tasks.
 * One integration per org: credentials, the board it watches, the webhook
 * that tells it when an issue moves, and the automations that start a run
 * when an issue enters a status.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { useProjectContext } from "@/sdk";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";

export type JiraIntegration = NonNullable<
  StudioToolIO["JIRA_INTEGRATION_GET"]["output"]["integration"]
>;

export function useJiraIntegration() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.jiraIntegration(org.id),
    queryFn: async () =>
      (await studio.call("JIRA_INTEGRATION_GET", {})).integration,
  });
}

export function useUpsertJiraIntegration() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      input: StudioToolIO["JIRA_INTEGRATION_UPSERT"]["input"],
    ) => (await studio.call("JIRA_INTEGRATION_UPSERT", input)).integration,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.jiraIntegration(org.id) }),
  });
}

export function useDeleteJiraIntegration() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => studio.call("JIRA_INTEGRATION_DELETE", {}),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.jiraIntegration(org.id) }),
  });
}

/** The first boards Jira lists, or with `query`, the boards whose name holds it. */
/** Every board the server read (up to its cap); the picker searches them
 *  locally, by project name as well as board name. */
export function useJiraBoards(connected: boolean) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.jiraBoards(org.id),
    enabled: connected,
    staleTime: 60_000,
    queryFn: async () => await studio.call("JIRA_BOARDS_LIST", {}),
  });
}

export function useJiraBoardColumns(boardId: string | null) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.jiraBoardColumns(org.id, boardId),
    enabled: boardId !== null,
    staleTime: 60_000,
    queryFn: async () =>
      (await studio.call("JIRA_BOARD_COLUMNS_LIST", { boardId: boardId ?? "" }))
        .columns,
  });
}

export type JiraAutomation =
  StudioToolIO["JIRA_AUTOMATION_LIST"]["output"]["automations"][number];

/** Which moves into a status a rule answers — its identity within the status. */
export type JiraRuleFrom = JiraAutomation["from"];

export function useJiraAutomations() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.jiraAutomations(org.id),
    queryFn: async () =>
      (await studio.call("JIRA_AUTOMATION_LIST", {})).automations,
  });
}

/**
 * Add an automation on a status, for the origin `from`. It starts with no
 * prompt; the caller opens it so a person writes one.
 */
export function useCreateJiraAutomation() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { jiraStatus: string; from: JiraRuleFrom }) =>
      (await studio.call("JIRA_AUTOMATION_UPSERT", input)).automation,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.jiraAutomations(org.id) }),
  });
}

/**
 * Fire a Jira automation on issues, now — the way it is tried before it runs
 * on a whole column. Works with the integration disabled, so nothing has to
 * move on the real board to see what it does.
 */
export function useStartJiraRun() {
  const studio = useStudioTools();
  return useMutation({
    mutationFn: (input: StudioToolIO["JIRA_RUN_START"]["input"]) =>
      studio.call("JIRA_RUN_START", input),
  });
}
