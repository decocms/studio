/**
 * Tool Registry
 *
 * Central export for all Studio management tools.
 * Types are inferred from CORE_TOOLS — this is the source of truth.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sharedJsonSchemaValidator } from "@decocms/mcp-utils";
import type { Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as ApiKeyTools from "./apiKeys";
import * as ReportsTools from "./reports";
import * as ConnectionTools from "./connection";
import * as VirtualMCPTools from "./virtual";
import * as MonitoringTools from "./monitoring";
import * as OrganizationTools from "./organization";
import * as TaskBoardTools from "./task-board";
import * as DemoBoardTools from "./demo-board";
import * as NotificationTools from "./notifications";
import * as AlertTools from "./alerts";
import * as PlanGoalTools from "./plan-goals";
import * as PlanDiagnosisTools from "./plan-diagnosis";
import * as PlanEngineTools from "./plan-engine";
import * as TagTools from "./tags";
import * as ExperimentTools from "./experiments";
import * as ThreadTools from "./thread";
import * as AutomationTools from "./automations";
import * as UserTools from "./user";
import * as ProjectDraftTools from "./project-drafts";
import * as ProjectSidebarTools from "./project-sidebar";
import * as AiProvidersTools from "./ai-providers";
import * as ChannelAccountTools from "./channel-accounts";
import * as ChannelsTools from "./channels";
import * as PermissionRequestTools from "./permission-requests";
import * as CodexSubscriptionTools from "./codex-subscription";
import * as ClaudeSubscriptionTools from "./claude-subscription";
import * as GithubCopilotTools from "./github-copilot";
import * as SecretsTools from "./secrets";
import * as FileConfigTools from "./file-configs";
import * as InfraBillingTools from "./infra-billing";
import * as AnalyticsTools from "./analytics";
import * as CustomerLakeTools from "./customer-lake";
import * as SubscriptionUsageTools from "./subscription-usage";
import { ORG_FS_PUBLIC_SETS_SYNC } from "./org-fs/sync-public-sets";
import * as OrgRepoSyncTools from "./org-repo-sync";
import * as JiraTools from "./jira";
import { getPrompts, getResources } from "./guides";
import {
  getToolRegistration,
  type RegistrableTool,
} from "./management-registration";
export { managementContextStore } from "./management-registration";
import * as ObjectStorageTools from "./object-storage";
import * as RegistryTools from "./registry/index";
import * as SandboxTools from "./sandbox";
import * as GitHubTools from "./github";
import * as GitTools from "./git";
import * as ChangeRequestTools from "./change-requests";
import * as SearchTools from "./search";
import * as BlogTools from "./blog";
import * as ChatTools from "./chat";
import type { ToolName } from "@decocms/shared/tools/registry-metadata";
// Core tools - always available
export const CORE_TOOLS = [
  OrganizationTools.ORGANIZATION_CREATE,
  OrganizationTools.ORGANIZATION_LIST,
  OrganizationTools.ORGANIZATION_GET,
  OrganizationTools.ORGANIZATION_UPDATE,
  OrganizationTools.ORGANIZATION_DELETE,
  OrganizationTools.ORGANIZATION_SETTINGS_GET,
  OrganizationTools.ORGANIZATION_SETTINGS_UPDATE,
  OrganizationTools.ORGANIZATION_BLOCKS_EDITOR_SET,
  OrganizationTools.ORGANIZATION_PLAN_OBJECTIVE_SET,
  OrganizationTools.ORGANIZATION_PLAN_OBJECTIVE_FIND,
  OrganizationTools.ORGANIZATION_INGESTION_CONSENT_GET,
  OrganizationTools.ORGANIZATION_INGESTION_CONSENT_SET,
  OrganizationTools.PLAN_CASE_NEXT_QUESTION,
  PlanGoalTools.PLAN_GOAL_LIST,
  PlanGoalTools.PLAN_GOAL_CREATE,
  PlanGoalTools.PLAN_GOAL_UPDATE,
  PlanGoalTools.PLAN_GOAL_ARCHIVE,
  PlanGoalTools.PLAN_ACTIVE_GOAL_SET,
  PlanGoalTools.PLAN_GOAL_CASE_RECORD,
  PlanGoalTools.PLAN_GOAL_CASES,
  PlanGoalTools.PLAN_GOAL_SUGGEST,
  OrganizationTools.ORGANIZATION_HAS_SITE,
  OrganizationTools.SITE_SLUG_CHECK,
  NotificationTools.NOTIFICATION_LIST,
  NotificationTools.NOTIFICATION_MARK_READ,
  NotificationTools.NOTIFICATION_SUBSCRIPTION_SET,
  NotificationTools.NOTIFICATION_SUBSCRIPTION_LIST,
  AlertTools.ALERTS_LIST,
  AlertTools.ALERT_ACK,
  AlertTools.ALERT_RULES_LIST,
  AlertTools.ALERT_RULE_UPDATE,
  PermissionRequestTools.PERMISSION_REQUEST_CREATE,
  PermissionRequestTools.PERMISSION_REQUEST_GET,
  PermissionRequestTools.PERMISSION_REQUEST_LIST,
  PermissionRequestTools.PERMISSION_REQUEST_DECIDE,
  PermissionRequestTools.PERMISSION_REQUEST_CLAIM_KEY,
  PermissionRequestTools.PERMISSION_REQUEST_GRANT_CONNECTION,
  PermissionRequestTools.PERMISSION_REQUEST_CONNECTION_GRANTEE,
  PermissionRequestTools.PERMISSION_REQUEST_ANNOUNCE_CONNECTION,
  ChannelAccountTools.CHANNEL_ACCOUNT_CLAIM_GET,
  ChannelAccountTools.CHANNEL_ACCOUNT_CONNECT,
  ChannelAccountTools.CHANNEL_ACCOUNT_LIST,
  ChannelAccountTools.CHANNEL_ACCOUNT_DISCONNECT,
  ChannelsTools.CHANNELS_CONNECTION_CREATE,
  ChannelsTools.CHANNELS_CONNECTION_ADD,
  ChannelsTools.CHANNELS_CONNECTION_ROTATE_TOKEN,
  ChannelsTools.CHANNELS_CONNECTION_LIST,
  ChannelsTools.CHANNELS_CONNECTION_GET,
  ChannelsTools.CHANNELS_CONNECTION_DELETE,
  ChannelsTools.CHANNELS_CONVERSATION_LIST,
  ChannelsTools.CHANNELS_MESSAGE_LIST,
  ChannelsTools.CHANNELS_MESSAGE_SEARCH,
  ChannelsTools.CHANNELS_MESSAGE_FEED,
  ChannelsTools.CHANNELS_ACTION_LIST,
  ChannelsTools.CHANNELS_EVENT_LIST,
  ChannelsTools.CHANNELS_ACTION_CALL,
  ChannelsTools.CHANNELS_ACTION_SEND,
  ChannelsTools.CHANNELS_FOLLOW_UP_SCHEDULE,
  ChannelsTools.CHANNELS_LABEL_LIST,
  ChannelsTools.CHANNELS_LABEL_CREATE,
  ChannelsTools.CHANNELS_LABEL_DELETE,
  ChannelsTools.CHANNELS_CONVERSATION_LABEL,
  ChannelsTools.CHANNELS_LABEL_RULE_LIST,
  ChannelsTools.CHANNELS_LABEL_RULE_SAVE,
  ChannelsTools.CHANNELS_LABEL_RULE_DELETE,
  ChannelsTools.CHANNELS_LABEL_RULE_TRUST_SET,
  ChannelsTools.CHANNELS_CONVERSATION_DISPATCHER_SET,
  ChannelsTools.CHANNELS_CONNECTION_POLICY_GET,
  ChannelsTools.CHANNELS_CONNECTION_POLICY_SET,
  ChannelsTools.CHANNELS_SHARE_KEY_CREATE,
  ChannelsTools.CHANNELS_SHARE_KEY_LIST,
  ChannelsTools.CHANNELS_SHARE_KEY_REVOKE,
  TaskBoardTools.TASK_BOARD_ITEM_CREATE,
  // The cross-org `org` param is applied at each tool's own definition, NOT
  // here — the Super Agent imports these tools directly (see
  // `decopilot/built-in-tools/task-board-tools.ts`) and never reads this list.
  TaskBoardTools.TASK_BOARD_ITEM_LIST,
  TaskBoardTools.TASK_BOARD_ITEM_UPDATE,
  TaskBoardTools.TASK_BOARD_ITEM_DELETE,
  TaskBoardTools.TASK_BOARD_PROMPT_LIST,
  TaskBoardTools.TASK_BOARD_PROMPT_UPSERT,
  TaskBoardTools.TASK_BOARD_PROMPT_DELETE,
  TaskBoardTools.TASK_BOARD_ITEM_PRS_GET,
  TaskBoardTools.TASK_BOARD_PREVIEW_PROBE,
  TaskBoardTools.TASK_BOARD_ITEM_RERUN,
  TaskBoardTools.TASK_BOARD_RUN_REVIEWER,
  TaskBoardTools.TASK_BOARD_RESOLVE_CONFLICT,
  TaskBoardTools.TASK_BOARD_REVIEW_DECISION,
  TaskBoardTools.TASK_BOARD_PROMOTE_TO_PRODUCTION,
  TaskBoardTools.TASK_BOARD_ACTIVITY_LIST,
  TaskBoardTools.TASK_BOARD_COMMENT_LIST,
  TaskBoardTools.TASK_BOARD_COMMENT_CREATE,
  TaskBoardTools.TASK_BOARD_COMMENT_UPDATE,
  TaskBoardTools.TASK_BOARD_COMMENT_DELETE,
  TaskBoardTools.TASK_BOARD_DISMISSED_LIST,
  TaskBoardTools.TASK_BOARD_DISMISSED_RESTORE,
  TaskBoardTools.TASK_BOARD_SPRINT_LIST,
  TaskBoardTools.TASK_BOARD_SPRINT_CREATE,
  TaskBoardTools.TASK_BOARD_SPRINT_UPDATE,
  TaskBoardTools.TASK_BOARD_SPRINT_START,
  TaskBoardTools.TASK_BOARD_SPRINT_COMPLETE,
  TaskBoardTools.TASK_BOARD_SPRINT_DELETE,
  TaskBoardTools.TASK_ADD_REPO,
  DemoBoardTools.DEMO_BOARD_CAPTURE,
  DemoBoardTools.DEMO_BOARD_RESET,
  DemoBoardTools.DEMO_BOARD_STATUS,
  // Decopilot's chat built-ins, for sandbox-hosted runs (thread-mcp.ts)
  ChatTools.GENERATE_IMAGE,
  ChatTools.GENERATE_TEXT,
  ChatTools.WEB_SEARCH,
  ChatTools.DEEP_RESEARCH,
  ChatTools.SUGGEST_TASK,
  ChatTools.PREVIEW_NAVIGATE,
  ChatTools.UPDATE_INTERESTS,
  TaskBoardTools.TASK_BOARD_ADMIN_ORG_LIST,
  TaskBoardTools.TASK_BOARD_DELIVERY,
  TaskBoardTools.TASK_BOARD_OPERATION,
  TaskBoardTools.TASK_BOARD_OPERATION_TASKS,
  TaskBoardTools.TASK_BOARD_REWORK,
  TaskBoardTools.TASK_BOARD_SPRINTS,
  TaskBoardTools.TASK_BOARD_STUCK,
  TaskBoardTools.TASK_BOARD_COST,
  TaskBoardTools.TASK_BOARD_QUALITY,
  TaskBoardTools.TASK_BOARD_ERRORS,
  TaskBoardTools.TASK_BOARD_TENANTS,
  BlogTools.BLOG_SITE_GROUND,
  BlogTools.BLOG_SITE_CATALOGUE,
  BlogTools.BLOG_BRAND_EXTRACT,
  BlogTools.BLOG_BRAND_ENRICH,
  BlogTools.BLOG_CONTEXT_EXTRACT,
  BlogTools.BLOG_FORMAT_SUGGEST,
  BlogTools.BLOG_POST_DRAFT,
  BlogTools.BLOG_POST_ILLUSTRATE,
  BlogTools.BLOG_LINK_SUGGEST,
  BlogTools.BLOG_CAMPAIGN_SUGGEST,
  OrganizationTools.ORGANIZATION_DOMAIN_LIST,
  OrganizationTools.ORGANIZATION_DOMAIN_ADD,
  OrganizationTools.ORGANIZATION_DOMAIN_UPDATE,
  OrganizationTools.ORGANIZATION_DOMAIN_VERIFY,
  OrganizationTools.ORGANIZATION_DOMAIN_REMOVE,
  OrganizationTools.ORGANIZATION_JOIN_REQUEST_LIST,
  OrganizationTools.ORGANIZATION_JOIN_REQUEST_APPROVE,
  OrganizationTools.ORGANIZATION_JOIN_REQUEST_DENY,
  OrganizationTools.ORGANIZATION_INVITE_LINK_CREATE,
  OrganizationTools.ORGANIZATION_INVITE_LINK_LIST,
  OrganizationTools.ORGANIZATION_INVITE_LINK_REVOKE,
  OrganizationTools.ORGANIZATION_MEMBER_ADD,
  OrganizationTools.ORGANIZATION_MEMBER_REMOVE,
  OrganizationTools.ORGANIZATION_MEMBER_LIST,
  OrganizationTools.ORGANIZATION_MEMBER_UPDATE_ROLE,
  OrganizationTools.ORGANIZATION_ROLE_GET,
  OrganizationTools.ORGANIZATION_ROLE_CREATE,
  OrganizationTools.ORGANIZATION_ROLE_UPDATE,
  OrganizationTools.ORGANIZATION_BILLING_CHECKOUT_START,
  OrganizationTools.ORGANIZATION_BILLING_GET,
  OrganizationTools.ORGANIZATION_BILLING_PLAN_PRICES,
  OrganizationTools.ORGANIZATION_BILLING_PORTAL,

  // Legacy deco.cx infra billing
  InfraBillingTools.INFRA_BILLING_SITES_LIST,
  InfraBillingTools.INFRA_BILLING_GET,
  InfraBillingTools.INFRA_BILLING_PORTAL,
  CustomerLakeTools.CUSTOMER_LAKE_QUERY,
  AnalyticsTools.ANALYTICS_INSTALL,

  // Connection collection tools
  ConnectionTools.COLLECTION_CONNECTIONS_CREATE,
  ConnectionTools.COLLECTION_CONNECTIONS_LIST,
  ConnectionTools.COLLECTION_CONNECTIONS_GET,
  ConnectionTools.COLLECTION_CONNECTIONS_UPDATE,
  ConnectionTools.COLLECTION_CONNECTIONS_DELETE,
  ConnectionTools.CONNECTION_TEST,
  ConnectionTools.CONNECTION_TOOLS_SEARCH,
  ConnectionTools.CONNECTION_TOOL_CALL,
  ReportsTools.REPORTS_SETUP,
  ReportsTools.REPORTS_RUN,
  ReportsTools.REPORTS_BIND,
  ReportsTools.REPORTS_CONNECTION_STATUS,
  ReportsTools.REPORTS_SET_REPOSITORY,
  PlanDiagnosisTools.PLAN_DIAGNOSIS_SETUP,
  PlanDiagnosisTools.PLAN_DIAGNOSIS_STATUS,
  PlanEngineTools.PLAN_UX_SITE_PROFILE_GET,
  PlanEngineTools.PLAN_UX_SITE_PROFILE_UPDATE,
  PlanEngineTools.PLAN_UX_SITE_SOURCES_DETECT,
  PlanEngineTools.PLAN_UX_STORE_VIEW,
  PlanEngineTools.PLAN_UX_SITE_RUN_LIST,
  PlanEngineTools.PLAN_UX_SITE_RUN_GET,
  PlanEngineTools.PLAN_UX_DIAGNOSIS_LIST,
  PlanEngineTools.PLAN_UX_DIAGNOSIS_GET,
  PlanEngineTools.PLAN_UX_OPPORTUNITY_GET,
  PlanEngineTools.PLAN_UX_DOSSIER_GET,
  PlanEngineTools.PLAN_UX_HYPOTHESIS_STATUS_UPDATE,
  PlanEngineTools.PLAN_UX_QUEUE_LIST,
  PlanEngineTools.PLAN_UX_KNOWLEDGE_LIST,
  PlanEngineTools.PLAN_UX_KNOWLEDGE_UPSERT,
  PlanEngineTools.PLAN_UX_KNOWLEDGE_ACTIVE_SET,
  PlanEngineTools.PLAN_UX_DIAGNOSIS_START,
  PlanEngineTools.PLAN_UX_HYPOTHESES_VERIFY,

  // Virtual MCP collection tools
  VirtualMCPTools.COLLECTION_VIRTUAL_MCP_CREATE,
  VirtualMCPTools.COLLECTION_VIRTUAL_MCP_LIST,
  VirtualMCPTools.COLLECTION_VIRTUAL_MCP_GET,
  VirtualMCPTools.COLLECTION_VIRTUAL_MCP_UPDATE,
  VirtualMCPTools.COLLECTION_VIRTUAL_MCP_DELETE,

  // Monitoring tools
  MonitoringTools.MONITORING_HEATMAP,
  MonitoringTools.MONITORING_LOG_GET,
  MonitoringTools.MONITORING_LOGS_LIST,
  MonitoringTools.MONITORING_STATS,
  MonitoringTools.MONITORING_THREAD_USAGE,

  // API Key tools
  ApiKeyTools.API_KEY_CREATE,
  ApiKeyTools.API_KEY_LIST,
  ApiKeyTools.API_KEY_UPDATE,
  ApiKeyTools.API_KEY_DELETE,

  // User tools
  UserTools.USER_GET,
  UserTools.USER_MODEL_PREFERENCES_GET,
  UserTools.USER_MODEL_PREFERENCES_UPDATE,

  // Project drafts: the versions in a project's version switcher
  ProjectDraftTools.PROJECT_DRAFT_LIST,
  ProjectDraftTools.PROJECT_DRAFT_ADD,
  ProjectDraftTools.PROJECT_DRAFT_UPDATE,
  ProjectDraftTools.PROJECT_DRAFT_REMOVE,

  // Project sidebar: org-wide folders, per-member pins and hides
  ProjectSidebarTools.SIDEBAR_GET,
  ProjectSidebarTools.PROJECT_FOLDERS_SET,
  ProjectSidebarTools.SIDEBAR_PREFERENCES_SET,

  // Thread collection tools
  ThreadTools.COLLECTION_THREADS_CREATE,
  ThreadTools.COLLECTION_THREADS_LIST,
  ThreadTools.COLLECTION_THREADS_GET,
  ThreadTools.COLLECTION_THREADS_UPDATE,
  ThreadTools.COLLECTION_THREADS_DELETE,
  ThreadTools.COLLECTION_THREAD_MESSAGES_LIST,
  ThreadTools.THREAD_ANALYTICS_ORG_LIST,
  ThreadTools.THREAD_ANALYTICS_LIVE,
  ThreadTools.THREAD_ANALYTICS_USAGE,
  ThreadTools.THREAD_ANALYTICS_ERRORS,

  // Tag tools
  TagTools.TAGS_LIST,
  TagTools.TAGS_CREATE,
  TagTools.TAGS_DELETE,
  TagTools.MEMBER_TAGS_GET,
  TagTools.MEMBER_TAGS_SET,
  ExperimentTools.EXPERIMENT_LIST,
  ExperimentTools.EXPERIMENT_GET,
  ExperimentTools.EXPERIMENT_CREATE,
  ExperimentTools.EXPERIMENT_SUGGEST,
  ExperimentTools.EXPERIMENT_IMPLEMENT,
  ExperimentTools.EXPERIMENT_IMPLEMENT_LOCAL,
  ExperimentTools.EXPERIMENT_PREVIEW_SYNC_LOCAL,
  ExperimentTools.EXPERIMENT_UPDATE,
  ExperimentTools.EXPERIMENT_DELETE,
  ExperimentTools.EXPERIMENT_RESULTS,

  // Automation tools
  AutomationTools.AUTOMATION_CREATE,
  AutomationTools.AUTOMATION_GET,
  AutomationTools.AUTOMATION_LIST,
  AutomationTools.AUTOMATION_UPDATE,
  AutomationTools.AUTOMATION_DELETE,
  AutomationTools.AUTOMATION_TRIGGER_ADD,
  AutomationTools.AUTOMATION_TRIGGER_REMOVE,
  AutomationTools.AUTOMATION_TRIGGER_ROTATE_TOKEN,
  AutomationTools.AUTOMATION_RUN,
  AutomationTools.AUTOMATION_RUN_STATS,
  AutomationTools.AUTOMATION_DEX_CHANNELS_GET,
  AutomationTools.AUTOMATION_DEX_CHANNELS_SET,

  VirtualMCPTools.VIRTUAL_MCP_PINNED_VIEWS_UPDATE,
  VirtualMCPTools.VIRTUAL_MCP_LAST_USED_LIST,
  VirtualMCPTools.PROJECT_FOLDER_ENSURE,

  // Ai providers tools
  AiProvidersTools.AI_PROVIDERS_LIST,
  AiProvidersTools.AI_PROVIDERS_LIST_MODELS,
  AiProvidersTools.AI_PROVIDERS_ACTIVE,
  AiProvidersTools.AI_PROVIDER_KEY_CREATE,
  AiProvidersTools.AI_PROVIDER_KEY_DELETE,
  AiProvidersTools.AI_PROVIDER_KEY_UPDATE,
  AiProvidersTools.AI_PROVIDER_KEY_PREVIEW,
  AiProvidersTools.AI_PROVIDER_KEY_LIST,
  AiProvidersTools.AI_PROVIDER_OAUTH_URL,
  AiProvidersTools.AI_PROVIDER_OAUTH_EXCHANGE,
  AiProvidersTools.AI_PROVIDER_PROVISION_KEY,
  AiProvidersTools.AI_PROVIDER_TOPUP_URL,
  AiProvidersTools.AI_PROVIDER_CREDITS,
  AiProvidersTools.AI_PLAN_ENTITLEMENTS,
  AiProvidersTools.AI_PLAN_LIST,
  AiProvidersTools.AI_PLAN_SET,
  AiProvidersTools.AI_PLAN_INVOICE_UPGRADE,
  AiProvidersTools.AI_CREDITS_INVOICE_STATUS,
  AiProvidersTools.AI_CREDITS_INVOICE_TOPUP,
  CodexSubscriptionTools.CODEX_SUBSCRIPTION_CONNECT,
  CodexSubscriptionTools.CODEX_SUBSCRIPTION_STATUS,
  SubscriptionUsageTools.SUBSCRIPTION_USAGE_GET,
  CodexSubscriptionTools.CODEX_SUBSCRIPTION_DISCONNECT,
  CodexSubscriptionTools.CODEX_SUBSCRIPTION_SYNC,
  // Claude subscription (per-user OAuth credential for the claude-code harness)
  ClaudeSubscriptionTools.CLAUDE_SUBSCRIPTION_CONNECT,
  ClaudeSubscriptionTools.CLAUDE_SUBSCRIPTION_STATUS,
  ClaudeSubscriptionTools.CLAUDE_SUBSCRIPTION_DISCONNECT,
  // GitHub Copilot (per-user token for the claude-code harness)
  GithubCopilotTools.GITHUB_COPILOT_CONNECT,
  GithubCopilotTools.GITHUB_COPILOT_STATUS,
  GithubCopilotTools.GITHUB_COPILOT_DISCONNECT,
  GithubCopilotTools.GITHUB_COPILOT_SHARE,
  // Secrets tools
  SecretsTools.SECRET_CREATE,
  SecretsTools.SECRET_LIST,
  SecretsTools.SECRET_DELETE,

  // File config tools (org-scoped S3 bucket configurations)
  FileConfigTools.FILE_CONFIG_CREATE,
  FileConfigTools.FILE_CONFIG_LIST,
  FileConfigTools.FILE_CONFIG_UPDATE,
  FileConfigTools.FILE_CONFIG_DELETE,
  FileConfigTools.FILE_OBJECTS_LIST,
  FileConfigTools.FILE_VTEX_MEDIA_LIST,
  FileConfigTools.FILE_OBJECT_DELETE,
  FileConfigTools.FILE_OBJECT_UPLOAD,

  // Org filesystem (shared public skill sets)
  ORG_FS_PUBLIC_SETS_SYNC,

  // Per-org GitHub repo → volume syncs
  OrgRepoSyncTools.ORG_REPO_SYNC_CREATE,
  OrgRepoSyncTools.ORG_REPO_SYNC_LIST,
  OrgRepoSyncTools.ORG_REPO_SYNC_UPDATE,
  OrgRepoSyncTools.ORG_REPO_SYNC_DELETE,
  OrgRepoSyncTools.ORG_REPO_SYNC_RUN,

  // Jira: served only on a Jira-triggered run's MCP endpoint (task-run-context.ts)
  JiraTools.JIRA_ISSUE_GET,
  JiraTools.JIRA_COMMENT_ADD,
  JiraTools.JIRA_ISSUE_TRANSITION,
  JiraTools.JIRA_ATTACHMENT_DOWNLOAD,
  JiraTools.JIRA_REMOTE_LINK_ADD,
  JiraTools.JIRA_ISSUE_CREATE,
  JiraTools.JIRA_ISSUE_SEARCH,

  // Object Storage tools
  ObjectStorageTools.LIST_OBJECTS,
  ObjectStorageTools.GET_OBJECT_METADATA,
  ObjectStorageTools.GET_PRESIGNED_URL,
  ObjectStorageTools.PUT_PRESIGNED_URL,
  ObjectStorageTools.DELETE_OBJECT,
  ObjectStorageTools.DELETE_OBJECTS,

  // Registry tools
  ...RegistryTools.tools,

  // VM tools (app-only)
  SandboxTools.SANDBOX_START,
  SandboxTools.SANDBOX_DELETE,
  SandboxTools.THREAD_SANDBOX_START,

  // GitHub App installations (app-only) — the one surface that is GitHub's own
  GitHubTools.GITHUB_LIST_USER_ORGS,

  // Git provider accounts + first-class repositories (app-only)
  GitTools.GIT_PROVIDER_CAPABILITIES,
  GitTools.GIT_ACCOUNT_LIST,
  GitTools.GIT_ACCOUNT_CONNECT_TOKEN,
  GitTools.GIT_ACCOUNT_DELETE,
  GitTools.REPOSITORY_LIST,
  GitTools.REPOSITORY_SEARCH,
  GitTools.REPOSITORY_LINK,
  GitTools.REPOSITORY_CREATE_FROM_TEMPLATE,
  GitTools.REPOSITORY_UPDATE,
  GitTools.REPOSITORY_DEPLOYS_LIST,
  GitTools.REPOSITORY_DELETE,
  GitTools.REPOSITORY_SEARCH_BRANCHES,
  GitTools.REPOSITORY_READ_FILE,
  GitTools.REPOSITORY_COMMIT_FILES,

  // Change requests — pull requests on GitHub, merge requests on GitLab (app-only)
  ChangeRequestTools.CHANGE_REQUEST_STATE,
  ChangeRequestTools.CHANGE_REQUEST_LAST_MERGED,
  ChangeRequestTools.CHANGE_REQUEST_LIST_OPEN,
  ChangeRequestTools.CHANGE_REQUEST_DEPLOYMENT,
  ChangeRequestTools.CHANGE_REQUEST_CHECK_LOG,
  ChangeRequestTools.CHANGE_REQUEST_OPEN,
  ChangeRequestTools.CHANGE_REQUEST_MERGE,

  // Search tools
  SearchTools.GLOBAL_SEARCH,
] as const satisfies { name: ToolName }[];

/**
 * Tuple type of the core tools, preserving each tool's concrete Zod
 * input/output schema types (unlike the widened `RegistrableTool`). Type-only
 * consumers derive per-tool input/output types from this — see `./io-types`.
 * Import as `import type` only; importing as a value would pull the entire
 * server tool graph into a bundle.
 */
export type CoreTools = typeof CORE_TOOLS;

/**
 * Static name→tool map over the (static) tool set, built once at module load.
 * Shared by the REST dispatch/list endpoints and the MCP server.
 *
 * Values are widened to `RegistrableTool` (a uniform shape with
 * `execute(unknown, ctx)`) — the concrete per-tool tuple types form a union of
 * functions with incompatible parameters that can't be called generically. This
 * map is the single boundary where that widening happens.
 */
export const TOOL_BY_NAME: Map<string, RegistrableTool> = new Map(
  (CORE_TOOLS as unknown as RegistrableTool[]).map((tool) => [tool.name, tool]),
);

/**
 * Names a tool answered to before it was renamed.
 *
 * A tool name is a wire identifier: an external MCP client, a saved harness
 * config or a stored allowlist can all name one, and a rename in this repo
 * updates none of them. So the old name keeps RESOLVING while only the current
 * one is ADVERTISED — hence a second map rather than extra entries in
 * `TOOL_BY_NAME`, which every listing iterates and would otherwise show each
 * renamed tool twice (and register it twice on the MCP server).
 *
 * Renaming a tool also moves its permission resource; the other half of that is
 * the renamed tool's own `ctx.access.check(current, legacy)`.
 *
 * Entries are removed once the old name has been out of use for a release.
 */
const LEGACY_TOOL_NAMES: Record<string, string> = {
  COMMERCE_DISCOVERY_SETUP: "REPORTS_SETUP",
  COMMERCE_DISCOVERY_RUN: "REPORTS_RUN",
  COMMERCE_DISCOVERY_BIND: "REPORTS_BIND",
  COMMERCE_DISCOVERY_CONNECTION_STATUS: "REPORTS_CONNECTION_STATUS",
};

/** A tool by its current name, or by one it used to answer to. */
export function resolveToolByName(name: string): RegistrableTool | undefined {
  const current = TOOL_BY_NAME.get(name);
  if (current) return current;
  const renamed = LEGACY_TOOL_NAMES[name];
  return renamed ? TOOL_BY_NAME.get(renamed) : undefined;
}

/**
 * An MCP server exposing just the named management tools — no prompts, no
 * resources.
 *
 * For a machine consumer that needs a handful of tools and pays for the rest in
 * context: the whole management surface is ~200 tools, and a harness handed all
 * of them has to find the two it was told to call inside that list. Unknown
 * names are skipped rather than thrown on, so a renamed tool degrades to a
 * missing tool instead of a dead endpoint.
 */
export const toolSubsetMCP = (
  name: string,
  toolNames: readonly string[],
  /** Tools Claude Code keeps in every prompt; the rest wait for tool search. */
  alwaysLoad: ReadonlySet<string> = new Set(),
): McpServer => {
  const server = new McpServer(
    { name, version: "1.0.0" },
    {
      capabilities: { tools: {} },
      jsonSchemaValidator: sharedJsonSchemaValidator,
    },
  );
  for (const toolName of toolNames) {
    const tool = resolveToolByName(toolName);
    if (!tool) {
      console.warn(`[${name}] unknown tool "${toolName}" — not registered`);
      continue;
    }
    const { config, handler } = getToolRegistration(tool);
    server.registerTool(
      tool.name,
      alwaysLoad.has(tool.name)
        ? {
            ...config,
            _meta: { ...config._meta, "anthropic/alwaysLoad": true },
          }
        : config,
      handler,
    );
  }
  return server;
};

export const managementMCP = () => {
  // Create MCP server directly
  const server = new McpServer(
    { name: "mcp-cms-management", version: "1.0.0" },
    {
      capabilities: { tools: {}, prompts: {}, resources: {} },
      jsonSchemaValidator: sharedJsonSchemaValidator,
    },
  );

  // Register each tool from its shared, prebuilt registration (config carries
  // the prebuilt Zod schemas; the handler reads ctx from the ALS store at call
  // time rather than capturing it). Only the map insertion is per-request.
  for (const tool of TOOL_BY_NAME.values()) {
    const { config, handler } = getToolRegistration(tool);
    server.registerTool(tool.name, config, handler);
  }

  // Register action prompts
  const prompts = getPrompts();
  for (const prompt of prompts) {
    const argsSchema = prompt.arguments?.length
      ? Object.fromEntries(
          prompt.arguments.map((a) => {
            const base = a.required ? z.string() : z.string().optional();
            return [
              a.name,
              a.description ? base.describe(a.description) : base,
            ];
          }),
        )
      : undefined;

    server.registerPrompt(
      prompt.name,
      {
        title: prompt.title,
        description: prompt.description,
        ...(argsSchema ? { argsSchema } : {}),
      },
      (args) => {
        const text =
          typeof prompt.text === "function"
            ? prompt.text((args ?? {}) as Record<string, string | undefined>)
            : prompt.text;
        return {
          messages: [
            {
              role: "user" as const,
              content: { type: "text" as const, text },
            },
          ],
        };
      },
    );
  }

  // Register reference resources
  const resources = getResources();
  for (const resource of resources) {
    server.resource(
      resource.name,
      resource.uri,
      {
        description: resource.description,
        mimeType: resource.mimeType ?? "text/markdown",
      },
      async (uri) => {
        const resourceUri = typeof uri === "string" ? uri : uri.href;
        return {
          contents: [
            {
              uri: resourceUri,
              mimeType: resource.mimeType ?? "text/markdown",
              text: resource.text,
            },
          ],
        };
      },
    );
  }

  return server;
};

/**
 * List management MCP tools in-process (no HTTP round-trip).
 * The self MCP endpoint requires session auth, so hydrating its tool list
 * via HTTP fails on a cold NATS cache. This bypasses HTTP entirely by
 * connecting a client to the management server over InMemoryTransport.
 */
export async function listManagementTools(): Promise<McpTool[]> {
  const server = managementMCP();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: "tools-hydration", version: "1.0.0" },
    { jsonSchemaValidator: sharedJsonSchemaValidator },
  );
  try {
    await client.connect(clientTransport);
    const result = await client.listTools();
    return result.tools;
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
