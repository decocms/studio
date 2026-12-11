/**
 * Jira as a native channel: one connection per Jira site, whose credential
 * is the org's Jira integration (`org_jira_integrations.connection_id`).
 * No actions yet.
 */
import type { NativeProvider } from "./index";

export const jiraProvider: NativeProvider = {
  listTools: async () => [],
  callTool: async (_ctx, _target, tool) => {
    throw new Error(`'${tool}' is an unknown action on jira.`);
  },
};
