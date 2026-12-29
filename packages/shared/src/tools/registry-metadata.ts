/**
 * Tool Registry
 *
 * Metadata for all management tools, used for:
 * - OAuth consent UI (displaying available permissions)
 * - API documentation
 * - Tool discovery
 * - Role permission selection
 *
 * This module is consumed by both the API and web apps. Keep it isomorphic:
 * do not import app runtime values.
 *
 * Keep ALL_TOOL_NAMES in sync with CORE_TOOLS in apps/api/src/tools/index.ts.
 * The API registry metadata test verifies they match.
 */

import { APP_DEFAULT_MEMBER_PERMISSIONS } from "../app-catalog";

// ============================================================================
// Types
// ============================================================================

/**
 * High-level categories for grouping tools in the UI
 */
export type ToolCategory =
  | "Organizations"
  | "Connections"
  | "Virtual MCPs"
  | "Threads"
  | "Monitoring"
  | "Users"
  | "API Keys"
  | "Tags"
  | "Experiments"
  | "AI Providers"
  | "Secrets"
  | "File Configs"
  | "Automations"
  | "Object Storage"
  | "Registry"
  | "GitHub"
  | "Git"
  | "VM"
  | "Search"
  | "Task Board"
  | "Jira"
  | "Blog"
  | "Chat";

/**
 * All tool names - keep in sync with CORE_TOOLS in apps/api/src/tools/index.ts
 */
const ALL_TOOL_NAMES = [
  // Organization tools
  "ORGANIZATION_CREATE",
  "ORGANIZATION_LIST",
  "ORGANIZATION_GET",
  "ORGANIZATION_UPDATE",
  "ORGANIZATION_DELETE",
  "ORGANIZATION_SETTINGS_GET",
  "ORGANIZATION_SETTINGS_UPDATE",
  "ORGANIZATION_BLOCKS_EDITOR_SET",
  "ORGANIZATION_PLAN_OBJECTIVE_SET",
  "ORGANIZATION_PLAN_OBJECTIVE_FIND",
  "ORGANIZATION_INGESTION_CONSENT_GET",
  "ORGANIZATION_INGESTION_CONSENT_SET",
  "PLAN_CASE_NEXT_QUESTION",
  "PLAN_GOAL_LIST",
  "PLAN_GOAL_CREATE",
  "PLAN_GOAL_UPDATE",
  "PLAN_GOAL_ARCHIVE",
  "PLAN_ACTIVE_GOAL_SET",
  "PLAN_GOAL_CASE_RECORD",
  "PLAN_GOAL_CASES",
  "PLAN_GOAL_SUGGEST",
  "ORGANIZATION_HAS_SITE",
  "SITE_SLUG_CHECK",
  "BLOG_SITE_GROUND",
  "BLOG_SITE_CATALOGUE",
  "BLOG_BRAND_EXTRACT",
  "BLOG_BRAND_ENRICH",
  "BLOG_CONTEXT_EXTRACT",
  "BLOG_FORMAT_SUGGEST",
  "BLOG_POST_DRAFT",
  "BLOG_POST_ILLUSTRATE",
  "BLOG_LINK_SUGGEST",
  "BLOG_CAMPAIGN_SUGGEST",
  "ORGANIZATION_DOMAIN_LIST",
  "ORGANIZATION_DOMAIN_ADD",
  "ORGANIZATION_DOMAIN_UPDATE",
  "ORGANIZATION_DOMAIN_VERIFY",
  "ORGANIZATION_DOMAIN_REMOVE",
  "ORGANIZATION_JOIN_REQUEST_LIST",
  "ORGANIZATION_JOIN_REQUEST_APPROVE",
  "ORGANIZATION_JOIN_REQUEST_DENY",
  "ORGANIZATION_INVITE_LINK_CREATE",
  "ORGANIZATION_INVITE_LINK_LIST",
  "ORGANIZATION_INVITE_LINK_REVOKE",
  "ORGANIZATION_MEMBER_ADD",
  "ORGANIZATION_MEMBER_REMOVE",
  "ORGANIZATION_MEMBER_LIST",
  "ORGANIZATION_MEMBER_UPDATE_ROLE",
  "ORGANIZATION_ROLE_GET",
  "ORGANIZATION_ROLE_CREATE",
  "ORGANIZATION_ROLE_UPDATE",
  "ORGANIZATION_BILLING_CHECKOUT_START",
  "ORGANIZATION_BILLING_GET",
  "ORGANIZATION_BILLING_PORTAL",
  "ORGANIZATION_BILLING_PLAN_PRICES",
  // Legacy deco.cx infra billing
  "INFRA_BILLING_SITES_LIST",
  "INFRA_BILLING_GET",
  "INFRA_BILLING_PORTAL",
  // Customer data lake
  "CUSTOMER_LAKE_QUERY",
  // Site analytics
  "ANALYTICS_INSTALL",
  // Connection tools
  "COLLECTION_CONNECTIONS_CREATE",
  "COLLECTION_CONNECTIONS_LIST",
  "COLLECTION_CONNECTIONS_GET",
  "COLLECTION_CONNECTIONS_UPDATE",
  "COLLECTION_CONNECTIONS_DELETE",
  "CONNECTION_TEST",
  "CONNECTION_TOOLS_SEARCH",
  "CONNECTION_TOOL_CALL",
  "REPORTS_SETUP",
  "REPORTS_RUN",
  "REPORTS_BIND",
  "REPORTS_CONNECTION_STATUS",
  "REPORTS_SET_REPOSITORY",
  "PLAN_DIAGNOSIS_SETUP",
  "PLAN_DIAGNOSIS_STATUS",
  "PLAN_UX_SITE_PROFILE_GET",
  "PLAN_UX_SITE_PROFILE_UPDATE",
  "PLAN_UX_SITE_SOURCES_DETECT",
  "PLAN_UX_STORE_VIEW",
  "PLAN_UX_SITE_RUN_LIST",
  "PLAN_UX_SITE_RUN_GET",
  "PLAN_UX_DIAGNOSIS_LIST",
  "PLAN_UX_DIAGNOSIS_GET",
  "PLAN_UX_OPPORTUNITY_GET",
  "PLAN_UX_DOSSIER_GET",
  "PLAN_UX_HYPOTHESIS_STATUS_UPDATE",
  "PLAN_UX_QUEUE_LIST",
  "PLAN_UX_KNOWLEDGE_LIST",
  "PLAN_UX_KNOWLEDGE_UPSERT",
  "PLAN_UX_KNOWLEDGE_ACTIVE_SET",
  "PLAN_UX_DIAGNOSIS_START",
  "PLAN_UX_HYPOTHESES_VERIFY",
  // Virtual MCP tools
  "COLLECTION_VIRTUAL_MCP_CREATE",
  "COLLECTION_VIRTUAL_MCP_LIST",
  "COLLECTION_VIRTUAL_MCP_GET",
  "COLLECTION_VIRTUAL_MCP_UPDATE",
  "COLLECTION_VIRTUAL_MCP_DELETE",
  // Monitoring tools
  "MONITORING_HEATMAP",
  "MONITORING_LOG_GET",
  "MONITORING_LOGS_LIST",
  "MONITORING_STATS",
  "MONITORING_THREAD_USAGE",
  // API Key tools
  "API_KEY_CREATE",
  "API_KEY_LIST",
  "API_KEY_UPDATE",
  "API_KEY_DELETE",
  // User tools
  "USER_GET",
  "USER_MODEL_PREFERENCES_GET",
  "USER_MODEL_PREFERENCES_UPDATE",
  // Project draft tools
  "PROJECT_DRAFT_LIST",
  "PROJECT_DRAFT_ADD",
  "PROJECT_DRAFT_UPDATE",
  "PROJECT_DRAFT_REMOVE",
  // Project sidebar tools
  "SIDEBAR_GET",
  "PROJECT_FOLDERS_SET",
  "SIDEBAR_PREFERENCES_SET",
  // Thread tools
  "COLLECTION_THREADS_CREATE",
  "COLLECTION_THREADS_LIST",
  "COLLECTION_THREADS_GET",
  "COLLECTION_THREADS_UPDATE",
  "COLLECTION_THREADS_DELETE",
  "COLLECTION_THREAD_MESSAGES_LIST",
  // Tag tools
  "TAGS_LIST",
  "TAGS_CREATE",
  "TAGS_DELETE",
  "MEMBER_TAGS_GET",
  "MEMBER_TAGS_SET",
  // Experiment tools
  "EXPERIMENT_LIST",
  "EXPERIMENT_GET",
  "EXPERIMENT_CREATE",
  "EXPERIMENT_SUGGEST",
  "EXPERIMENT_IMPLEMENT",
  "EXPERIMENT_IMPLEMENT_LOCAL",
  "EXPERIMENT_PREVIEW_SYNC_LOCAL",
  "EXPERIMENT_UPDATE",
  "EXPERIMENT_DELETE",
  "EXPERIMENT_RESULTS",
  // Automation tools
  "AUTOMATION_CREATE",
  "AUTOMATION_GET",
  "AUTOMATION_LIST",
  "AUTOMATION_UPDATE",
  "AUTOMATION_DELETE",
  "AUTOMATION_TRIGGER_ADD",
  "AUTOMATION_TRIGGER_REMOVE",
  "AUTOMATION_TRIGGER_ROTATE_TOKEN",
  "AUTOMATION_RUN",
  "AUTOMATION_RUN_STATS",
  "AUTOMATION_DEX_CHANNELS_GET",
  "AUTOMATION_DEX_CHANNELS_SET",
  // Virtual MCP plugin config and pinned views tools
  "VIRTUAL_MCP_PINNED_VIEWS_UPDATE",
  "VIRTUAL_MCP_LAST_USED_LIST",
  "PROJECT_FOLDER_ENSURE",

  // Ai providers tools
  "AI_PROVIDERS_LIST",
  "AI_PROVIDERS_LIST_MODELS",
  "AI_PROVIDERS_ACTIVE",
  "AI_PROVIDER_KEY_CREATE",
  "AI_PROVIDER_KEY_LIST",
  "AI_PROVIDER_KEY_DELETE",
  "AI_PROVIDER_KEY_UPDATE",
  "AI_PROVIDER_KEY_PREVIEW",
  "AI_PROVIDER_OAUTH_URL",
  "AI_PROVIDER_OAUTH_EXCHANGE",
  "AI_PROVIDER_PROVISION_KEY",
  "AI_PROVIDER_TOPUP_URL",
  "AI_PROVIDER_CREDITS",
  "AI_PLAN_ENTITLEMENTS",
  "AI_PLAN_LIST",
  "AI_PLAN_SET",
  "AI_PLAN_INVOICE_UPGRADE",
  "AI_CREDITS_INVOICE_STATUS",
  "AI_CREDITS_INVOICE_TOPUP",

  // Claude subscription (per-user OAuth credential for the claude-code harness)
  "CODEX_SUBSCRIPTION_CONNECT",
  "CODEX_SUBSCRIPTION_STATUS",
  "SUBSCRIPTION_USAGE_GET",
  "CODEX_SUBSCRIPTION_DISCONNECT",
  "CODEX_SUBSCRIPTION_SYNC",
  "CLAUDE_SUBSCRIPTION_CONNECT",
  "CLAUDE_SUBSCRIPTION_STATUS",
  "CLAUDE_SUBSCRIPTION_DISCONNECT",

  // GitHub Copilot (per-user token for the claude-code harness)
  "GITHUB_COPILOT_CONNECT",
  "GITHUB_COPILOT_STATUS",
  "GITHUB_COPILOT_DISCONNECT",
  "GITHUB_COPILOT_SHARE",

  // Secrets vault tools
  "SECRET_CREATE",
  "SECRET_LIST",
  "SECRET_DELETE",

  // File config tools (org-scoped S3 bucket configurations)
  "FILE_CONFIG_CREATE",
  "FILE_CONFIG_LIST",
  "FILE_CONFIG_UPDATE",
  "FILE_CONFIG_DELETE",
  "FILE_OBJECTS_LIST",
  "FILE_VTEX_MEDIA_LIST",
  "FILE_OBJECT_DELETE",
  "FILE_OBJECT_UPLOAD",

  // Org filesystem (shared public skill sets)
  "ORG_FS_PUBLIC_SETS_SYNC",

  // Per-org GitHub repo → volume syncs
  "ORG_REPO_SYNC_CREATE",
  "ORG_REPO_SYNC_LIST",
  "ORG_REPO_SYNC_UPDATE",
  "ORG_REPO_SYNC_DELETE",
  "ORG_REPO_SYNC_RUN",

  // Jira: what a run reaches the org's Jira site with
  "JIRA_ISSUE_GET",
  "JIRA_COMMENT_ADD",
  "JIRA_ISSUE_TRANSITION",
  "JIRA_ATTACHMENT_DOWNLOAD",
  "JIRA_REMOTE_LINK_ADD",
  "JIRA_ISSUE_CREATE",
  "JIRA_ISSUE_SEARCH",

  // Object Storage tools
  "LIST_OBJECTS",
  "GET_OBJECT_METADATA",
  "GET_PRESIGNED_URL",
  "PUT_PRESIGNED_URL",
  "DELETE_OBJECT",
  "DELETE_OBJECTS",

  // Registry tools
  "COLLECTION_REGISTRY_APP_LIST",
  "COLLECTION_REGISTRY_APP_GET",
  "COLLECTION_REGISTRY_APP_VERSIONS",
  "COLLECTION_REGISTRY_APP_FILTERS",
  "REGISTRY_ITEM_LIST",
  "REGISTRY_ITEM_SEARCH",
  "REGISTRY_ITEM_GET",
  "REGISTRY_ITEM_VERSIONS",
  "REGISTRY_ITEM_FILTERS",

  // VM tools (app-only)
  "SANDBOX_START",
  "SANDBOX_DELETE",
  "THREAD_SANDBOX_START",

  // GitHub App installations (app-only)
  "GITHUB_LIST_USER_ORGS",

  // Git provider accounts + repositories (app-only)
  "GIT_PROVIDER_CAPABILITIES",
  "GIT_ACCOUNT_LIST",
  "GIT_ACCOUNT_CONNECT_TOKEN",
  "GIT_ACCOUNT_DELETE",
  "REPOSITORY_LIST",
  "REPOSITORY_SEARCH",
  "REPOSITORY_LINK",
  "REPOSITORY_CREATE_FROM_TEMPLATE",
  "REPOSITORY_UPDATE",
  "REPOSITORY_DEPLOYS_LIST",
  "REPOSITORY_DELETE",
  "REPOSITORY_SEARCH_BRANCHES",
  "REPOSITORY_READ_FILE",
  "REPOSITORY_COMMIT_FILES",

  // Change requests — pull requests on GitHub, merge requests on GitLab (app-only)
  "CHANGE_REQUEST_STATE",
  "CHANGE_REQUEST_LAST_MERGED",
  "CHANGE_REQUEST_LIST_OPEN",
  "CHANGE_REQUEST_DEPLOYMENT",
  "CHANGE_REQUEST_CHECK_LOG",
  "CHANGE_REQUEST_OPEN",
  "CHANGE_REQUEST_MERGE",

  // Search tools
  "GLOBAL_SEARCH",

  // Task board tools
  "TASK_BOARD_ITEM_CREATE",
  "TASK_BOARD_ITEM_LIST",
  "TASK_BOARD_ITEM_UPDATE",
  "TASK_BOARD_ITEM_DELETE",
  "TASK_BOARD_PROMPT_LIST",
  "TASK_BOARD_PROMPT_UPSERT",
  "TASK_BOARD_PROMPT_DELETE",
  "TASK_BOARD_ITEM_PRS_GET",
  "TASK_BOARD_PREVIEW_PROBE",
  "TASK_BOARD_ITEM_RERUN",
  "TASK_BOARD_RUN_REVIEWER",
  "TASK_BOARD_RESOLVE_CONFLICT",
  "TASK_BOARD_REVIEW_DECISION",
  "TASK_BOARD_PROMOTE_TO_PRODUCTION",
  "TASK_BOARD_ACTIVITY_LIST",
  "TASK_BOARD_COMMENT_LIST",
  "TASK_BOARD_COMMENT_CREATE",
  "TASK_BOARD_COMMENT_UPDATE",
  "TASK_BOARD_COMMENT_DELETE",
  "TASK_BOARD_DISMISSED_LIST",
  "TASK_BOARD_DISMISSED_RESTORE",
  "TASK_BOARD_SPRINT_LIST",
  "TASK_BOARD_SPRINT_CREATE",
  "TASK_BOARD_SPRINT_UPDATE",
  "TASK_BOARD_SPRINT_START",
  "TASK_BOARD_SPRINT_COMPLETE",
  "TASK_BOARD_SPRINT_DELETE",
  "TASK_BOARD_ADMIN_ORG_LIST",
  "TASK_BOARD_DELIVERY",
  "TASK_BOARD_OPERATION",
  "TASK_BOARD_OPERATION_TASKS",
  "TASK_BOARD_REWORK",
  "TASK_BOARD_SPRINTS",
  "TASK_BOARD_STUCK",
  "TASK_BOARD_COST",
  "TASK_BOARD_QUALITY",
  "TASK_BOARD_ERRORS",
  "TASK_BOARD_TENANTS",
  "DEMO_BOARD_CAPTURE",
  "DEMO_BOARD_RESET",
  "DEMO_BOARD_STATUS",
  "THREAD_ANALYTICS_ORG_LIST",
  "THREAD_ANALYTICS_LIVE",
  "THREAD_ANALYTICS_USAGE",
  "THREAD_ANALYTICS_ERRORS",
  "TASK_ADD_REPO",
  "generate_image",
  "generate_text",
  "web_search",
  "deep_research",
  "suggest_task",
  "preview_navigate",
  "update_interests",
  "NOTIFICATION_LIST",
  "NOTIFICATION_MARK_READ",
  "NOTIFICATION_SUBSCRIPTION_SET",
  "NOTIFICATION_SUBSCRIPTION_LIST",
  "ALERTS_LIST",
  "ALERT_ACK",
  "ALERT_RULES_LIST",
  "ALERT_RULE_UPDATE",
  "PERMISSION_REQUEST_CREATE",
  "PERMISSION_REQUEST_GET",
  "PERMISSION_REQUEST_LIST",
  "PERMISSION_REQUEST_DECIDE",
  "PERMISSION_REQUEST_CLAIM_KEY",
  "PERMISSION_REQUEST_GRANT_CONNECTION",
  "PERMISSION_REQUEST_CONNECTION_GRANTEE",
  "PERMISSION_REQUEST_ANNOUNCE_CONNECTION",
  "CHANNEL_ACCOUNT_CLAIM_GET",
  "CHANNEL_ACCOUNT_CONNECT",
  "CHANNEL_ACCOUNT_LIST",
  "CHANNEL_ACCOUNT_DISCONNECT",
  "CHANNELS_CONNECTION_CREATE",
  "CHANNELS_CONNECTION_ADD",
  "CHANNELS_CONNECTION_ROTATE_TOKEN",
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONNECTION_DELETE",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_MESSAGE_FEED",
  "CHANNELS_ACTION_LIST",
  "CHANNELS_EVENT_LIST",
  "CHANNELS_ACTION_CALL",
  "CHANNELS_ACTION_SEND",
  "CHANNELS_FOLLOW_UP_SCHEDULE",
  "CHANNELS_LABEL_LIST",
  "CHANNELS_LABEL_CREATE",
  "CHANNELS_LABEL_DELETE",
  "CHANNELS_CONVERSATION_LABEL",
  "CHANNELS_LABEL_RULE_LIST",
  "CHANNELS_LABEL_RULE_SAVE",
  "CHANNELS_LABEL_RULE_DELETE",
  "CHANNELS_LABEL_RULE_TRUST_SET",
  "CHANNELS_CONVERSATION_DISPATCHER_SET",
  "CHANNELS_CONNECTION_POLICY_GET",
  "CHANNELS_CONNECTION_POLICY_SET",
  "CHANNELS_SHARE_KEY_CREATE",
  "CHANNELS_SHARE_KEY_LIST",
  "CHANNELS_SHARE_KEY_REVOKE",
] as const;

/**
 * ToolName type derived from ALL_TOOL_NAMES
 */
export type ToolName = (typeof ALL_TOOL_NAMES)[number];

/**
 * Metadata for a single MCP management tool — name, description, category, and danger flag.
 */
export interface ToolMetadata {
  name: ToolName;
  description: string;
  category: ToolCategory;
  dangerous?: boolean; // Requires extra confirmation
}

// ============================================================================
// Tool Metadata (static - no server imports)
// ============================================================================

/**
 * All management tools with metadata
 * Defined statically to avoid importing server-side tool implementations
 */
export const MANAGEMENT_TOOLS: ToolMetadata[] = [
  // Organization tools
  {
    name: "ORGANIZATION_CREATE",
    description: "Create a new organization",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_LIST",
    description: "List organizations",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_GET",
    description: "View organization details",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_UPDATE",
    description: "Update organization",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_DELETE",
    description: "Delete organization",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_SETTINGS_GET",
    description: "View organization settings",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_SETTINGS_UPDATE",
    description: "Update organization settings",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_BLOCKS_EDITOR_SET",
    description: "Switch the organization's blocks editor",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_PLAN_OBJECTIVE_SET",
    description: "Set the store goal shown on the Plan page",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_PLAN_OBJECTIVE_FIND",
    description:
      "Find the store goal in what the brand's people wrote and said",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_INGESTION_CONSENT_GET",
    description: "See whether store data may be ingested, and who decided",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_INGESTION_CONSENT_SET",
    description: "Allow or stop the ingestion of store data",
    category: "Organizations",
  },
  {
    name: "PLAN_CASE_NEXT_QUESTION",
    description: "Pick the next question of the Plan page's guided intro",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_LIST",
    description: "List the organization's Plan goals",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_CREATE",
    description: "Add a Plan goal",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_UPDATE",
    description: "Reword a Plan goal",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_ARCHIVE",
    description: "Archive a Plan goal",
    category: "Organizations",
  },
  {
    name: "PLAN_ACTIVE_GOAL_SET",
    description: "Pick the Plan goal you work toward",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_CASE_RECORD",
    description: "Record which Plan goal a business case went toward",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_CASES",
    description: "List the business cases toward a Plan goal",
    category: "Organizations",
  },
  {
    name: "PLAN_GOAL_SUGGEST",
    description:
      "Suggest Plan goals from what the brand's people wrote and said",
    category: "Organizations",
  },
  {
    name: "BLOG_SITE_GROUND",
    description:
      "Read the site's connected systems once, for the generators that follow",
    category: "Blog",
  },
  {
    name: "BLOG_SITE_CATALOGUE",
    description:
      "Turn a grounding pass's raw output into the store's catalogue",
    category: "Blog",
  },
  {
    name: "BLOG_BRAND_EXTRACT",
    description:
      "Infer a brand's identity (name, audience, values, competitors) from a site",
    category: "Blog",
  },
  {
    name: "BLOG_BRAND_ENRICH",
    description:
      "Research a brand on the web and drop the claims its evidence does not support",
    category: "Blog",
  },
  {
    name: "BLOG_CONTEXT_EXTRACT",
    description:
      "Infer a blog's writing context (tone, dos and don'ts) from a site",
    category: "Blog",
  },
  {
    name: "BLOG_FORMAT_SUGGEST",
    description: "Name the post formats a blog writes in",
    category: "Blog",
  },
  {
    name: "BLOG_CAMPAIGN_SUGGEST",
    description:
      "Propose campaigns from a seed, grounded in the site's systems",
    category: "Blog",
  },
  {
    name: "BLOG_POST_DRAFT",
    description: "Write a blog post from a theme and a format",
    category: "Blog",
  },
  {
    name: "BLOG_POST_ILLUSTRATE",
    description:
      "Draw a drafted post's images, conditioned on the product's own photographs",
    category: "Blog",
  },
  {
    name: "BLOG_LINK_SUGGEST",
    description: "Propose internal links from a post to the site's other posts",
    category: "Blog",
  },
  {
    name: "ORGANIZATION_DOMAIN_LIST",
    description: "List organization domain claims",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_DOMAIN_ADD",
    description: "Claim an email domain for the organization",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_DOMAIN_UPDATE",
    description: "Set a domain's join mode",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_DOMAIN_VERIFY",
    description: "Verify a domain via DNS TXT record",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_DOMAIN_REMOVE",
    description: "Remove an organization domain claim",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_JOIN_REQUEST_LIST",
    description: "List pending requests to join the organization",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_JOIN_REQUEST_APPROVE",
    description: "Approve a request to join the organization",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_JOIN_REQUEST_DENY",
    description: "Deny a request to join the organization",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_INVITE_LINK_CREATE",
    description: "Create a 24-hour link that lets anyone join the organization",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_INVITE_LINK_LIST",
    description: "List active invite links",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_INVITE_LINK_REVOKE",
    description: "Revoke an invite link",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_MEMBER_ADD",
    description: "Add members",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_MEMBER_REMOVE",
    description: "Remove members",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_MEMBER_LIST",
    description: "List members",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_MEMBER_UPDATE_ROLE",
    description: "Update member roles",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_ROLE_GET",
    description: "Read a custom role's permissions",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_ROLE_CREATE",
    description: "Create a custom role",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_ROLE_UPDATE",
    description: "Edit a custom role's permissions",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_BILLING_CHECKOUT_START",
    description: "Start the org subscription checkout",
    category: "Organizations",
    dangerous: true,
  },
  {
    name: "ORGANIZATION_BILLING_GET",
    description: "Get the org's Stripe billing state",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_BILLING_PORTAL",
    description: "Open the Stripe billing portal",
    category: "Organizations",
  },
  {
    name: "ORGANIZATION_BILLING_PLAN_PRICES",
    description: "Read each plan's monthly price from Stripe",
    category: "Organizations",
  },
  // Legacy deco.cx infra billing
  {
    name: "INFRA_BILLING_SITES_LIST",
    description: "List the legacy deco.cx sites the org owns",
    category: "Organizations",
  },
  {
    name: "INFRA_BILLING_GET",
    description: "Get infra usage, plan and invoices for an owned site",
    category: "Organizations",
  },
  {
    name: "INFRA_BILLING_PORTAL",
    description: "Open the Stripe billing portal for an owned site",
    category: "Organizations",
  },
  {
    name: "CUSTOMER_LAKE_QUERY",
    description: "Run read-only SQL over the organization's data lake",
    category: "Monitoring",
  },
  {
    name: "ANALYTICS_INSTALL",
    description:
      "Delegate adding Deco Analytics to a site's code to the Super Agent",
    category: "Monitoring",
  },
  {
    name: "ORGANIZATION_HAS_SITE",
    description:
      "Whether this organization owns at least one legacy deco.cx site",
    category: "Organizations",
  },
  {
    name: "SITE_SLUG_CHECK",
    description: "Whether a site slug is free for a new site (read-only)",
    category: "Organizations",
  },
  // Connection tools
  {
    name: "COLLECTION_CONNECTIONS_CREATE",
    description: "Create connections",
    category: "Connections",
  },
  {
    name: "COLLECTION_CONNECTIONS_LIST",
    description: "List connections",
    category: "Connections",
  },
  {
    name: "COLLECTION_CONNECTIONS_GET",
    description: "View connection details",
    category: "Connections",
  },
  {
    name: "COLLECTION_CONNECTIONS_UPDATE",
    description: "Update connections",
    category: "Connections",
  },
  {
    name: "COLLECTION_CONNECTIONS_DELETE",
    description: "Delete connections",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CONNECTION_TEST",
    description: "Test connections",
    category: "Connections",
  },
  {
    name: "CONNECTION_TOOLS_SEARCH",
    description: "Search the tools of your connections",
    category: "Connections",
  },
  {
    name: "CONNECTION_TOOL_CALL",
    description: "Call a tool on one of your connections",
    category: "Connections",
  },
  {
    name: "REPORTS_SETUP",
    description: "Set up Deco Score",
    category: "Connections",
  },
  {
    name: "REPORTS_RUN",
    description: "Run Deco Score",
    category: "Connections",
  },
  {
    name: "REPORTS_BIND",
    description: "Bind Deco Score data source",
    category: "Connections",
  },
  {
    name: "REPORTS_CONNECTION_STATUS",
    description: "Read Deco Score connection status",
    category: "Connections",
  },
  {
    name: "REPORTS_SET_REPOSITORY",
    description: "Set the Deco Score repository",
    category: "Connections",
  },
  {
    name: "PLAN_DIAGNOSIS_SETUP",
    description: "Connect the Plan page's store diagnosis to BigQuery",
    category: "Connections",
  },
  {
    name: "PLAN_DIAGNOSIS_STATUS",
    description: "Read whether the Plan page's store diagnosis is set up",
    category: "Connections",
  },
  {
    name: "PLAN_UX_SITE_PROFILE_GET",
    description: "Read the store profile of the Plan page's diagnosis",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_SITE_PROFILE_UPDATE",
    description:
      "Set the store's domain and competitors for the Plan page's diagnosis",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_SITE_SOURCES_DETECT",
    description: "Find the store among the organization's site projects",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_STORE_VIEW",
    description: "Read the store at a glance on the Plan page",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_SITE_RUN_LIST",
    description: "List the store diagnosis runs",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_SITE_RUN_GET",
    description: "Read one store diagnosis run",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_DIAGNOSIS_LIST",
    description: "List the store diagnoses",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_DIAGNOSIS_GET",
    description: "Read one store diagnosis",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_OPPORTUNITY_GET",
    description: "Read one opportunity of the store diagnosis",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_DOSSIER_GET",
    description: "Read a hypothesis dossier",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_HYPOTHESIS_STATUS_UPDATE",
    description: "Approve or dismiss a store diagnosis hypothesis",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_QUEUE_LIST",
    description: "List the hypotheses approved for testing",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_KNOWLEDGE_LIST",
    description: "List the store diagnosis knowledge base",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_KNOWLEDGE_UPSERT",
    description: "Add or edit the store's knowledge",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_KNOWLEDGE_ACTIVE_SET",
    description: "Turn an entry of the store's knowledge on or off",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_DIAGNOSIS_START",
    description: "Start a store diagnosis run on the Plan page",
    category: "Organizations",
  },
  {
    name: "PLAN_UX_HYPOTHESES_VERIFY",
    description: "Verify a store diagnosis's hypotheses again",
    category: "Organizations",
  },
  // Virtual MCP tools
  {
    name: "COLLECTION_VIRTUAL_MCP_CREATE",
    description: "Create virtual MCPs",
    category: "Virtual MCPs",
  },
  {
    name: "COLLECTION_VIRTUAL_MCP_LIST",
    description: "List virtual MCPs",
    category: "Virtual MCPs",
  },
  {
    name: "COLLECTION_VIRTUAL_MCP_GET",
    description: "View virtual MCP details",
    category: "Virtual MCPs",
  },
  {
    name: "COLLECTION_VIRTUAL_MCP_UPDATE",
    description: "Update virtual MCPs",
    category: "Virtual MCPs",
  },
  {
    name: "COLLECTION_VIRTUAL_MCP_DELETE",
    description: "Delete virtual MCPs",
    category: "Virtual MCPs",
    dangerous: true,
  },
  // Monitoring tools
  {
    name: "MONITORING_HEATMAP",
    description: "View tool-call volume by agent and tool",
    category: "Monitoring",
  },
  {
    name: "MONITORING_LOG_GET",
    description: "View monitoring log details",
    category: "Monitoring",
  },
  {
    name: "MONITORING_LOGS_LIST",
    description: "List monitoring logs",
    category: "Monitoring",
  },
  {
    name: "MONITORING_STATS",
    description: "View monitoring statistics",
    category: "Monitoring",
  },
  {
    name: "MONITORING_THREAD_USAGE",
    description: "View per-thread token usage and cost",
    category: "Monitoring",
  },
  {
    name: "API_KEY_CREATE",
    description: "Create API key",
    category: "API Keys",
  },
  {
    name: "API_KEY_LIST",
    description: "List API keys",
    category: "API Keys",
  },
  {
    name: "API_KEY_UPDATE",
    description: "Update API key",
    category: "API Keys",
  },
  {
    name: "API_KEY_DELETE",
    description: "Delete API key",
    category: "API Keys",
    dangerous: true,
  },
  // User tools
  {
    name: "USER_GET",
    description: "Get a user by id",
    category: "Users",
  },
  {
    name: "USER_MODEL_PREFERENCES_GET",
    description: "Get the calling user's chat tier → model overrides",
    category: "Users",
  },
  {
    name: "USER_MODEL_PREFERENCES_UPDATE",
    description: "Set the calling user's chat tier → model overrides",
    category: "Users",
  },
  // Project draft tools
  {
    name: "PROJECT_DRAFT_LIST",
    description: "List a project's drafts",
    category: "Virtual MCPs",
  },
  {
    name: "PROJECT_DRAFT_ADD",
    description: "List a branch as a project's draft",
    category: "Virtual MCPs",
  },
  {
    name: "PROJECT_DRAFT_UPDATE",
    description: "Rename a project's draft",
    category: "Virtual MCPs",
  },
  {
    name: "PROJECT_DRAFT_REMOVE",
    description: "Take a draft off a project's list",
    category: "Virtual MCPs",
  },
  // Project sidebar tools
  {
    name: "SIDEBAR_GET",
    description:
      "Get the org's project folders and the caller's pins and hides",
    category: "Virtual MCPs",
  },
  {
    name: "PROJECT_FOLDERS_SET",
    description: "Replace the organization's project folders",
    category: "Virtual MCPs",
  },
  {
    name: "SIDEBAR_PREFERENCES_SET",
    description: "Set the calling member's pinned and hidden projects",
    category: "Users",
  },
  // Thread tools
  {
    name: "COLLECTION_THREADS_CREATE",
    description: "Create threads",
    category: "Threads",
  },
  {
    name: "COLLECTION_THREADS_LIST",
    description: "List threads",
    category: "Threads",
  },
  {
    name: "COLLECTION_THREADS_GET",
    description: "View thread details",
    category: "Threads",
  },
  {
    name: "COLLECTION_THREADS_UPDATE",
    description: "Update threads",
    category: "Threads",
  },
  {
    name: "COLLECTION_THREADS_DELETE",
    description: "Delete threads",
    category: "Threads",
    dangerous: true,
  },
  {
    name: "COLLECTION_THREAD_MESSAGES_LIST",
    description: "List thread messages",
    category: "Threads",
  },
  // Tag tools
  {
    name: "TAGS_LIST",
    description: "List organization tags",
    category: "Tags",
  },
  {
    name: "TAGS_CREATE",
    description: "Create organization tag",
    category: "Tags",
  },
  {
    name: "TAGS_DELETE",
    description: "Delete organization tag",
    category: "Tags",
    dangerous: true,
  },
  {
    name: "EXPERIMENT_LIST",
    description: "List a site's A/B experiments",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_GET",
    description: "Get one A/B experiment",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_CREATE",
    description: "Create an A/B experiment",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_SUGGEST",
    description: "Suggest an A/B experiment from a plain-language prompt",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_IMPLEMENT",
    description:
      "Delegate an experiment's frontend implementation to the Super Agent",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_PREVIEW_SYNC_LOCAL",
    description: "[local dev only] Preview a draft experiment on a local site",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_IMPLEMENT_LOCAL",
    description:
      "[local dev only] Write an experiment's hook + gate directly into a local site's source",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_UPDATE",
    description: "Update an A/B experiment",
    category: "Experiments",
  },
  {
    name: "EXPERIMENT_DELETE",
    description: "Delete an A/B experiment",
    category: "Experiments",
    dangerous: true,
  },
  {
    name: "EXPERIMENT_RESULTS",
    description: "A/B results for one experiment",
    category: "Experiments",
  },
  {
    name: "MEMBER_TAGS_GET",
    description: "Get member tags",
    category: "Tags",
  },
  {
    name: "MEMBER_TAGS_SET",
    description: "Set member tags",
    category: "Tags",
  },
  // Automation tools
  {
    name: "AUTOMATION_CREATE",
    description: "Create automation",
    category: "Automations",
  },
  {
    name: "AUTOMATION_GET",
    description: "View automation details",
    category: "Automations",
  },
  {
    name: "AUTOMATION_LIST",
    description: "List automations",
    category: "Automations",
  },
  {
    name: "AUTOMATION_UPDATE",
    description: "Update automation",
    category: "Automations",
  },
  {
    name: "AUTOMATION_DELETE",
    description: "Delete automation",
    category: "Automations",
    dangerous: true,
  },
  {
    name: "AUTOMATION_TRIGGER_ADD",
    description: "Add trigger to automation",
    category: "Automations",
  },
  {
    name: "AUTOMATION_TRIGGER_REMOVE",
    description: "Remove trigger from automation",
    category: "Automations",
  },
  {
    name: "AUTOMATION_TRIGGER_ROTATE_TOKEN",
    description: "Rotate the secret token for a webhook automation trigger",
    category: "Automations",
  },
  {
    name: "AUTOMATION_RUN",
    description: "Manually trigger an automation run",
    category: "Automations",
  },
  {
    name: "AUTOMATION_RUN_STATS",
    description: "View aggregated run counts and token/cost for an automation",
    category: "Automations",
  },
  {
    name: "AUTOMATION_DEX_CHANNELS_GET",
    description: "View where the built-in Dex automation answers",
    category: "Automations",
  },
  {
    name: "AUTOMATION_DEX_CHANNELS_SET",
    description: "Turn the built-in Dex automation on or off per channel",
    category: "Automations",
  },
  // Virtual MCP plugin config and pinned views tools
  {
    name: "VIRTUAL_MCP_PINNED_VIEWS_UPDATE",
    description: "Update virtual MCP pinned sidebar views",
    category: "Virtual MCPs",
  },
  {
    name: "VIRTUAL_MCP_LAST_USED_LIST",
    description: "Get last-used info for one or more virtual MCPs",
    category: "Virtual MCPs",
  },
  {
    name: "PROJECT_FOLDER_ENSURE",
    description: "Give a project's folder its shape, once",
    category: "Virtual MCPs",
  },
  {
    name: "AI_PROVIDERS_LIST",
    description: "List available AI providers",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDERS_LIST_MODELS",
    description: "List AI provider models",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDERS_ACTIVE",
    description: "List active AI providers",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_KEY_CREATE",
    description: "Store AI provider API key",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_KEY_LIST",
    description: "List AI provider API keys",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_KEY_DELETE",
    description: "Delete AI provider API key",
    category: "AI Providers",
    dangerous: true,
  },
  {
    name: "AI_PROVIDER_KEY_UPDATE",
    description: "Update AI provider API key label or credential",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_KEY_PREVIEW",
    description: "Get masked preview of AI provider API key",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_OAUTH_URL",
    description: "Get OAuth URL for provider",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_OAUTH_EXCHANGE",
    description: "Exchange OAuth code for API key",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_PROVISION_KEY",
    description: "Auto-provision API key for a provider",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_TOPUP_URL",
    description: "Get checkout URL to top up provider credits",
    category: "AI Providers",
  },
  {
    name: "CODEX_SUBSCRIPTION_CONNECT",
    description: "Link your ChatGPT subscription for Codex",
    category: "AI Providers",
  },
  {
    name: "SUBSCRIPTION_USAGE_GET",
    description: "Read your personal subscription usage and reset times",
    category: "AI Providers",
  },
  {
    name: "CODEX_SUBSCRIPTION_STATUS",
    description: "Whether your ChatGPT subscription is linked for Codex",
    category: "AI Providers",
  },
  {
    name: "CODEX_SUBSCRIPTION_DISCONNECT",
    description: "Unlink your ChatGPT subscription for Codex",
    category: "AI Providers",
  },
  {
    name: "CODEX_SUBSCRIPTION_SYNC",
    description: "Save credentials refreshed by your Codex runtime",
    category: "AI Providers",
  },
  {
    name: "CLAUDE_SUBSCRIPTION_CONNECT",
    description: "Link your own Claude subscription with a setup token",
    category: "AI Providers",
  },
  {
    name: "CLAUDE_SUBSCRIPTION_STATUS",
    description: "Whether your Claude subscription is linked, and since when",
    category: "AI Providers",
  },
  {
    name: "CLAUDE_SUBSCRIPTION_DISCONNECT",
    description: "Unlink your Claude subscription",
    category: "AI Providers",
  },
  {
    name: "GITHUB_COPILOT_CONNECT",
    description: "Link your own GitHub Copilot plan with a GitHub token",
    category: "AI Providers",
  },
  {
    name: "GITHUB_COPILOT_STATUS",
    description: "Whether your GitHub Copilot plan is linked, and since when",
    category: "AI Providers",
  },
  {
    name: "GITHUB_COPILOT_DISCONNECT",
    description: "Unlink your GitHub Copilot plan",
    category: "AI Providers",
  },
  {
    name: "GITHUB_COPILOT_SHARE",
    description: "Share your GitHub Copilot plan with the organization",
    category: "AI Providers",
  },
  {
    name: "AI_PROVIDER_CREDITS",
    description: "Get current credit balance for a provider",
    category: "AI Providers",
  },
  {
    name: "AI_PLAN_ENTITLEMENTS",
    description: "Get the org's plan, feature flags and AI usage bar",
    category: "AI Providers",
  },
  {
    name: "AI_PLAN_LIST",
    description: "List the plans an organization can move to",
    category: "AI Providers",
  },
  {
    name: "AI_PLAN_SET",
    description: "Change the organization's plan",
    category: "AI Providers",
  },
  {
    name: "AI_PLAN_INVOICE_UPGRADE",
    description: "Move the organization to a paid plan billed on its invoice",
    category: "AI Providers",
  },
  {
    name: "AI_CREDITS_INVOICE_STATUS",
    description: "Whether AI credits can go on the organization's invoice",
    category: "AI Providers",
  },
  {
    name: "AI_CREDITS_INVOICE_TOPUP",
    description: "Add AI credits billed on the organization's invoice",
    category: "AI Providers",
  },
  // Secrets tools
  {
    name: "SECRET_CREATE",
    description: "Create a secret in the credential vault",
    category: "Secrets",
  },
  {
    name: "SECRET_LIST",
    description: "List secrets visible to the caller (no values returned)",
    category: "Secrets",
  },
  {
    name: "SECRET_DELETE",
    description: "Delete a secret from the credential vault",
    category: "Secrets",
  },
  // File config tools
  {
    name: "FILE_CONFIG_CREATE",
    description: "Create an S3-compatible bucket configuration for the org",
    category: "File Configs",
  },
  {
    name: "FILE_CONFIG_LIST",
    description:
      "List S3 bucket configurations for the org (no creds returned)",
    category: "File Configs",
  },
  {
    name: "ORG_FS_PUBLIC_SETS_SYNC",
    description:
      "Re-sync the shared public skill-set volumes from their GitHub sources",
    category: "File Configs",
  },
  {
    name: "ORG_REPO_SYNC_CREATE",
    description: "Keep a GitHub repository mirrored into a new org-fs volume",
    category: "File Configs",
  },
  {
    name: "ORG_REPO_SYNC_LIST",
    description: "List the org's synced repositories and their sync status",
    category: "File Configs",
  },
  {
    name: "ORG_REPO_SYNC_UPDATE",
    description: "Update a synced repository's ref, paths, or enabled flag",
    category: "File Configs",
  },
  {
    name: "ORG_REPO_SYNC_DELETE",
    description: "Stop syncing a repository (already-synced files are kept)",
    category: "File Configs",
  },
  {
    name: "ORG_REPO_SYNC_RUN",
    description: "Sync a repository into its volume right now",
    category: "File Configs",
  },
  {
    name: "JIRA_ISSUE_GET",
    description: "Read a Jira issue on the board from a run",
    category: "Jira",
  },
  {
    name: "JIRA_COMMENT_ADD",
    description: "Comment on a Jira issue on the board from a run",
    category: "Jira",
  },
  {
    name: "JIRA_ISSUE_TRANSITION",
    description: "Move a Jira issue on the board to another status",
    category: "Jira",
  },
  {
    name: "JIRA_ATTACHMENT_DOWNLOAD",
    description:
      "Get a short-lived download URL for an attachment of a Jira issue",
    category: "Jira",
  },
  {
    name: "JIRA_REMOTE_LINK_ADD",
    description: "Link a pull request or deploy preview on a Jira issue",
    category: "Jira",
  },
  {
    name: "JIRA_ISSUE_CREATE",
    description: "Create a Jira issue on the board from a run",
    category: "Jira",
  },
  {
    name: "JIRA_ISSUE_SEARCH",
    description: "Search the Jira board's issues with JQL from a run",
    category: "Jira",
  },
  {
    name: "FILE_CONFIG_UPDATE",
    description:
      "Update an S3 bucket configuration, optionally rotating credentials",
    category: "File Configs",
  },
  {
    name: "FILE_CONFIG_DELETE",
    description: "Delete an S3 bucket configuration",
    category: "File Configs",
  },
  {
    name: "FILE_OBJECTS_LIST",
    description: "List existing objects in a configured bucket",
    category: "File Configs",
  },
  {
    name: "FILE_VTEX_MEDIA_LIST",
    description:
      "List the images and videos in a project's VTEX Multimedia gallery",
    category: "File Configs",
  },
  {
    name: "FILE_OBJECT_DELETE",
    description: "Delete an object from a configured bucket",
    category: "File Configs",
  },
  {
    name: "FILE_OBJECT_UPLOAD",
    description: "Upload images or videos from URLs into a configured bucket",
    category: "File Configs",
  },

  // Object Storage tools
  {
    name: "LIST_OBJECTS",
    description: "List objects in storage",
    category: "Object Storage",
  },
  {
    name: "GET_OBJECT_METADATA",
    description: "Get object metadata",
    category: "Object Storage",
  },
  {
    name: "GET_PRESIGNED_URL",
    description: "Generate download URL",
    category: "Object Storage",
  },
  {
    name: "PUT_PRESIGNED_URL",
    description: "Generate upload URL",
    category: "Object Storage",
  },
  {
    name: "DELETE_OBJECT",
    description: "Delete object",
    category: "Object Storage",
    dangerous: true,
  },
  {
    name: "DELETE_OBJECTS",
    description: "Delete multiple objects",
    category: "Object Storage",
    dangerous: true,
  },
  // Registry tools
  {
    name: "COLLECTION_REGISTRY_APP_LIST",
    description: "List registry apps",
    category: "Registry",
  },
  {
    name: "COLLECTION_REGISTRY_APP_GET",
    description: "Get registry app details",
    category: "Registry",
  },
  {
    name: "COLLECTION_REGISTRY_APP_VERSIONS",
    description: "List registry app versions",
    category: "Registry",
  },
  {
    name: "COLLECTION_REGISTRY_APP_FILTERS",
    description: "Get registry app filters",
    category: "Registry",
  },
  {
    name: "REGISTRY_ITEM_LIST",
    description: "List Deco registry items",
    category: "Registry",
  },
  {
    name: "REGISTRY_ITEM_SEARCH",
    description: "Search registry items",
    category: "Registry",
  },
  {
    name: "REGISTRY_ITEM_GET",
    description: "Get registry item details",
    category: "Registry",
  },
  {
    name: "REGISTRY_ITEM_VERSIONS",
    description: "List registry item versions",
    category: "Registry",
  },
  {
    name: "REGISTRY_ITEM_FILTERS",
    description: "Get registry item filters",
    category: "Registry",
  },
  {
    name: "SANDBOX_START",
    description: "Start a sandbox VM with dev server preview",
    category: "VM",
  },
  {
    name: "SANDBOX_DELETE",
    description: "Stop and delete a sandbox VM",
    category: "VM",
  },
  {
    name: "THREAD_SANDBOX_START",
    description: "Start or resume a chat's sandbox VM",
    category: "VM",
  },
  {
    name: "GITHUB_LIST_USER_ORGS",
    description: "List GitHub user's personal account and organizations",
    category: "GitHub",
  },
  // Git provider accounts + repositories
  {
    name: "GIT_PROVIDER_CAPABILITIES",
    description:
      "Which git providers this deployment can connect, with their connect URLs",
    category: "Git",
  },
  {
    name: "GIT_ACCOUNT_LIST",
    description: "List the git provider accounts connected to the organization",
    category: "Git",
  },
  {
    name: "GIT_ACCOUNT_CONNECT_TOKEN",
    description: "Connect a git provider account with an access token",
    category: "Git",
  },
  {
    name: "GIT_ACCOUNT_DELETE",
    description: "Disconnect a git provider account",
    category: "Git",
  },
  {
    name: "REPOSITORY_LIST",
    description: "List the repositories linked to the organization",
    category: "Git",
  },
  {
    name: "REPOSITORY_SEARCH",
    description: "Search the repositories an account can reach on its provider",
    category: "Git",
  },
  {
    name: "REPOSITORY_LINK",
    description: "Link a repository to the organization",
    category: "Git",
  },
  {
    name: "REPOSITORY_CREATE_FROM_TEMPLATE",
    description: "Create a site repository from a template and link it",
    category: "Git",
  },
  {
    name: "REPOSITORY_SEARCH_BRANCHES",
    description:
      "Search a repository's branches by name substring, on either provider",
    category: "Git",
  },
  {
    name: "REPOSITORY_READ_FILE",
    description: "Read one file's text at a branch or commit",
    category: "Git",
  },
  {
    name: "REPOSITORY_COMMIT_FILES",
    description:
      "Write files to a new or known branch in one commit, never the default branch",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_STATE",
    description:
      "Read a branch's change request with its CI runs, review state and comments",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_LAST_MERGED",
    description:
      "Read the most recently merged change request into a base branch",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_LIST_OPEN",
    description: "List a repository's open change requests",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_DEPLOYMENT",
    description: "Read a commit's deployment and its preview URL",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_CHECK_LOG",
    description: "Read one CI run's report for a change request",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_OPEN",
    description:
      "Propose a branch onto another, reusing the branch's existing change request",
    category: "Git",
  },
  {
    name: "CHANGE_REQUEST_MERGE",
    description: "Land a change request, reporting why it could not merge",
    category: "Git",
  },
  {
    name: "REPOSITORY_UPDATE",
    description:
      "Change a linked repository's settings, such as its sandbox image or whether the Monitor shows its deploys",
    category: "Git",
  },
  {
    name: "REPOSITORY_DEPLOYS_LIST",
    description: "List recent pushes to the monitored repositories",
    category: "Git",
  },
  {
    name: "REPOSITORY_DELETE",
    description: "Unlink a repository from the organization",
    category: "Git",
  },
  // Search tools
  {
    name: "GLOBAL_SEARCH",
    description:
      "Search across organization resources (currently threads). Returns a typed union of matches.",
    category: "Search",
  },
  // Task board tools
  {
    name: "TASK_BOARD_ITEM_CREATE",
    description: "Create task board item",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_ITEM_LIST",
    description: "List task board items",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_ITEM_UPDATE",
    description: "Update task board item",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_ITEM_DELETE",
    description: "Delete task board item",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_PROMPT_LIST",
    description:
      "List the instructions appended to the system prompt of the board's runs",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_PROMPT_UPSERT",
    description:
      "Set the instructions appended to the system prompt of the board's runs",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_PROMPT_DELETE",
    description: "Clear a board system prompt",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_ITEM_PRS_GET",
    description: "Get a task board item's linked pull requests with live state",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_PREVIEW_PROBE",
    description:
      "Check whether a pull request's deploy preview URL is currently reachable",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_ITEM_RERUN",
    description:
      "Re-run a task with the Super Agent, failing any run still holding it open",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_RUN_REVIEWER",
    description:
      "Run the Reviewer on a task even when the organization has automated review turned off",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_RESOLVE_CONFLICT",
    description:
      "Hand a task's conflicting pull request back to the Super Agent to resolve the merge conflict",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_REVIEW_DECISION",
    description:
      "Record a reviewer's decision (approve or request changes) for a task under review",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_PROMOTE_TO_PRODUCTION",
    description:
      "Merge a reviewed task's pull request and move the task to Done",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "NOTIFICATION_LIST",
    description: "List your unread notifications in this organization",
    category: "Task Board",
  },
  {
    name: "NOTIFICATION_MARK_READ",
    description: "Mark your notifications read",
    category: "Task Board",
  },
  {
    name: "NOTIFICATION_SUBSCRIPTION_SET",
    description: "Follow or unfollow a task board item",
    category: "Task Board",
  },
  {
    name: "NOTIFICATION_SUBSCRIPTION_LIST",
    description: "List the users following a task board item",
    category: "Task Board",
  },
  {
    name: "PERMISSION_REQUEST_CREATE",
    description: "Ask for permissions you lack and get a link to send",
    category: "Users",
  },
  {
    name: "PERMISSION_REQUEST_GET",
    description: "Read a permission request",
    category: "Users",
  },
  {
    name: "PERMISSION_REQUEST_LIST",
    description: "List your permission requests and the ones you can decide",
    category: "Users",
  },
  {
    name: "PERMISSION_REQUEST_DECIDE",
    description: "Approve or deny a permission request",
    category: "Users",
    dangerous: true,
  },
  {
    name: "PERMISSION_REQUEST_CLAIM_KEY",
    description: "Take the key an approved permission request minted for you",
    category: "Users",
  },
  {
    name: "PERMISSION_REQUEST_GRANT_CONNECTION",
    description: "Give a bot the connection it created, once you connect it",
    category: "Users",
    dangerous: true,
  },
  {
    name: "PERMISSION_REQUEST_CONNECTION_GRANTEE",
    description: "See which bot a connected connection would go to",
    category: "Users",
  },
  {
    name: "PERMISSION_REQUEST_ANNOUNCE_CONNECTION",
    description: "Tell a bot the connection it created is already connected",
    category: "Users",
  },
  {
    name: "CHANNEL_ACCOUNT_CLAIM_GET",
    description: "Read a link to connect a channel account",
    category: "Users",
  },
  {
    name: "CHANNEL_ACCOUNT_CONNECT",
    description: "Connect a channel account to you",
    category: "Users",
  },
  {
    name: "CHANNEL_ACCOUNT_LIST",
    description: "List the channel accounts connected to you",
    category: "Users",
  },
  {
    name: "CHANNEL_ACCOUNT_DISCONNECT",
    description: "Disconnect one of your channel accounts",
    category: "Users",
  },
  {
    name: "CHANNELS_CONNECTION_CREATE",
    description: "Connect a channel account and issue its ingestion token",
    category: "Connections",
  },
  {
    name: "CHANNELS_CONNECTION_ADD",
    description: "Add a channel with a channel key you were given",
    category: "Connections",
  },
  {
    name: "CHANNELS_CONNECTION_ROTATE_TOKEN",
    description: "Issue a new ingestion token for a channel connection",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_CONNECTION_LIST",
    description: "List the organization's channel connections",
    category: "Connections",
  },
  {
    name: "CHANNELS_CONNECTION_GET",
    description: "Get a channel connection with its counts and sync state",
    category: "Connections",
  },
  {
    name: "CHANNELS_CONNECTION_DELETE",
    description: "Delete a channel connection and everything it brought in",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_CONVERSATION_LIST",
    description: "List channel conversations",
    category: "Connections",
  },
  {
    name: "CHANNELS_MESSAGE_LIST",
    description: "Read a channel conversation's messages",
    category: "Connections",
  },
  {
    name: "CHANNELS_MESSAGE_SEARCH",
    description: "Search channel messages",
    category: "Connections",
  },
  {
    name: "CHANNELS_MESSAGE_FEED",
    description: "Read channel messages across conversations in time order",
    category: "Connections",
  },
  {
    name: "CHANNELS_ACTION_LIST",
    description: "List what a channel connection's worker can do",
    category: "Connections",
  },
  {
    name: "CHANNELS_EVENT_LIST",
    description: "List the events a channel connection emits",
    category: "Connections",
  },
  {
    name: "CHANNELS_ACTION_CALL",
    description: "Run a channel worker's setup action",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_ACTION_SEND",
    description: "Send, react to, edit or cancel a message through a channel",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_FOLLOW_UP_SCHEDULE",
    description: "Schedule a message to send to a channel conversation later",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_LABEL_LIST",
    description: "List the organization's channel labels",
    category: "Connections",
  },
  {
    name: "CHANNELS_LABEL_CREATE",
    description: "Create a channel label key or value",
    category: "Connections",
  },
  {
    name: "CHANNELS_LABEL_DELETE",
    description: "Delete a channel label key or value",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_CONVERSATION_LABEL",
    description: "Label a channel conversation and set its visibility",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_LABEL_RULE_LIST",
    description: "List a channel connection's label rules",
    category: "Connections",
  },
  {
    name: "CHANNELS_LABEL_RULE_SAVE",
    description:
      "Create or change a rule that labels and shares a channel's conversations by participant email",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_LABEL_RULE_DELETE",
    description: "Delete a channel connection's label rule",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_LABEL_RULE_TRUST_SET",
    description:
      "Let a channel's label rules act on the participants its source reports, or stop them",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_CONVERSATION_DISPATCHER_SET",
    description: "Turn a channel conversation's dispatcher on or off",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_CONNECTION_POLICY_GET",
    description:
      "Get whose messages a channel connection offers to automations",
    category: "Connections",
  },
  {
    name: "CHANNELS_CONNECTION_POLICY_SET",
    description:
      "Set whose messages a channel connection offers to automations",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_SHARE_KEY_CREATE",
    description:
      "Create a key another organization uses to read, and optionally post to, labeled conversations",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "CHANNELS_SHARE_KEY_LIST",
    description: "List the channel share keys you created",
    category: "Connections",
  },
  {
    name: "CHANNELS_SHARE_KEY_REVOKE",
    description: "Revoke a channel share key you created",
    category: "Connections",
    dangerous: true,
  },
  {
    name: "ALERTS_LIST",
    description: "List the organization's alerts",
    category: "Monitoring",
  },
  {
    name: "ALERT_ACK",
    description: "Acknowledge an alert",
    category: "Monitoring",
  },
  {
    name: "ALERT_RULES_LIST",
    description: "List the alert rules and their thresholds",
    category: "Monitoring",
  },
  {
    name: "ALERT_RULE_UPDATE",
    description: "Set an alert rule's thresholds",
    category: "Monitoring",
  },

  {
    name: "TASK_BOARD_ACTIVITY_LIST",
    description: "List a task board item's change history",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_COMMENT_LIST",
    description: "List a task board item's comment threads",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_COMMENT_CREATE",
    description: "Post a comment or a reply on a task board item",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_COMMENT_UPDATE",
    description: "Edit a comment, or resolve/unresolve a comment thread",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_COMMENT_DELETE",
    description: "Delete a comment (a thread root takes its replies)",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_DISMISSED_LIST",
    description:
      "List Deco Score findings dismissed by deleting their task board cards",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_DISMISSED_RESTORE",
    description:
      "Un-dismiss Deco Score findings so the next Deco Score import pushes them again",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_LIST",
    description: "List the board's sprints",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_CREATE",
    description: "Plan a new sprint",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_UPDATE",
    description: "Rename a sprint or change its dates",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_START",
    description: "Start a planned sprint",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_COMPLETE",
    description: "Complete a running sprint and move its unfinished cards on",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINT_DELETE",
    description: "Delete a sprint, sending its cards to the backlog",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "TASK_BOARD_ADMIN_ORG_LIST",
    description:
      "Whether the caller may read every org's task board, and the orgs that have board items",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_DELIVERY",
    description:
      "Task board throughput and flow — completions, PR rate, lead vs cycle time, dwell by lane",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_OPERATION",
    description:
      "How autonomously the agent delivers — run to production funnel, no-human rate, failed-QA rate, and where people stepped in",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_OPERATION_TASKS",
    description: "The cards behind one task board operation figure",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_REWORK",
    description:
      "Why tasks come back — failed-QA and needed-a-person rates by type, priority, tag, sprint and author",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_SPRINTS",
    description:
      "Sprint velocity — committed, completed, and completed with no human",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_STUCK",
    description: "Task board work that is stuck right now, and WIP by age",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_COST",
    description:
      "Task board spend — total, per task, per shipped PR, and the coverage % behind those figures",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_QUALITY",
    description:
      "Task board quality — first-pass yield, rework, autonomy, abandonment, retry burn",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_ERRORS",
    description:
      "Task board run failures — counts, kinds, live error feed, error signatures, superseded runs",
    category: "Task Board",
  },
  {
    name: "TASK_BOARD_TENANTS",
    description: "Per-tenant task board scorecard and queue wait",
    category: "Task Board",
  },
  {
    name: "DEMO_BOARD_CAPTURE",
    description: "Make the current board the demo org's daily starting point",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "DEMO_BOARD_RESET",
    description: "Return the demo org's board to its capture now",
    category: "Task Board",
    dangerous: true,
  },
  {
    name: "DEMO_BOARD_STATUS",
    description: "When the demo board was captured and how its last reset went",
    category: "Task Board",
  },
  {
    name: "THREAD_ANALYTICS_ORG_LIST",
    description:
      "Whether the caller may read every org's threads, and the orgs that have any",
    category: "Threads",
  },
  {
    name: "THREAD_ANALYTICS_LIVE",
    description:
      "Recently active threads across orgs with status, owner and spend (admin orgs)",
    category: "Threads",
  },
  {
    name: "THREAD_ANALYTICS_USAGE",
    description:
      "Token and USD usage by org, user, agent and kind; top spenders (admin orgs)",
    category: "Threads",
  },
  {
    name: "THREAD_ANALYTICS_ERRORS",
    description:
      "Failed threads, error feed and error signatures across orgs (admin orgs)",
    category: "Threads",
  },
  {
    name: "TASK_ADD_REPO",
    description:
      "Clone an organization repository into the sandbox of the task run calling it",
    category: "Task Board",
  },
  {
    name: "generate_image",
    description: "Generate an image with the organization's image model",
    category: "Chat",
  },
  {
    name: "generate_text",
    description:
      "Generate text, or read images, with the organization's chat model",
    category: "Chat",
  },
  {
    name: "web_search",
    description: "Search the web and synthesize a short cited answer",
    category: "Chat",
  },
  {
    name: "deep_research",
    description: "Run multi-source web research into a cited report",
    category: "Chat",
  },
  {
    name: "suggest_task",
    description: "Offer the user a task card for the board",
    category: "Chat",
  },
  {
    name: "preview_navigate",
    description: "Navigate the user's live preview to a page",
    category: "Chat",
  },
  {
    name: "update_interests",
    description: "Record the user's durable goals for the current agent",
    category: "Chat",
  },
];

// ============================================================================
// Permission Capabilities (high-level, user-facing permissions)
// ============================================================================

/**
 * A gated permission capability — a user-facing feature grouping that maps to a set of MCP tools.
 * Used for role editing and OAuth consent screens.
 */
export interface PermissionCapability {
  id: string;
  label: string;
  description: string;
  section: string;
  tools: ToolName[];
  dangerous?: boolean;
}

/**
 * Capability id for tools all authenticated org members can use by default.
 * The role editor hides this capability and bakes its tools into every
 * custom role's saved permission set at submit time.
 */
const BASIC_USAGE_CAPABILITY_ID = "basic-usage";

const PERMISSION_CAPABILITIES: PermissionCapability[] = [
  // Basic usage — granted to all org members, hidden from UI
  {
    id: BASIC_USAGE_CAPABILITY_ID,
    label: "Basic Usage",
    description: "Tools all org members can access by default",
    section: "Basic Usage",
    tools: [
      // Personal credentials never grant access to another member's plan.
      "CODEX_SUBSCRIPTION_CONNECT",
      "CODEX_SUBSCRIPTION_STATUS",
      "SUBSCRIPTION_USAGE_GET",
      "CODEX_SUBSCRIPTION_DISCONNECT",
      "CODEX_SUBSCRIPTION_SYNC",
      // View connections
      "COLLECTION_CONNECTIONS_LIST",
      "COLLECTION_CONNECTIONS_GET",
      "CONNECTION_TEST",
      // Each call is still authorized per connection by the proxy.
      "CONNECTION_TOOLS_SEARCH",
      "CONNECTION_TOOL_CALL",
      // View agents
      "COLLECTION_VIRTUAL_MCP_LIST",
      "COLLECTION_VIRTUAL_MCP_GET",
      "VIRTUAL_MCP_LAST_USED_LIST",
      "PROJECT_DRAFT_LIST",
      // Project sidebar: org folders are readable, pins/hides are the caller's own.
      "SIDEBAR_GET",
      "SIDEBAR_PREFERENCES_SET",
      // Every member already has ORG_FS_WRITE (below).
      "PROJECT_FOLDER_ENSURE",
      // View automations
      "AUTOMATION_GET",
      "AUTOMATION_LIST",
      "AUTOMATION_RUN_STATS",
      "AUTOMATION_DEX_CHANNELS_GET",
      // View AI providers (read-only — every member needs to know which
      // providers are configured so chat / agents can use them). KEY_LIST
      // returns metadata only (no secret material); CREDITS is the balance
      // shown in the chat header. TOPUP_URL returns a checkout link surfaced
      // in the chat credits-exhausted banner so any member can self-serve.
      "AI_PROVIDERS_LIST",
      "AI_PROVIDERS_LIST_MODELS",
      "AI_PROVIDERS_ACTIVE",
      "AI_PROVIDER_KEY_LIST",
      "AI_PROVIDER_CREDITS",
      "AI_PLAN_ENTITLEMENTS",
      "AI_PLAN_LIST",
      // Read-only, and the plan catalog and every paywall quote from it — a
      // member who may see the tiers may see what they cost.
      "ORGANIZATION_BILLING_PLAN_PRICES",
      // NOT AI_PLAN_SET — it lives in `ai-providers:manage` only. It changes
      // the org's plan and takes no payment, so granting it to every member
      // let any member hand its org every feature (including `ai_service`)
      // for free. Reading the plan and the catalog stays basic-usage: the
      // billing card and the plan picker need both.
      "AI_PROVIDER_TOPUP_URL",
      // Object storage access
      "LIST_OBJECTS",
      "GET_OBJECT_METADATA",
      "GET_PRESIGNED_URL",
      "PUT_PRESIGNED_URL",
      // The CMS picker needs bucket metadata before it can list objects.
      // Neither listing returns credentials.
      "FILE_CONFIG_LIST",
      "FILE_OBJECTS_LIST",
      // The Assets screen lists the project's VTEX gallery next to the bucket.
      "FILE_VTEX_MEDIA_LIST",
      // Read-only list of synced repos — every member needs it so the
      // Library can mark mirror volumes read-only (management stays gated
      // behind file-configs:manage).
      "ORG_REPO_SYNC_LIST",
      // Sandbox previews, and the branch picker that feeds them
      "SANDBOX_START",
      "SANDBOX_DELETE",
      "THREAD_SANDBOX_START",
      "REPOSITORY_SEARCH_BRANCHES",
      // Repo picker reads: which accounts/repos exist and what can be connected
      "GIT_PROVIDER_CAPABILITIES",
      "GIT_ACCOUNT_LIST",
      "REPOSITORY_LIST",
      "REPOSITORY_SEARCH",
      // The change-request panel's whole read side, for anyone who can open a preview
      "CHANGE_REQUEST_STATE",
      "CHANGE_REQUEST_LAST_MERGED",
      "CHANGE_REQUEST_LIST_OPEN",
      "CHANGE_REQUEST_DEPLOYMENT",
      "CHANGE_REQUEST_CHECK_LOG",
      // Cross-resource discovery / command palette
      "GLOBAL_SEARCH",
      // App-shell essentials (read-only) — every member hits these on first
      // paint or in the global chrome:
      //   SETTINGS_GET → sidebar / plugins / model tiers loaded at shell boot
      //   USER_GET     → resolve member display ("created by" on agents, etc.);
      //                  handler scopes to shared-org members, no secrets
      "ORGANIZATION_SETTINGS_GET",
      "USER_GET",
      // Boolean "org owns a legacy site" (no slugs) — gates the home's CMS-training card.
      "ORGANIZATION_HAS_SITE",
      // Is a site slug free (slugs are global)? Yes/no and a coarse reason only.
      "SITE_SLUG_CHECK",
      // Any member picks the org's blocks editor; writes only that one flag.
      "ORGANIZATION_BLOCKS_EDITOR_SET",
      // Any member states the store goal on the Plan page; writes only that.
      "ORGANIZATION_PLAN_OBJECTIVE_SET",
      // Any member asks the AI for the store goal; proposes, never saves.
      "ORGANIZATION_PLAN_OBJECTIVE_FIND",
      // Any member decides for the org; who did is kept and shown.
      "ORGANIZATION_INGESTION_CONSENT_GET",
      "ORGANIZATION_INGESTION_CONSENT_SET",
      // Any member starts a business case; asks the fast tier, saves nothing.
      "PLAN_CASE_NEXT_QUESTION",
      // Any member reads, adds and picks Plan goals; rewording or archiving
      // one is checked against its creator inside the handler.
      "PLAN_GOAL_LIST",
      "PLAN_GOAL_CREATE",
      "PLAN_GOAL_UPDATE",
      "PLAN_GOAL_ARCHIVE",
      "PLAN_ACTIVE_GOAL_SET",
      "PLAN_GOAL_CASE_RECORD",
      "PLAN_GOAL_CASES",
      // Any member asks the AI for goals; proposes, never saves.
      "PLAN_GOAL_SUGGEST",
      // Any member on the Plan page sees whether its diagnosis is set up.
      "PLAN_DIAGNOSIS_STATUS",
      // Any member on the Plan page reads the built-in diagnosis, sets the
      // store, decides hypotheses and keeps the store's knowledge.
      "PLAN_UX_SITE_PROFILE_GET",
      "PLAN_UX_SITE_PROFILE_UPDATE",
      "PLAN_UX_SITE_SOURCES_DETECT",
      "PLAN_UX_STORE_VIEW",
      "PLAN_UX_SITE_RUN_LIST",
      "PLAN_UX_SITE_RUN_GET",
      "PLAN_UX_DIAGNOSIS_LIST",
      "PLAN_UX_DIAGNOSIS_GET",
      "PLAN_UX_OPPORTUNITY_GET",
      "PLAN_UX_DOSSIER_GET",
      "PLAN_UX_HYPOTHESIS_STATUS_UPDATE",
      "PLAN_UX_QUEUE_LIST",
      "PLAN_UX_KNOWLEDGE_LIST",
      "PLAN_UX_KNOWLEDGE_UPSERT",
      "PLAN_UX_KNOWLEDGE_ACTIVE_SET",
      "PLAN_UX_DIAGNOSIS_START",
      "PLAN_UX_HYPOTHESES_VERIFY",
      // Chat threads — talking to an agent is the most basic usage of the
      // product, so every member can CRUD their OWN threads. Per-thread access
      // is scoped at the handler level (you only see your own threads unless
      // you also hold the threads:view-all capability).
      "COLLECTION_THREADS_CREATE",
      "COLLECTION_THREADS_LIST",
      "COLLECTION_THREADS_GET",
      "COLLECTION_THREADS_UPDATE",
      "COLLECTION_THREADS_DELETE",
      "COLLECTION_THREAD_MESSAGES_LIST",
      // Task board — org-scoped, usable by every member, same basic-usage
      // tier as chat threads.
      "TASK_BOARD_ITEM_CREATE",
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_UPDATE",
      "TASK_BOARD_ITEM_DELETE",
      "TASK_BOARD_PROMPT_LIST",
      "TASK_BOARD_PROMPT_UPSERT",
      "TASK_BOARD_PROMPT_DELETE",
      "TASK_BOARD_ITEM_PRS_GET",
      "TASK_BOARD_PREVIEW_PROBE",
      // A card for the Super Agent like any other, on a site the org owns.
      "ANALYTICS_INSTALL",
      "TASK_BOARD_ITEM_RERUN",
      "TASK_BOARD_RUN_REVIEWER",
      "TASK_BOARD_REVIEW_DECISION",
      "TASK_BOARD_PROMOTE_TO_PRODUCTION",
      "TASK_BOARD_ACTIVITY_LIST",
      "TASK_BOARD_COMMENT_LIST",
      "TASK_BOARD_COMMENT_CREATE",
      "TASK_BOARD_COMMENT_UPDATE",
      "TASK_BOARD_COMMENT_DELETE",
      "TASK_BOARD_DISMISSED_LIST",
      "TASK_BOARD_DISMISSED_RESTORE",
      "TASK_BOARD_SPRINT_LIST",
      "TASK_BOARD_SPRINT_CREATE",
      "TASK_BOARD_SPRINT_UPDATE",
      "TASK_BOARD_SPRINT_START",
      "TASK_BOARD_SPRINT_COMPLETE",
      "TASK_BOARD_SPRINT_DELETE",
      "TASK_BOARD_ADMIN_ORG_LIST",
      "TASK_BOARD_DELIVERY",
      "TASK_BOARD_OPERATION",
      "TASK_BOARD_OPERATION_TASKS",
      "TASK_BOARD_REWORK",
      "TASK_BOARD_SPRINTS",
      "TASK_BOARD_STUCK",
      "TASK_BOARD_COST",
      "TASK_BOARD_QUALITY",
      "TASK_BOARD_ERRORS",
      "TASK_BOARD_TENANTS",
      "THREAD_ANALYTICS_ORG_LIST",
      "THREAD_ANALYTICS_LIVE",
      "THREAD_ANALYTICS_USAGE",
      "THREAD_ANALYTICS_ERRORS",
      "NOTIFICATION_LIST",
      "NOTIFICATION_MARK_READ",
      "NOTIFICATION_SUBSCRIPTION_SET",
      "NOTIFICATION_SUBSCRIPTION_LIST",
      // Anyone asks; approving still needs the permissions themselves (and
      // owner/admin for a role), checked per request in the handler.
      "PERMISSION_REQUEST_CREATE",
      "PERMISSION_REQUEST_GET",
      "PERMISSION_REQUEST_LIST",
      "PERMISSION_REQUEST_DECIDE",
      "PERMISSION_REQUEST_CLAIM_KEY",
      "PERMISSION_REQUEST_GRANT_CONNECTION",
      "PERMISSION_REQUEST_CONNECTION_GRANTEE",
      "PERMISSION_REQUEST_ANNOUNCE_CONNECTION",
      // A member's own channel accounts never reach another member's.
      "CHANNEL_ACCOUNT_CLAIM_GET",
      "CHANNEL_ACCOUNT_CONNECT",
      "CHANNEL_ACCOUNT_LIST",
      "CHANNEL_ACCOUNT_DISCONNECT",
      // Every member sees the org's alerts and can ack them.
      "ALERTS_LIST",
      "ALERT_ACK",
      "ALERT_RULES_LIST",
      "ALERT_RULE_UPDATE",
      // Chat tools Decopilot ran for every member as built-ins.
      "generate_image",
      // The same for apps reading or writing text on the org's chat model.
      "generate_text",
      "web_search",
      "deep_research",
      "suggest_task",
      "preview_navigate",
      "update_interests",
    ],
  },
  // Organization
  {
    id: "org:manage",
    label: "Manage organization",
    description: "Edit organization settings and domain configuration",
    section: "Organization",
    tools: [
      "ORGANIZATION_GET",
      "ORGANIZATION_LIST",
      "ORGANIZATION_UPDATE",
      "ORGANIZATION_SETTINGS_GET",
      "ORGANIZATION_SETTINGS_UPDATE",
      "ORGANIZATION_DOMAIN_LIST",
      "ORGANIZATION_DOMAIN_ADD",
      "ORGANIZATION_DOMAIN_UPDATE",
      "ORGANIZATION_DOMAIN_VERIFY",
      "ORGANIZATION_DOMAIN_REMOVE",
    ],
  },
  {
    id: "members:manage",
    label: "Manage members",
    description: "Invite members, remove them, and change their roles",
    section: "Organization",
    tools: [
      "ORGANIZATION_MEMBER_LIST",
      "ORGANIZATION_MEMBER_ADD",
      "ORGANIZATION_MEMBER_REMOVE",
      "ORGANIZATION_MEMBER_UPDATE_ROLE",
      // Editing a custom role also needs owner or admin, as in Settings → Roles.
      "ORGANIZATION_ROLE_GET",
      "ORGANIZATION_ROLE_CREATE",
      "ORGANIZATION_ROLE_UPDATE",
      // The org's plan subscription and billing — the same trust tier as
      // adding/removing a member.
      "ORGANIZATION_BILLING_CHECKOUT_START",
      "ORGANIZATION_BILLING_GET",
      "ORGANIZATION_BILLING_PORTAL",
      // Legacy deco.cx infra usage, invoices and Stripe portal for owned sites.
      "INFRA_BILLING_SITES_LIST",
      "INFRA_BILLING_GET",
      "INFRA_BILLING_PORTAL",
      // Approving/denying join requests adds members, and the UI lives on the
      // members page — keep it under members:manage.
      "ORGANIZATION_JOIN_REQUEST_LIST",
      "ORGANIZATION_JOIN_REQUEST_APPROVE",
      "ORGANIZATION_JOIN_REQUEST_DENY",
      "ORGANIZATION_INVITE_LINK_CREATE",
      "ORGANIZATION_INVITE_LINK_LIST",
      "ORGANIZATION_INVITE_LINK_REVOKE",
    ],
    dangerous: true,
  },
  // Connections
  {
    id: "connections:manage",
    label: "Manage connections",
    description: "Create, update, and delete connections",
    section: "Connections & Agents",
    tools: [
      "COLLECTION_CONNECTIONS_CREATE",
      "COLLECTION_CONNECTIONS_UPDATE",
      "COLLECTION_CONNECTIONS_DELETE",
      "REPORTS_SETUP",
      "REPORTS_RUN",
      "REPORTS_BIND",
      "REPORTS_CONNECTION_STATUS",
      "REPORTS_SET_REPOSITORY",
      "PLAN_DIAGNOSIS_SETUP",
    ],
    dangerous: true,
  },
  // Owners and admins only by default: a channel connection speaks for the
  // organization outside Studio and its token writes into it, so setting one
  // up is not the everyday `connections:manage` every member holds.
  {
    id: "channels:manage",
    label: "Manage channels",
    description:
      "Connect and remove channel accounts, issue their tokens, change their setup and policy, edit the label vocabulary, and turn a conversation's dispatcher on or off",
    section: "Connections & Agents",
    tools: [
      // A channel connection's token lets its worker write into the org.
      "CHANNELS_CONNECTION_CREATE",
      "CHANNELS_CONNECTION_ADD",
      "CHANNELS_CONNECTION_ROTATE_TOKEN",
      "CHANNELS_CONNECTION_DELETE",
      // What the account indexes, its settings, disconnecting it.
      "CHANNELS_ACTION_CALL",
      // The label vocabulary: deleting a value takes it off every
      // conversation and cuts the share keys that read through it.
      "CHANNELS_LABEL_CREATE",
      "CHANNELS_LABEL_DELETE",
      // Whether the bot answers in a conversation, as the organization.
      "CHANNELS_CONVERSATION_DISPATCHER_SET",
      // Whose messages a connection answers; its lists name people.
      "CHANNELS_CONNECTION_POLICY_GET",
      "CHANNELS_CONNECTION_POLICY_SET",
    ],
    dangerous: true,
  },
  // Every role gets it by default (USER_ROLE_CAPABILITY_IDS); a custom role
  // can leave it out.
  {
    id: "channels:read",
    label: "Read channels",
    description:
      "See channel connections and read and search their conversations",
    section: "Connections & Agents",
    tools: [
      "CHANNELS_CONNECTION_LIST",
      "CHANNELS_CONNECTION_GET",
      "CHANNELS_CONVERSATION_LIST",
      "CHANNELS_MESSAGE_LIST",
      "CHANNELS_MESSAGE_SEARCH",
      "CHANNELS_MESSAGE_FEED",
      "CHANNELS_ACTION_LIST",
      "CHANNELS_EVENT_LIST",
      "CHANNELS_LABEL_LIST",
    ],
  },
  // Owners and admins only by default: messages go out as the caller.
  {
    id: "channels:send",
    label: "Send through channels",
    description:
      "Send, react to, edit and cancel messages in outside channels as yourself",
    section: "Connections & Agents",
    tools: ["CHANNELS_ACTION_SEND", "CHANNELS_FOLLOW_UP_SCHEDULE"],
    dangerous: true,
  },
  // Owners and admins only by default: what it decides is read outside the
  // org. Labeling and visibility are here too, since a label on an external
  // conversation is what an existing share key reads.
  {
    id: "channels:share",
    label: "Share channels",
    description:
      "Label conversations, by hand or by rule, set their visibility, and create keys another organization uses to read the external, labeled ones and, when you choose, post to them",
    section: "Connections & Agents",
    tools: [
      "CHANNELS_CONVERSATION_LABEL",
      "CHANNELS_LABEL_RULE_LIST",
      "CHANNELS_LABEL_RULE_SAVE",
      "CHANNELS_LABEL_RULE_DELETE",
      "CHANNELS_LABEL_RULE_TRUST_SET",
      "CHANNELS_SHARE_KEY_CREATE",
      "CHANNELS_SHARE_KEY_LIST",
      "CHANNELS_SHARE_KEY_REVOKE",
    ],
    dangerous: true,
  },
  {
    id: "agents:manage",
    label: "Manage agents",
    description: "Create, configure, and delete agents",
    section: "Connections & Agents",
    tools: [
      "COLLECTION_VIRTUAL_MCP_CREATE",
      "COLLECTION_VIRTUAL_MCP_UPDATE",
      "COLLECTION_VIRTUAL_MCP_DELETE",
      "VIRTUAL_MCP_PINNED_VIEWS_UPDATE",
      "PROJECT_DRAFT_ADD",
      "PROJECT_DRAFT_UPDATE",
      "PROJECT_DRAFT_REMOVE",
      // Folders are org-wide structure, so they sit with managing projects.
      "PROJECT_FOLDERS_SET",
    ],
    dangerous: true,
  },
  // Automations
  {
    id: "automations:manage",
    label: "Manage automations",
    description: "Create, update, run, and delete automations",
    section: "Automations",
    tools: [
      "AUTOMATION_CREATE",
      "AUTOMATION_UPDATE",
      "AUTOMATION_DELETE",
      "AUTOMATION_TRIGGER_ADD",
      "AUTOMATION_TRIGGER_REMOVE",
      "AUTOMATION_TRIGGER_ROTATE_TOKEN",
      "AUTOMATION_RUN",
      "AUTOMATION_DEX_CHANNELS_SET",
    ],
    dangerous: true,
  },
  // Monitoring
  {
    id: "monitoring:view",
    label: "View monitoring",
    description: "Access logs and usage statistics",
    section: "Monitoring",
    tools: [
      "MONITORING_HEATMAP",
      "MONITORING_LOG_GET",
      "MONITORING_LOGS_LIST",
      "MONITORING_STATS",
      "MONITORING_THREAD_USAGE",
    ],
  },
  // Secrets
  {
    id: "secrets:manage",
    label: "Manage secrets",
    description:
      "Create, list, and delete secrets stored in the credential vault",
    section: "Organization",
    tools: ["SECRET_CREATE", "SECRET_LIST", "SECRET_DELETE"],
  },
  {
    id: "assets:manage",
    label: "Manage assets",
    description: "Upload and delete files in configured buckets",
    section: "Organization",
    tools: ["FILE_OBJECT_UPLOAD", "FILE_OBJECT_DELETE"],
  },
  {
    id: "repositories:connect",
    label: "Connect repositories",
    description: "Connect git provider accounts and link existing repositories",
    section: "Organization",
    tools: ["GIT_ACCOUNT_CONNECT_TOKEN", "REPOSITORY_LINK"],
  },
  // Proposing reads the file, writes a branch and opens a change request onto
  // it; it changes no deployed branch (REPOSITORY_COMMIT_FILES refuses the
  // default branch). Merging is the separate `changes:publish` grant.
  {
    id: "changes:propose",
    label: "Propose changes",
    description:
      "Read files, write changes to a branch and open pull requests (merge requests) for review. Merging is not included",
    section: "Organization",
    tools: [
      "REPOSITORY_READ_FILE",
      "REPOSITORY_COMMIT_FILES",
      "CHANGE_REQUEST_OPEN",
    ],
  },
  // The site editor's Publish squash-merges the change request it opened.
  {
    id: "changes:publish",
    label: "Publish changes",
    description:
      "Merge pull requests (merge requests), which publishes site editor changes to the live site",
    section: "Organization",
    tools: ["CHANGE_REQUEST_MERGE"],
  },
  // File Configs
  {
    id: "file-configs:manage",
    label: "Manage file configs",
    description:
      "Create, list, update and delete S3 bucket configurations and synced GitHub repositories",
    section: "Organization",
    tools: [
      "FILE_CONFIG_CREATE",
      "FILE_CONFIG_LIST",
      "FILE_CONFIG_UPDATE",
      "FILE_CONFIG_DELETE",
      "FILE_OBJECTS_LIST",
      "FILE_VTEX_MEDIA_LIST",
      "FILE_OBJECT_DELETE",
      "FILE_OBJECT_UPLOAD",
      "ORG_REPO_SYNC_CREATE",
      "ORG_REPO_SYNC_LIST",
      "ORG_REPO_SYNC_UPDATE",
      "ORG_REPO_SYNC_DELETE",
      "ORG_REPO_SYNC_RUN",
    ],
  },
  // AI Providers
  {
    id: "ai-providers:manage",
    label: "Manage AI providers",
    description: "Add or remove API keys and provision provider credentials",
    section: "AI Providers",
    tools: [
      "AI_PROVIDER_KEY_CREATE",
      "AI_PROVIDER_KEY_LIST",
      "AI_PROVIDER_KEY_DELETE",
      "AI_PROVIDER_KEY_UPDATE",
      "AI_PROVIDER_KEY_PREVIEW",
      "AI_PROVIDER_OAUTH_URL",
      "AI_PROVIDER_OAUTH_EXCHANGE",
      "AI_PROVIDER_PROVISION_KEY",
      "AI_PROVIDER_TOPUP_URL",
      "AI_PROVIDER_CREDITS",
      "AI_PLAN_ENTITLEMENTS",
      "AI_PLAN_LIST",
      "AI_PLAN_SET",
      "AI_PLAN_INVOICE_UPGRADE",
      "AI_CREDITS_INVOICE_STATUS",
      "AI_CREDITS_INVOICE_TOPUP",
      "CLAUDE_SUBSCRIPTION_CONNECT",
      "CLAUDE_SUBSCRIPTION_STATUS",
      "CLAUDE_SUBSCRIPTION_DISCONNECT",
      "GITHUB_COPILOT_CONNECT",
      "GITHUB_COPILOT_STATUS",
      "GITHUB_COPILOT_DISCONNECT",
      "GITHUB_COPILOT_SHARE",
    ],
  },
  // Organization (tags moved here from Developer)
  {
    id: "tags:manage",
    label: "Manage tags",
    description: "Create, assign, and delete organization tags",
    section: "Organization",
    tools: [
      "TAGS_LIST",
      "TAGS_CREATE",
      "TAGS_DELETE",
      "MEMBER_TAGS_GET",
      "MEMBER_TAGS_SET",
    ],
  },
  // Experiments
  {
    id: "experiments:manage",
    label: "Manage experiments",
    description: "Create, update, and delete A/B experiments, and view results",
    section: "Experiments",
    tools: [
      "EXPERIMENT_LIST",
      "EXPERIMENT_GET",
      "EXPERIMENT_CREATE",
      "EXPERIMENT_SUGGEST",
      "EXPERIMENT_IMPLEMENT",
      "EXPERIMENT_IMPLEMENT_LOCAL",
      "EXPERIMENT_PREVIEW_SYNC_LOCAL",
      "EXPERIMENT_UPDATE",
      "EXPERIMENT_DELETE",
      "EXPERIMENT_RESULTS",
    ],
    dangerous: true,
  },
  // Store & Registry
  {
    id: "registry:manage",
    label: "Browse registry",
    description: "Browse the Deco MCP catalog",
    section: "Store & Registry",
    tools: [
      "COLLECTION_REGISTRY_APP_LIST",
      "COLLECTION_REGISTRY_APP_GET",
      "COLLECTION_REGISTRY_APP_VERSIONS",
      "COLLECTION_REGISTRY_APP_FILTERS",
      "REGISTRY_ITEM_LIST",
      "REGISTRY_ITEM_SEARCH",
      "REGISTRY_ITEM_GET",
      "REGISTRY_ITEM_VERSIONS",
      "REGISTRY_ITEM_FILTERS",
    ],
  },
  // Developer
  {
    id: "api-keys:manage",
    label: "Manage API keys",
    description: "Create, update, and revoke API keys",
    section: "Developer",
    tools: [
      "API_KEY_CREATE",
      "API_KEY_LIST",
      "API_KEY_UPDATE",
      "API_KEY_DELETE",
    ],
  },
  {
    id: "storage:delete",
    label: "Delete from storage",
    description: "Permanently delete files from object storage",
    section: "Developer",
    tools: ["DELETE_OBJECT", "DELETE_OBJECTS"],
    dangerous: true,
  },
  {
    id: "lake:read",
    label: "Query the data lake",
    description:
      "Run read-only SQL over the organization's own data lake (orders from connected stores)",
    section: "Developer",
    tools: ["CUSTOMER_LAKE_QUERY"],
  },
];

/**
 * Resource keys of the hosted CMS HTTP API (`/api/cms/:site`), checked under
 * `self`. Not MCP tools. Reads cover drafts, releases and the site-token
 * list; writes cover drafts, saves and schema push. Publishing and rollback
 * change the live site, so they are separate: a chat run's key carries read
 * and write, and asks for publish through a permission request. Issuing a
 * site token is separate because it mints a credential.
 */
export const CMS_PERMISSIONS = {
  read: "CMS_READ",
  write: "CMS_WRITE",
  publish: "CMS_PUBLISH",
  issueSiteToken: "CMS_SITE_TOKEN_ISSUE",
} as const;

export type CmsPermission =
  (typeof CMS_PERMISSIONS)[keyof typeof CMS_PERMISSIONS];

/**
 * Tools every authenticated org member can use by default, plus non-MCP resource keys.
 *
 * Granted at runtime by AccessControl (`checkResource`) to every member
 * regardless of role — NOT persisted into stored role permissions. To change
 * the set, edit the `basic-usage` capability above; it takes effect
 * immediately for all existing and new roles, with no backfill migration.
 *
 * (Migrations 073 and 093 backfilled basic-usage tools into roles under the
 * older bake-in model. They are now redundant but harmless — the runtime
 * grant supersedes them. No new backfill migrations are needed.)
 */
export const BASIC_USAGE_TOOLS: ReadonlySet<string> = new Set([
  ...(PERMISSION_CAPABILITIES.find((c) => c.id === BASIC_USAGE_CAPABILITY_ID)
    ?.tools ?? []),
  // Organization filesystem HTTP-API resource keys (NOT MCP tools, so they
  // can't live in the typed capability `tools` list). Decision A: every org
  // member may read+write every volume. Moving to per-volume ACL later =
  // drop these from the basic set and gate by role/permission, no route
  // changes. See `.context/org-filesystem-proposal.md`.
  "ORG_FS_READ",
  "ORG_FS_WRITE",
  // Hosted CMS HTTP-API resource keys: every member may edit, publish, roll
  // back and issue site tokens. An API key needs them in its own allowlist.
  ...Object.values(CMS_PERMISSIONS),
  // First-party app permissions (app-catalog.ts), e.g. `editor:site.publish`:
  // every member holds them, as the CMS keys above. An API key needs them in
  // its own allowlist.
  ...APP_DEFAULT_MEMBER_PERMISSIONS,
]);

/**
 * Gated capability ids additionally granted to the built-in `user` role, beyond
 * basic-usage. Add a capability id here to grant ALL of its tools to the
 * built-in user role in every org. This is a GLOBAL change with no
 * migration; for per-org grants use a custom role instead.
 */
const USER_ROLE_CAPABILITY_IDS: string[] = [
  "agents:manage",
  "connections:manage",
  "channels:read",
  "assets:manage",
  "repositories:connect",
  "changes:propose",
  "changes:publish",
];

/**
 * Tools the built-in `user` role gets beyond basic-usage, derived from
 * USER_ROLE_CAPABILITY_IDS. Single source of truth for the two layers that must
 * stay in sync:
 *   - enforcement: baked into the `user` role's `self` grant (auth/index.ts)
 *   - UI gating: the MY_CAPABILITIES endpoint (api/routes/auth.ts)
 *
 * List specific tool names only — never `"*"` — so the wildcard fallback in
 * `createBoundAuthClient` can't be tricked into granting everything.
 */
export const USER_ROLE_TOOLS: ReadonlySet<string> = new Set(
  PERMISSION_CAPABILITIES.filter((c) =>
    USER_ROLE_CAPABILITY_IDS.includes(c.id),
  ).flatMap((c) => c.tools),
);

/**
 * Gated capabilities of the platform-managed `bot` role (BOT_ROLE): read
 * monitoring and the data lake, manage automations, read and post in the
 * org's channels (Dex posts what it found about an alert in the org's own
 * WhatsApp groups), and browse the registry. Everything else a bot reads
 * comes from basic-usage, which AccessControl grants to every member.
 */
const BOT_ROLE_CAPABILITY_IDS: string[] = [
  "monitoring:view",
  "lake:read",
  "automations:manage",
  "channels:read",
  "channels:send",
  "registry:manage",
];

/**
 * Single tools the `bot` role holds without their whole capability. Dex
 * creates a connection it found in the registry and sends the person a link
 * to authorize it; updating or deleting connections stays out.
 */
const BOT_ROLE_EXTRA_TOOLS: string[] = ["COLLECTION_CONNECTIONS_CREATE"];

/** Tools of the `bot` role's `self` statement. Specific names only, never `"*"`. */
export const BOT_ROLE_TOOLS: ReadonlySet<string> = new Set([
  ...PERMISSION_CAPABILITIES.filter((c) =>
    BOT_ROLE_CAPABILITY_IDS.includes(c.id),
  ).flatMap((c) => c.tools),
  ...BOT_ROLE_EXTRA_TOOLS,
]);

/**
 * Group gated capabilities by their UI section (e.g., "Organization", "Automations").
 * Used to render the role editor's capability picker. (memoized)
 */
export function getCapabilitySections(): Array<{
  section: string;
  capabilities: PermissionCapability[];
}> {
  if (cachedCapabilitySections) return cachedCapabilitySections;

  const map = new Map<string, PermissionCapability[]>();
  for (const cap of PERMISSION_CAPABILITIES) {
    if (cap.id === BASIC_USAGE_CAPABILITY_ID) continue;
    const arr = map.get(cap.section) ?? [];
    arr.push(cap);
    map.set(cap.section, arr);
  }
  cachedCapabilitySections = Array.from(map.entries()).map(
    ([section, capabilities]) => ({
      section,
      capabilities,
    }),
  );
  return cachedCapabilitySections;
}

/**
 * Map of gated capability id → granted, for the privileged built-in roles
 * (owner / admin) which bypass every permission check. The hidden basic-usage
 * capability is never part of the map — it's always-on and not UI-gated. (memoized)
 */
export function allCapabilitiesGranted(): Record<string, boolean> {
  if (cachedAllCapabilitiesGranted) return cachedAllCapabilitiesGranted;

  const out: Record<string, boolean> = {};
  for (const cap of PERMISSION_CAPABILITIES) {
    if (cap.id === BASIC_USAGE_CAPABILITY_ID) continue;
    out[cap.id] = true;
  }
  cachedAllCapabilitiesGranted = out;
  return out;
}

/**
 * Resolve which gated capabilities a stored role permission grants, as a
 * capability id → boolean map. Pure: mirrors the wildcard rules AccessControl
 * applies, so the UI can gate actions without re-deriving role logic.
 *
 * A capability is granted when every tool it lists appears in some resource
 * bucket of the permission, or when the role holds an org-wide / self wildcard.
 * The hidden basic-usage capability is excluded (always-on, never gated).
 *
 * Defensive by design: `permission` is JSON stored on the role, so buckets may
 * be malformed despite the type — non-array buckets are treated as empty and
 * never throw.
 */
export function resolveCapabilities(
  permission: Record<string, string[]>,
): Record<string, boolean> {
  const arrayBucket = (key: string): string[] => {
    const value = permission[key];
    return Array.isArray(value) ? value : [];
  };

  // ONLY an org-wide (`*`) or full org-tool (`self`) wildcard is a GLOBAL grant
  // across every capability. A `["*"]` inside any other bucket (e.g. a
  // connection id) means "all tools on that resource" and must NOT light up
  // unrelated management capabilities.
  const hasGlobalGrant =
    arrayBucket("*").includes("*") || arrayBucket("self").includes("*");

  const grantedActions = new Set<string>();
  if (!hasGlobalGrant) {
    for (const actions of Object.values(permission)) {
      if (!Array.isArray(actions)) continue;
      for (const action of actions) grantedActions.add(action);
    }
  }

  const out: Record<string, boolean> = {};
  for (const cap of PERMISSION_CAPABILITIES) {
    if (cap.id === BASIC_USAGE_CAPABILITY_ID) continue;
    out[cap.id] =
      hasGlobalGrant || cap.tools.every((tool) => grantedActions.has(tool));
  }
  return out;
}

// Memoized results — static data never changes after first compute
let cachedToolsByCategory: Record<ToolCategory, ToolMetadata[]> | null = null;
let cachedCapabilitySections: Array<{
  section: string;
  capabilities: PermissionCapability[];
}> | null = null;
let cachedAllCapabilitiesGranted: Record<string, boolean> | null = null;

/**
 * Get tools grouped by category
 */
export function getToolsByCategory(): Record<ToolCategory, ToolMetadata[]> {
  if (cachedToolsByCategory) return cachedToolsByCategory;

  const grouped: Record<ToolCategory, ToolMetadata[]> = {
    Organizations: [],
    Connections: [],
    "Virtual MCPs": [],
    Threads: [],
    Monitoring: [],
    Users: [],
    "API Keys": [],
    Tags: [],
    Experiments: [],
    "AI Providers": [],
    Secrets: [],
    "File Configs": [],
    Automations: [],
    "Object Storage": [],
    Registry: [],
    GitHub: [],
    Git: [],
    VM: [],
    Search: [],
    "Task Board": [],
    Jira: [],
    Blog: [],
    Chat: [],
  };

  for (const tool of MANAGEMENT_TOOLS) {
    grouped[tool.category].push(tool);
  }

  cachedToolsByCategory = grouped;
  return grouped;
}
