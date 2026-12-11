/**
 * Jira as a native channel: one connection per Jira site, whose credential
 * is the org's Jira integration (`org_jira_integrations.connection_id`).
 * No actions yet.
 */
import type { ChannelProvider } from "../provider";

export const jiraProvider: ChannelProvider = {
  source: "jira",
  runtime: "native",
  credential: "org-integration",
  actions: {},
  ready: async () => {},
  listTools: async () => [],
  callTool: async ({ tool }) => {
    throw new Error(`'${tool}' is an unknown action on jira.`);
  },
};
