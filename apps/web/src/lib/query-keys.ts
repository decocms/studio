/**
 * Centralized Query Keys for React Query
 *
 * This ensures consistent cache key management across the application
 * and prevents inline array declarations that are harder to maintain.
 */

import { ProjectLocator } from "@/sdk";

export const KEYS = {
  registryApp: (orgId: string, appId: string) =>
    ["registry-app", orgId, appId] as const,
  // Public config (no auth required)
  publicConfig: () => ["publicConfig"] as const,

  // MCP OAuth consent page: the client asking for access
  mcpOAuthConsent: (authorizeQuery: string) =>
    ["mcp-oauth-consent", authorizeQuery] as const,

  // Invitations addressed to the signed-in user (sidebar inbox)
  userInvitations: (userId: string | undefined) =>
    ["user-invitations", userId] as const,

  // Polled separately from publicConfig (which is cached forever) to detect
  // a deployed version newer than the client's own build.
  appVersionCheck: () => ["appVersionCheck"] as const,

  // Organizations list
  organizations: () => ["organizations"] as const,

  // Organization members (scoped by org)
  members: (locator: ProjectLocator) => [locator, "members"] as const,
  /** The mention picker's own view of the members list — narrowed, and backed
   *  by a browser-persisted copy, so it can't share `members`' cache entry. */
  mentionMembers: (locator: ProjectLocator) =>
    [locator, "mention-members"] as const,

  // Organization invitations (scoped by org)
  invitations: (locator: ProjectLocator) => [locator, "invitations"] as const,

  // Organization roles (scoped by org)
  organizationRoles: (locator: ProjectLocator) =>
    [locator, "organization-roles"] as const,

  // Current user's resolved capability bitmap within the active org
  myCapabilities: (locator: ProjectLocator) =>
    [locator, "my-capabilities"] as const,

  // Task board items (scoped by org)
  taskBoardItems: (locator: ProjectLocator) =>
    [locator, "task-board-items"] as const,
  /** One card with its description, as of `updatedAt` (src/board-app). */
  taskBoardItem: (locator: ProjectLocator, itemId: string, updatedAt: string) =>
    [locator, "task-board-item", itemId, updatedAt] as const,
  /** The rules a board runs when a card lands in a column — not the
   *  event/cron automations, which key off `automations`. */

  // A task's linked pull requests (live state fetched from GitHub)
  taskBoardItemPrs: (locator: ProjectLocator, itemId: string) =>
    [locator, "task-board-item-prs", itemId] as const,

  // Liveness of one PR's deploy preview URL. Deliberately uncached (see
  // use-preview-probe) — the key exists only to keep concurrent cards from
  // probing the same URL twice.
  previewProbe: (locator: ProjectLocator, url: string) =>
    [locator, "preview-probe", url] as const,

  // A task's change timeline (created, status/assignee changes)
  taskBoardActivity: (locator: ProjectLocator, itemId: string) =>
    [locator, "task-board-activity", itemId] as const,

  // Cross-org task board admin: whether the caller is one, and the orgs to pick.
  // Keyed by the org SLUG IN THE PATH, not the locator — the board's context org
  // moves when an admin points it at another tenant; the answer must not.
  taskBoardAdminOrgs: (pathOrgSlug: string) =>
    [pathOrgSlug, "task-board-admin-orgs"] as const,

  // One analytics tool's payload for a given org + range
  taskBoardAnalytics: (
    locator: ProjectLocator,
    tool: string,
    org: string,
    project: string,
    from: string,
    to: string,
  ) => [locator, "task-board-analytics", tool, org, project, from, to] as const,

  // The cards behind one operation figure
  taskBoardOperationTasks: (
    locator: ProjectLocator,
    org: string,
    project: string,
    from: string,
    to: string,
    drill: string,
  ) =>
    [
      locator,
      "task-board-analytics",
      "TASK_BOARD_OPERATION_TASKS",
      org,
      project,
      from,
      to,
      drill,
    ] as const,

  // Admin thread analytics; `tick` bumps on each pushed thread status change.
  threadAnalyticsOrgs: (pathOrgSlug: string) =>
    [pathOrgSlug, "thread-analytics-orgs"] as const,
  threadAnalytics: (
    pathOrgSlug: string,
    tool: string,
    params: object,
    tick: number,
  ) => [pathOrgSlug, "thread-analytics", tool, params, tick] as const,

  // The current user's unread notifications in this org
  notifications: (locator: ProjectLocator) =>
    [locator, "notifications"] as const,

  // Everyone following a task
  notificationSubscribers: (locator: ProjectLocator, itemId: string) =>
    [locator, "notification-subscribers", itemId] as const,

  // A task's comment threads
  taskBoardComments: (locator: ProjectLocator, itemId: string) =>
    [locator, "task-board-comments", itemId] as const,

  // Public report for a domain; `lang` in the key so a language switch refetches.
  report: (domain: string, lang?: string) =>
    ["report", domain, lang ?? ""] as const,
  // Prefix of `report` above: invalidates every language variant of a domain.
  reportAll: (domain: string) => ["report", domain] as const,

  reportsConnection: (orgId: string, connectionId: string) =>
    ["reports", "connection", orgId, connectionId] as const,
  // Owner diagnostic (get_my_diagnostic) polled by the home report banner —
  // keyed per org + connection so a credential rotation forces a fresh fetch.
  reportsDiagnostic: (orgId: string, connectionId: string) =>
    ["reports", "diagnostic", orgId, connectionId] as const,
  reportsVirtualMcp: (orgId: string, virtualMcpId: string) =>
    ["reports", "virtual-mcp", orgId, virtualMcpId] as const,

  // Commerce companion discovery (Reports's live config schema,
  // candidate connections satisfying a binding, and the registry batch).
  reportsCompanionSchema: (orgId: string, connectionId: string) =>
    ["reports", "companion-schema", orgId, connectionId] as const,
  reportsCompanionConnections: (orgId: string, key: string) =>
    ["reports", "companion-connections", orgId, key] as const,
  // Prefix for every companion-connections query in an org, regardless of the
  // requirements-signature `key`. Use with invalidateQueries to refetch all
  // variants after a connection is created/linked/updated.
  reportsCompanionConnectionsPrefix: (orgId: string) =>
    ["reports", "companion-connections", orgId] as const,
  reportsCompanionRegistry: (orgId: string, key: string) =>
    ["reports", "companion-registry", orgId, key] as const,
  reportsCompanionOAuthStatus: (orgId: string, connectionId: string) =>
    ["reports", "companion-oauth-status", orgId, connectionId] as const,
  reportsCompanionGaProperties: (orgId: string, connectionId: string) =>
    ["reports", "companion-ga-properties", orgId, connectionId] as const,
  reportsCompanionGscSites: (orgId: string, connectionId: string) =>
    ["reports", "companion-gsc-sites", orgId, connectionId] as const,
  // Per-(org, siteUrl) connection status from reports — the single
  // source of truth for "Conectado" across both lanes (OAuth + shared-SA).
  reportsConnectionStatus: (orgId: string, siteUrl: string) =>
    ["reports", "connection-status", orgId, siteUrl] as const,

  connectionActivity: (
    connectionId: string,
    timeframe: string,
    orgId: string,
  ) => ["monitoring", "activity", connectionId, timeframe, orgId] as const,
  connectionActivityErrors: (
    connectionId: string,
    timeframe: string,
    orgId: string,
  ) =>
    [
      "monitoring",
      "activity",
      "errors",
      connectionId,
      timeframe,
      orgId,
    ] as const,

  isMCPAuthenticated: (url: string, token: string | null) =>
    ["is-mcp-authenticated", url, token] as const,

  // MCP client (scoped by orgId, connectionId, token, and Studio URL)
  mcpClient: (
    orgId: string,
    connectionId: string,
    token: string,
    studioUrl: string,
  ) => ["mcp", "client", orgId, connectionId, token, studioUrl] as const,

  // MCP client-based queries (scoped by client instance)
  mcpToolsList: (client: unknown) =>
    ["mcp", "client", client, "tools"] as const,
  mcpResourcesList: (client: unknown) =>
    ["mcp", "client", client, "resources"] as const,
  mcpPromptsList: (client: unknown) =>
    ["mcp", "client", client, "prompts"] as const,
  mcpReadResource: (client: unknown, uri: string) =>
    ["mcp", "client", client, "resource", uri] as const,
  mcpUiResourceHtml: (orgSlug: string, connectionId: string, uri: string) =>
    ["mcp", "ui-resource-html", orgSlug, connectionId, uri] as const,
  mcpToolCall: (client: unknown, toolName: string, argsKey: string) =>
    ["mcp", "client", client, "tool-call", toolName, argsKey] as const,

  // Prefix for all MCP-client queries (mcpClient, mcpToolsList,
  // mcpResourcesList, mcpPromptsList, mcpReadResource, mcpGetPrompt,
  // mcpToolCall — all start with ["mcp", "client", ...]). Use with
  // invalidateQueries to blow away every cached client query at once,
  // e.g. after an MCP connection re-authenticates.
  mcpClientPrefix: () => ["mcp", "client"] as const,

  agentEntryThreads: (orgId: string, userId: string, virtualMcpId: string) =>
    ["agent-entry-threads", orgId, userId, virtualMcpId] as const,
  // Which of those threads' branches hold a code draft.
  codeDraftBranches: (orgId: string, projectId: string, branches: string[]) =>
    ["code-draft-branches", orgId, projectId, branches] as const,

  // The draft on one of a project's branches.
  projectDraft: (orgId: string, projectId: string, branch: string) =>
    ["project-draft", orgId, projectId, branch] as const,
  // The version switcher's pages of drafts, all of them or a search's; `All` is
  // the prefix of every kind and search.
  projectDraftPages: (
    orgId: string,
    projectId: string,
    kind: string | null,
    search: string,
  ) => ["project-draft-pages", orgId, projectId, kind, search] as const,
  projectDraftPagesAll: (orgId: string, projectId: string) =>
    ["project-draft-pages", orgId, projectId] as const,

  // Most recent thread per agent.
  virtualMcpLastUsed: (orgId: string, ids: string[]) =>
    ["virtual-mcp", "last-used", orgId, ids] as const,

  // Client-only overlay while a project's debounced sidebar-layout save is
  // pending. Kept separate from collection data so a background refetch cannot
  // flash the last persisted layout over the user's newer switch selection.
  optimisticProjectSidebarViews: (orgId: string, virtualMcpId: string) =>
    ["virtual-mcp", "optimistic-sidebar-views", orgId, virtualMcpId] as const,

  /**
   * The branch's change request with its CI runs, review state and comments —
   * ONE key for all four, so those hooks share a single request (see
   * CHANGE_REQUEST_STATE).
   */
  githubPrState: (
    orgSlug: string,
    connectionId: string | null | undefined,
    owner: string,
    repo: string,
    branch: string | null,
  ) => ["github-pr-state", orgSlug, connectionId, owner, repo, branch] as const,

  githubLastPublishedPr: (
    orgSlug: string,
    connectionId: string | null | undefined,
    owner: string,
    repo: string,
    base: string | null,
  ) =>
    [
      "github-last-published-pr",
      orgSlug,
      connectionId,
      owner,
      repo,
      base,
    ] as const,

  /** A repository's open change requests, for the branch picker's list. */
  githubDeployment: (
    orgSlug: string,
    connectionId: string | null | undefined,
    owner: string,
    repo: string,
    sha: string | null,
  ) => ["github-deployment", orgSlug, connectionId, owner, repo, sha] as const,

  githubOpenPrs: (
    orgSlug: string,
    connectionId: string | null | undefined,
    owner: string,
    repo: string,
  ) => ["github-open-prs", orgSlug, connectionId, owner, repo] as const,

  githubBranchSearch: (
    orgId: string,
    orgSlug: string,
    connectionId: string | null | undefined,
    owner: string,
    repo: string,
    query: string,
  ) =>
    [
      "github-branch-search",
      orgId,
      orgSlug,
      connectionId,
      owner,
      repo,
      query,
    ] as const,

  organizationSettings: (organizationId: string) =>
    ["organization-settings", organizationId] as const,

  infraBillingSites: (organizationId: string) =>
    ["infra-billing-sites", organizationId] as const,

  orgHasSite: (organizationId: string) =>
    ["org-has-site", organizationId] as const,

  infraBilling: (organizationId: string, siteSlug: string, period: string) =>
    ["infra-billing", organizationId, siteSlug, period] as const,

  userModelPreferences: (organizationId: string) =>
    ["user-model-preferences", organizationId] as const,

  /** The org's folders plus the caller's pins and hides — `SIDEBAR_GET`. */
  projectSidebar: (organizationId: string) =>
    ["project-sidebar", organizationId] as const,

  // API keys (scoped by organization; the LIST tool filters by org server-side)
  apiKeysList: (organizationId: string) =>
    ["api-keys", organizationId] as const,

  // Active organization
  activeOrganization: (org: string | undefined) =>
    ["activeOrganization", org] as const,

  // Org access status (for /:org gate — pending invite / join request / no access)
  orgAccessStatus: (slug: string) => ["org-access-status", slug] as const,

  // Home next-actions — agent prompts under Chat.Input.
  homeNextActions: (orgSlug: string) => ["home-next-actions", orgSlug] as const,
  /** Cross-org project search. The active ORG is deliberately absent — the
   *  endpoint is user-scoped, so it does not change the answer — but the USER
   *  is part of the key and must stay there. The QueryClient is module-scope
   *  and sign-out clears only the persisted caches, so a key without the
   *  principal would serve one user's cross-org results to the next one who
   *  signs in and types the same term in the same tab. */
  projectSearch: (userId: string, term: string) =>
    ["project-search", userId, term] as const,
  organizationSearch: (userId: string, term: string) =>
    ["organization-search", userId, term] as const,

  // Tool call results (generic caching for MCP tool calls)
  // scope is required - scopes the cache (connectionId for connection-scoped, locator for org/project-scoped)
  toolCall: (scope: string, toolName: string, paramsKey: string) =>
    ["tool-call", scope, toolName, paramsKey] as const,

  // Collection CRUD queries (scoped by orgId, scopeKey, client, and collection name)
  // orgId: organization ID
  // scopeKey: connectionId for connection-scoped tools, virtualMcpId/gatewayId for scoped tools, etc.
  // client: MCP client instance for cache isolation
  // Base prefix for invalidating all collection variants
  collection: (orgId: string, scopeKey: string, collectionName: string) =>
    [orgId, scopeKey, "collection", collectionName] as const,
  // Item query
  collectionItem: (
    client: unknown,
    orgId: string,
    scopeKey: string,
    collectionName: string,
    itemId: string,
  ) => [client, orgId, scopeKey, "collection", collectionName, itemId] as const,
  // List query
  collectionList: (
    client: unknown,
    orgId: string,
    scopeKey: string,
    collectionName: string,
    paramsKey: string,
  ) =>
    [
      client,
      orgId,
      scopeKey,
      "collection",
      collectionName,
      "list",
      paramsKey,
    ] as const,
  // Infinite list query
  collectionListInfinite: (
    client: unknown,
    orgId: string,
    scopeKey: string,
    collectionName: string,
    paramsKey: string,
  ) =>
    [
      client,
      orgId,
      scopeKey,
      "collection",
      collectionName,
      "list-infinite",
      paramsKey,
    ] as const,

  // Monitoring queries
  monitoringStatsToolCalls: (orgId: string, paramsKey: string) =>
    ["MONITORING_STATS", orgId, "tool-calls", paramsKey] as const,
  monitoringStatsLlm: (orgId: string, paramsKey: string) =>
    ["MONITORING_STATS", orgId, "llm", paramsKey] as const,
  monitoringHeatmap: (orgId: string, paramsKey: string) =>
    ["MONITORING_HEATMAP", orgId, paramsKey] as const,
  monitoringThreadUsage: (locator: string, paramsKey: string) =>
    ["MONITORING_THREAD_USAGE", locator, paramsKey] as const,
  monitoringLogsInfinite: (locator: string, paramsKey: string) =>
    ["monitoring", "logs-infinite", locator, paramsKey] as const,
  monitoringLogDetail: (logId: string) =>
    ["monitoring", "log-detail", logId] as const,

  /** Ensure-task query (load-or-create by id). `null` = the route names no
   *  thread, which is its own cache entry and never hits the wire. */
  ensureTask: (orgId: string, id: string | null) =>
    ["ensure-task", orgId, id] as const,

  // One-shot refresh of a viewed thread's metadata (read-only teammate threads)
  viewedThreadMetadataRefresh: (orgId: string, id: string) =>
    ["viewed-thread-metadata-refresh", orgId, id] as const,

  /** Global search (server-side, scoped by org).
   *
   *  `limit` and `types` are part of the key because two surfaces call
   *  GLOBAL_SEARCH with different arguments and keep different shapes: the
   *  command palette caches the item array, the threads-panel dialog caches the
   *  whole `{items, totalCount}` envelope. Keyed on org+query alone they
   *  collided, and whichever opened first decided what the other one read —
   *  which rendered as an empty result list on a non-empty response. */
  globalSearch: (
    orgId: string,
    query: string,
    limit: number,
    types?: readonly string[],
  ) =>
    [
      "global-search",
      orgId,
      query,
      limit,
      types ? [...types].sort() : null,
    ] as const,

  // Thread queries (scoped by locator)
  threadsInfinite: (locator: string, paramsKey: string) =>
    ["threads", "list-infinite", locator, paramsKey] as const,
  threadMessages: (locator: string, threadId: string) =>
    ["threads", "messages", locator, threadId] as const,
  threadOutputs: (threadId: string) => ["thread-outputs", threadId] as const,
  // Fetched text content of a previewed file (FilePreview), keyed by URL.
  fileText: (downloadUrl: string) => ["file-text", downloadUrl] as const,
  // First bytes of a CSV/TSV file for the card thumbnail (range request).
  csvThumb: (downloadUrl: string) => ["csv-thumb", downloadUrl] as const,

  toolDefinitionLookup: (
    connectionId: string | null,
    orgId: string,
    rawToolName: string | null,
  ) =>
    [
      "virtual-mcp",
      orgId,
      connectionId ?? "default",
      "tools",
      "lookup",
      rawToolName,
    ] as const,

  // Virtual MCP prompts (for ice breakers in chat)
  // null virtualMcpId means default virtual MCP
  virtualMcpPrompts: (virtualMcpId: string | null, orgId: string) =>
    ["virtual-mcp", orgId, virtualMcpId ?? "default", "prompts"] as const,

  // Virtual MCP resources (for resource mentions in chat)
  // null virtualMcpId means default virtual MCP
  virtualMcpResources: (virtualMcpId: string | null, orgId: string) =>
    ["virtual-mcp", orgId, virtualMcpId ?? "default", "resources"] as const,

  // Suggestion menu items (for filtering prompts/resources in chat input)
  // Note: The hook appends `show` and `query` to this base key
  suggestionItems: (
    baseKey: readonly unknown[],
    isOpen: boolean,
    query: string,
  ) => [...baseKey, isOpen, query] as const,

  // User data
  user: (userId: string) => ["user", userId] as const,

  // Tags (scoped by locator)
  tags: (locator: string) => [locator, "tags"] as const,
  experiments: (locator: string, site: string) =>
    [locator, "experiments", site] as const,
  experimentResults: (
    locator: string,
    site: string,
    key: string,
    goals: readonly string[],
  ) => [locator, "experiments", site, key, "results", goals] as const,
  memberTags: (locator: string, memberId: string) =>
    [locator, "member-tags", memberId] as const,

  // Automations (scoped by organization, optionally by project)
  taskBoardPrompts: (organizationId: string) =>
    ["task-board-prompts", organizationId] as const,
  taskBoardSprints: (organizationId: string) =>
    ["task-board-sprints", organizationId] as const,
  planGoalsAll: (organizationId: string) =>
    ["plan-goals", organizationId] as const,
  planGoals: (organizationId: string) =>
    ["plan-goals", organizationId, "list"] as const,
  planGoalCases: (organizationId: string, goalId: string) =>
    ["plan-goals", organizationId, "cases", goalId] as const,
  planDiagnosisAll: (organizationId: string) =>
    ["plan-diagnosis", organizationId] as const,
  planDiagnosisStatus: (organizationId: string) =>
    ["plan-diagnosis", organizationId, "status"] as const,
  // Engine reads carry the engine they came from: Studio's own, or the org's engine connection.
  planStoreViews: (organizationId: string) =>
    ["plan-diagnosis", organizationId, "store-view"] as const,
  planStoreView: (
    organizationId: string,
    goalId: string | null,
    engine: string,
  ) =>
    ["plan-diagnosis", organizationId, "store-view", goalId, engine] as const,
  planSiteProfiles: (organizationId: string) =>
    ["plan-diagnosis", organizationId, "site-profile"] as const,
  planSiteProfile: (organizationId: string, engine: string) =>
    ["plan-diagnosis", organizationId, "site-profile", engine] as const,
  planOpportunities: (organizationId: string) =>
    ["plan-diagnosis", organizationId, "opportunity"] as const,
  planOpportunity: (
    organizationId: string,
    opportunityId: string,
    engine: string,
  ) =>
    [
      "plan-diagnosis",
      organizationId,
      "opportunity",
      opportunityId,
      engine,
    ] as const,
  automationsAll: (organizationId: string) =>
    ["automations", organizationId] as const,
  automations: (organizationId: string, virtualMcpId?: string | null) =>
    ["automations", organizationId, virtualMcpId ?? null] as const,
  automation: (organizationId: string, id: string) =>
    ["automation", organizationId, id] as const,
  /** Under `automation`, so refreshing the automation refreshes it. */
  automationDexChannels: (organizationId: string, id: string) =>
    ["automation", organizationId, id, "dex-channels"] as const,
  automationRuns: (
    organizationId: string,
    automationId: string,
    triggerIds?: string[],
  ) =>
    [
      "automation-runs",
      organizationId,
      automationId,
      ...[...(triggerIds ?? [])].sort(),
    ] as const,
  automationRunStats: (
    organizationId: string,
    automationId: string,
    paramsKey: string,
  ) =>
    ["automation-run-stats", organizationId, automationId, paramsKey] as const,

  // Project connection details (with tools, for sidebar)
  projectConnectionDetails: (projectId: string, connectionIds: string[]) =>
    ["project-connections", projectId, "details", connectionIds] as const,

  // AI providers (static registry — staleTime: Infinity recommended)
  aiProviders: (orgId: string) => ["ai-providers", orgId] as const,

  // AI provider models (scoped by keyId)
  aiProviderModels: (orgId: string, keyId: string) =>
    ["ai-provider-models", orgId, keyId] as const,

  // AI provider stored keys (scoped by org)
  aiProviderKeys: (orgId: string) => ["ai-provider-keys", orgId] as const,
  // The caller's own linked Claude subscription (per user, but the tool call is
  // org-scoped, so the key is too).
  codexSubscription: (orgId: string, userId: string) =>
    ["codex-subscription", orgId, userId] as const,
  claudeSubscription: (orgId: string, userId: string) =>
    ["claude-subscription", orgId, userId] as const,
  subscriptionUsage: (
    orgId: string,
    userId: string,
    provider: "claude" | "codex",
  ) => ["subscription-usage", orgId, userId, provider] as const,
  subscriptionUsageSnapshot: (
    orgId: string,
    userId: string,
    provider: "claude" | "codex",
    linkedAt: string | null,
  ) => ["subscription-usage", orgId, userId, provider, linkedAt] as const,
  githubCopilot: (orgId: string) => ["github-copilot", orgId] as const,
  aiProviderKeyPreview: (keyId: string) =>
    ["ai-provider-key-preview", keyId] as const,

  // Secrets (scoped by org; user-scope filtering happens server-side)
  secrets: (orgId: string) => ["secrets", orgId] as const,

  // Org-scoped S3 bucket file configurations
  fileConfigs: (orgId: string) => ["file-configs", orgId] as const,

  // Organization filesystem (volume browser). `orgFsVolume` is the prefix key
  // a mutation invalidates to refresh every listing + usage for the volume.
  orgFsVolume: (orgId: string, volume: string) =>
    ["org-fs", orgId, volume] as const,
  orgFsList: (orgId: string, volume: string, path: string) =>
    ["org-fs", orgId, volume, "list", path] as const,
  /** Under the volume's prefix, so every write to it refreshes the list. */
  orgFsVolumeFiles: (orgId: string, volume: string) =>
    ["org-fs", orgId, volume, "files"] as const,
  orgFsStat: (orgId: string, volume: string, path: string) =>
    ["org-fs", orgId, volume, "stat", path] as const,
  orgFsText: (orgId: string, volume: string, path: string, marker: string) =>
    ["org-fs", orgId, volume, "text", path, marker] as const,
  orgFsPublicSets: (orgId: string) => ["org-fs-public-sets", orgId] as const,
  /** Keyed on the folder too, so a renamed project scaffolds its new one. */
  projectFolderEnsure: (orgId: string, projectId: string, dir: string) =>
    ["project-folder-ensure", orgId, projectId, dir] as const,

  // The signed-in user's stored profile pictures (instance-level, org-free).
  userAvatars: () => ["user-avatars"] as const,
  orgRepoSyncs: (orgId: string) => ["org-repo-syncs", orgId] as const,

  // First-class git repositories (Settings → Repositories)
  gitProviderCapabilities: (orgId: string) =>
    ["git-provider-capabilities", orgId] as const,
  githubConnectFlow: (orgId: string, flowId: string) =>
    ["github-connect-flow", orgId, flowId] as const,
  githubConnectRepositories: (
    orgId: string,
    flowId: string,
    installationId: number,
    query: string,
  ) =>
    [
      "github-connect-repositories",
      orgId,
      flowId,
      installationId,
      query,
    ] as const,
  gitAccounts: (orgId: string) => ["git-accounts", orgId] as const,
  /** Omit `accountId` for the whole org's list — that key is also the prefix a
   *  mutation invalidates to refresh every per-account listing with it. */
  repositories: (orgId: string, accountId?: string) =>
    (accountId
      ? ["repositories", orgId, accountId]
      : ["repositories", orgId]) as readonly [string, string, string?],
  /** Keyed by the monitored repositories, so flagging one reads again. */
  repositoryDeploys: (orgId: string, repositoryIds: readonly string[]) =>
    ["repository-deploys", orgId, ...repositoryIds] as const,
  /** Provider-side repo search — hits the provider's API, so the query text is
   *  part of the key and results are kept while the next page loads. */
  providerRepoSearch: (orgId: string, accountId: string, query: string) =>
    ["provider-repo-search-pages", orgId, accountId, query] as const,

  // Cross-volume recent-files feed (Library home). Separate root key so a
  // volume named like the segment can never collide; mutations invalidate it
  // explicitly alongside the volume prefix.
  orgFsRecent: (orgId: string) => ["org-fs-recent", orgId] as const,
  // Path search (Library search box) — cross-volume, or narrowed to one
  // volume + directory subtree when browsing inside a folder. The root key is
  // the prefix mutations invalidate; per-query keys nest under it.
  orgFsSearchRoot: (orgId: string) => ["org-fs-search", orgId] as const,
  orgFsSearch: (orgId: string, query: string, volume: string, prefix: string) =>
    ["org-fs-search", orgId, query, volume, prefix] as const,
  // Skill folders (dirs with SKILL.md) across home + public sets — the
  // attachable-skill set for agent knowledge.
  orgFsSkills: (orgId: string) => ["org-fs-skills", orgId] as const,

  // Full skill catalog for the chat "/" picker. Distinct from `orgFsSkills`
  // (same endpoint, but that caches a stripped {volume,path} shape) — reusing
  // its key would collide two writers with incompatible payloads.
  slashSkills: (orgId: string) => ["slash-skills", orgId] as const,

  // File picker — objects listed from a configured bucket
  filePickerObjects: (
    orgId: string,
    configId: string | null,
    search?: string,
    imageOnly?: boolean,
  ) =>
    [
      "file-picker-objects",
      orgId,
      configId,
      search ?? "",
      imageOnly ?? false,
    ] as const,
  /** Prefix of every filePickerObjects variant for one config — used to
   *  invalidate all search/imageOnly listings after an upload or delete. */
  filePickerObjectsByConfig: (orgId: string, configId: string) =>
    ["file-picker-objects", orgId, configId] as const,

  // Plan, feature flags and the AI usage bar (org-wide, not per user)
  aiPlanEntitlements: (orgId: string) =>
    ["ai-plan-entitlements", orgId] as const,
  aiPlanCatalog: (orgId: string) => ["ai-plan-catalog", orgId] as const,
  /** Whether AI credits can go on the org's invoice, and what is waiting there. */
  aiCreditsInvoice: (orgId: string) => ["ai-credits-invoice", orgId] as const,
  /** The bounded poll that runs after Stripe redirects back, until the webhook
   *  has landed the new tier — see `use-checkout-return.ts`. Holds a tick
   *  counter, never a value anything renders. */
  checkoutReturnPoll: (orgId: string) =>
    ["checkout-return-poll", orgId] as const,
  aiPlanPrices: () => ["ai-plan-prices"] as const,
  // Whether the org has a Stripe account/subscription behind its plan.
  orgBillingAccount: (orgId: string) => ["org-billing-account", orgId] as const,

  // AI provider credits balance (scoped by org + keyId)
  aiProviderCredits: (orgId: string, keyId: string) =>
    ["ai-provider-credits", orgId, keyId] as const,

  // Organization SSO
  orgSsoConfig: (organizationId: string) =>
    ["org-sso-config", organizationId] as const,
  orgSsoStatus: (organizationId: string) =>
    ["org-sso-status", organizationId] as const,

  // Billing notice pinned on the org by a deployment admin
  orgNotice: (organizationId: string) =>
    ["org-notice", organizationId] as const,

  // Store discovery (per-registry infinite query)
  storeDiscovery: (orgId: string, registryId: string) =>
    ["store-discovery", orgId, registryId] as const,

  // Organization domains (scoped by organization)
  organizationDomains: (organizationId: string) =>
    ["organization-domains", organizationId] as const,

  // Pending join requests (scoped by organization)
  organizationJoinRequests: (organizationId: string) =>
    ["organization-join-requests", organizationId] as const,

  // Active shareable invite links (scoped by organization)
  organizationInviteLinks: (organizationId: string) =>
    ["organization-invite-links", organizationId] as const,

  // Channels (Context → Channels): everything under the org's prefix, so a
  // delete invalidates conversations and messages along with the list.
  channels: (orgId: string) => ["channels", orgId] as const,
  channelsConnections: (orgId: string) =>
    ["channels", orgId, "connections"] as const,
  channelsConnection: (orgId: string, connectionId: string) =>
    ["channels", orgId, "connection", connectionId] as const,
  // Under its connection's key.
  channelsLabelRules: (orgId: string, connectionId: string) =>
    ["channels", orgId, "connection", connectionId, "label-rules"] as const,
  // Every list of a connection's conversations, whatever its search and filters.
  channelsConversationLists: (orgId: string, connectionId: string) =>
    ["channels", orgId, "conversations", connectionId] as const,
  // A deco.chat connection's setup (`setup_status`): under its connection's key.
  channelsChatSetup: (orgId: string, connectionId: string) =>
    ["channels", orgId, "connection", connectionId, "chat-setup"] as const,
  // The deco.chat rooms its bot can be put in (`list_rooms`). Not under the
  // org's channels: the sign-in it is read with ends when one is picked.
  channelsChatRooms: (orgId: string, connectionId: string) =>
    ["channels-chat-rooms", orgId, connectionId] as const,
  // A Jira connection's boards (its `board:` conversations), for backfills.
  channelsJiraBoards: (orgId: string, connectionId: string) =>
    ["channels", orgId, "conversations", connectionId, "jira-boards"] as const,
  // A Jira connection's webhook URL and signing secret (`webhook_setup`).
  channelsJiraWebhook: (orgId: string, connectionId: string) =>
    ["channels", orgId, "connection", connectionId, "jira-webhook"] as const,
  // The statuses of a Jira connection's selected boards (`list_statuses`):
  // under its conversations, so a new board selection reads them again.
  channelsJiraStatuses: (orgId: string, connectionId: string | null) =>
    [
      "channels",
      orgId,
      "conversations",
      connectionId,
      "jira-statuses",
    ] as const,
  // A connection's conversations a channel_trigger may be narrowed to.
  channelsTriggerConversations: (orgId: string, connectionId: string) =>
    [
      "channels",
      orgId,
      "conversations",
      connectionId,
      "trigger-picker",
    ] as const,
  channelsConversations: (
    orgId: string,
    connectionId: string,
    query = "",
    filter = "",
  ) =>
    ["channels", orgId, "conversations", connectionId, query, filter] as const,
  // Every conversation of a connection asked for by id.
  channelsConversationDetails: (orgId: string, connectionId: string) =>
    ["channels", orgId, "conversation", connectionId] as const,
  channelsConversation: (
    orgId: string,
    connectionId: string,
    conversationId: string,
  ) =>
    ["channels", orgId, "conversation", connectionId, conversationId] as const,
  channelsLabels: (orgId: string) => ["channels", orgId, "labels"] as const,
  channelsShareKeys: (orgId: string) =>
    ["channels", orgId, "share-keys"] as const,
  channelsMessages: (
    orgId: string,
    connectionId: string,
    conversationId: string,
  ) => ["channels", orgId, "messages", connectionId, conversationId] as const,
  // What a connection's worker lets the caller run on it.
  channelsActions: (orgId: string, connectionId: string) =>
    ["channels", orgId, "actions", connectionId] as const,
  // The events a connection emits, which a channel_trigger starts on.
  channelsEvents: (orgId: string, connectionId: string) =>
    ["channels", orgId, "events", connectionId] as const,
  // A connection's picker of what it ingests, as its worker lists it.
  channelsPicker: (orgId: string, connectionId: string) =>
    ["channels", orgId, "picker", connectionId] as const,
  // One thread of a conversation; under its messages, so refreshing those refreshes it
  channelsThread: (
    orgId: string,
    connectionId: string,
    conversationId: string,
    threadId: string,
  ) =>
    [
      "channels",
      orgId,
      "messages",
      connectionId,
      conversationId,
      "thread",
      threadId,
    ] as const,
  // The caller's own channel accounts (per user; the tool call is org-scoped)
  channelAccounts: (orgId: string, userId: string) =>
    ["channel-accounts", orgId, userId] as const,
  // A link a channel bot sent, as the viewer sees it (scoped by org, claim and viewer)
  channelAccountClaim: (
    orgSlug: string,
    claimId: string,
    userId: string | null,
  ) => ["channel-account-claim", orgSlug, claimId, userId] as const,
  // Whether a connect link's claim hands its org over, for this person
  channelClaimTakeover: (
    orgSlug: string,
    claimId: string,
    userId: string | null,
  ) => ["channel-claim-takeover", orgSlug, claimId, userId] as const,
  // Whether a connect link's claim signs in as its account's user, for this viewer
  channelClaimSignIn: (
    orgSlug: string,
    claimId: string,
    userId: string | null,
  ) => ["channel-claim-sign-in", orgSlug, claimId, userId] as const,
  // A connect link's connection (outside the shell, so not the collection cache)
  connectLinkConnection: (orgSlug: string, connectionId: string) =>
    ["connect-link-connection", orgSlug, connectionId] as const,
  // Whether this Studio can connect self-hosted WordPress sites (connect-wp link)
  connectWordpressAvailable: (orgSlug: string) =>
    ["connect-wordpress-available", orgSlug] as const,
  // A connect link back from OAuth: its one code exchange, by OAuth state
  connectLinkOAuth: (state: string) => ["connect-link-oauth", state] as const,
  // A connect link opened already connected: the bot that would get it, if any
  connectLinkGrantee: (orgSlug: string, connectionId: string) =>
    ["connect-link-grantee", orgSlug, connectionId] as const,
  // Permission requests in Settings: the viewer's own, or the ones waiting for them
  permissionRequestList: (orgId: string, scope: "mine" | "to_decide") =>
    ["permission-request-list", orgId, scope] as const,
  // A permission request link, as the viewer sees it (scoped by org, request and viewer)
  permissionRequest: (orgSlug: string, id: string, userId: string | null) =>
    ["permission-request", orgSlug, id, userId] as const,
  // Short link for a page (scoped by org and the page's path)
  shortLink: (orgId: string, targetPath: string) =>
    ["short-link", orgId, targetPath] as const,

  // Public preview of a shareable invite link (scoped by token and viewer)
  inviteLinkPreview: (token: string, userId: string | null) =>
    ["invite-link-preview", token, userId] as const,

  // Domain lookup (for onboarding — scoped by email domain)
  domainLookup: (domain: string) => ["domain-lookup", domain] as const,

  // Deployment admin dashboard (instance-level, not org-scoped)
  deploymentAdminMe: () => ["deployment-admin", "me"] as const,
  deploymentAdminUsers: (search: string) =>
    ["deployment-admin", "users", search] as const,
  deploymentAdminOrgs: (search: string) =>
    ["deployment-admin", "orgs", search] as const,
  // Prefix key: invalidates every orgs query regardless of the search term.
  deploymentAdminOrgsList: () => ["deployment-admin", "orgs"] as const,
  deploymentAdminPrompts: () => ["deployment-admin", "prompts"] as const,
  // An org's feature flags (stored + effective) in the deployment-admin editor.
  deploymentAdminOrgFlags: (orgId: string) =>
    ["deployment-admin", "orgs", orgId, "flags"] as const,
  // An org's pinned billing notice in the deployment-admin editor.
  deploymentAdminOrgNotice: (orgId: string) =>
    ["deployment-admin", "orgs", orgId, "notice"] as const,
  // An org's owned site slugs (org_sites) in the deployment-admin editor.
  deploymentAdminOrgSites: (orgId: string) =>
    ["deployment-admin", "orgs", orgId, "sites"] as const,
  // An org's site projects and their analytics-site override.
  deploymentAdminOrgProjects: (orgId: string) =>
    ["deployment-admin", "orgs", orgId, "projects"] as const,

  // Deco sites (scoped by user email)
  decoSites: (email: string | undefined) => ["deco-sites", email] as const,

  // Hosting tab — per-site control-plane reads (scoped by org + site slug),
  // proxied through the BFF at /api/:org/hosting/:site/*.
  // Ownership + role probe (LOCAL, no control-plane call) that gates whether the
  // Hosting / E2E / Analytics tabs render at all — /api/:org/hosting/:site/access.
  hostingAccess: (org: string, site: string) =>
    ["hosting", org, site, "access"] as const,
  hostingDeployments: (org: string, site: string) =>
    ["hosting", org, site, "deployments"] as const,
  // Deploy timeline (deploy / redeploy / rollback events) — /deployments/history.
  hostingDeploymentHistory: (org: string, site: string) =>
    ["hosting", org, site, "deployment-history"] as const,
  // Build logs for one commit/env — /deployments/logs?commit&env. NOT cached
  // beyond the dialog's lifetime (staleTime 0): the presigned log `url` expires
  // ~5min, so every open re-fetches a fresh URL.
  hostingBuildLogs: (org: string, site: string, commit: string, env: string) =>
    ["hosting", org, site, "build-logs", commit, env] as const,
  hostingEnv: (org: string, site: string) =>
    ["hosting", org, site, "env"] as const,
  hostingRedirects: (org: string, site: string) =>
    ["hosting", org, site, "redirects"] as const,
  hostingDomains: (org: string, site: string) =>
    ["hosting", org, site, "domains"] as const,
  // Secret NAMES only (values are write-only, never returned by the BFF).
  hostingSecrets: (org: string, site: string) =>
    ["hosting", org, site, "secrets"] as const,

  // E2E tab — per-site control-plane run list, proxied through the same BFF at
  // /api/:org/hosting/:site/e2e/runs.
  e2eRuns: (org: string, site: string) =>
    ["hosting", org, site, "e2e-runs"] as const,
  // The site's DECLARED checks + their live phase (observed DecoE2E .status) —
  // /api/:org/hosting/:site/e2e/checks. Distinct from e2eRuns (finished S3 runs).
  e2eChecks: (org: string, site: string) =>
    ["hosting", org, site, "e2e-checks"] as const,
  // The runnable check types (journey / pdp-check …) that populate the
  // Run-test picker — /api/:org/hosting/:site/e2e/types.
  e2eTypes: (org: string, site: string) =>
    ["hosting", org, site, "e2e-types"] as const,
  // One run's rich detail — /api/:org/hosting/:site/e2e/runs/:runId. NOT cached
  // beyond the drawer's lifetime (staleTime 0): its presigned artifact URLs
  // expire ~1h, so every open re-fetches fresh URLs.
  e2eRun: (org: string, site: string, runId: string) =>
    ["hosting", org, site, "e2e-run", runId] as const,

  // Deco Analytics tab — per-site lifecycle status (configured / registered /
  // host / config), proxied through the BFF at /api/:org/hosting/:site/
  // analytics/status. The lifecycle mutations invalidate this key.
  analyticsStatus: (org: string, site: string) =>
    ["hosting", org, site, "analytics-status"] as const,
  // Deco Analytics tab — one tenant-scoped dashboard view (overview, behaviour,
  // …) for a range, proxied through the BFF at
  // /api/:org/hosting/:site/analytics/data. Keyed by view+range so each
  // collapsible section caches independently and refetches on range change.
  analyticsData: (org: string, site: string, view: string, range: string) =>
    ["hosting", org, site, "analytics-data", view, range] as const,
  // Monitor → Analytics: one view keyed by its full query string, so segments cache apart.
  analyticsView: (org: string, site: string, query: string) =>
    ["hosting", org, site, "analytics-view", query] as const,
  // Monitor → Analytics: the filter builder's suggestions for one dimension.
  analyticsValues: (org: string, site: string, dim: string, range: string) =>
    ["hosting", org, site, "analytics-values", dim, range] as const,
  // Deco Analytics → Live map: the renderer bundle, proxied through the BFF at
  // /api/:org/hosting/:site/analytics/globe.js. A query rather than a loader of
  // its own because the script is fetched once and then cached for the session
  // — the same thing `staleTime: Infinity` already expresses everywhere else.
  // Keyed by site because that is what the BFF authorizes, even though every
  // site is served the same bytes.
  analyticsGlobeBundle: (org: string, site: string) =>
    ["hosting", org, site, "analytics-globe-bundle"] as const,
  // Deco Analytics → Heatmap: one page × device bucket of `view=heatmap`.
  analyticsHeatmap: (
    org: string,
    site: string,
    range: string,
    page: string,
    device: string,
  ) =>
    [
      "hosting",
      org,
      site,
      "analytics-data",
      "heatmap",
      range,
      page,
      device,
    ] as const,
  // CDN Monitor tab — one native CDN view (summary, timeline, cache-status, …)
  // for a range, read straight from the stats-lake warehouse through the BFF at
  // /api/:org/monitor/:site/cdn/data. Keyed by the request base + view + range
  // so each panel caches independently and refetches on range change.
  cdnData: (base: string, view: string, range: string) =>
    ["monitor", base, "cdn-data", view, range] as const,
  pageSpeed: (base: string, strategy: string) =>
    ["monitor", base, "pagespeed", strategy] as const,
  // Which of the org's candidate site slugs it owns (`org_sites`), from
  // /api/:org/monitor/sites — the Monitor lists only those as site projects.
  monitorOwnedSites: (org: string, slugs: string) =>
    ["monitor", org, "owned-sites", slugs] as const,
  siteMonitorData: (base: string, view: string, range: string) =>
    ["monitor", base, "site-data", view, range] as const,
  /** Monitor Audience: one normalized view of a site's audience for a range. */
  monitorAudience: (
    org: string,
    site: string,
    trafficSite: string,
    view: string,
    range: string,
    source: string,
  ) =>
    [
      "monitor",
      org,
      "audience",
      site,
      trafficSite,
      view,
      range,
      source,
    ] as const,
  /** One read of a site's logs and spans, by its query string. */
  monitorSiteEvents: (org: string, site: string, params: string) =>
    ["monitor", org, "site-events", site, params] as const,
  /** Every Monitor audience read for one site, whichever source answers it. */
  monitorAudienceSite: (org: string, site: string) =>
    ["monitor", org, "audience", site] as const,
  // Order monitor: every key starts with this prefix, so one invalidation
  // (the `order-monitor.store.evaluated` SSE event) refreshes them all.
  orderMonitor: (org: string) => ["order-monitor", org] as const,
  /** Monitor: the registry icons of the sources it reads. */
  monitorSourceIcons: (org: string) =>
    ["monitor", org, "source-icons"] as const,
  /** Every alerts read of the org, so one event refreshes them all. */
  alertsAll: (org: string) => ["alerts", org] as const,
  /** The org's open, acked or latest alerts (`ALERTS_LIST`). */
  alerts: (org: string, status: "open" | "recent") =>
    ["alerts", org, status] as const,
  /** Acked alerts created between two local days (empty = no bound). */
  alertsHistory: (org: string, from: string, to: string) =>
    ["alerts", org, "acked", from, to] as const,
  alertRules: (org: string) => ["alert-rules", org] as const,
  alertEmails: (org: string, userId: string) =>
    ["alert-emails", org, userId] as const,
  orderMonitorAdminOrgs: (org: string) =>
    ["order-monitor-admin-orgs", org] as const,
  orderMonitorStores: (org: string) =>
    ["order-monitor", org, "stores"] as const,
  orderMonitorDay: (org: string, connectionId: string, at: string) =>
    ["order-monitor", org, "day", connectionId, at] as const,
  siteTraffic: (org: string, query: string) =>
    ["order-monitor", org, "traffic", query] as const,
  orderMonitorPushes: (
    org: string,
    connectionId: string,
    at: string,
    virtualMcpId: string,
  ) =>
    ["order-monitor", org, "pushes", connectionId, at, virtualMcpId] as const,

  // Storefront "." shortcut: resolve a site name → project editor.
  editorResolve: (site: string) => ["editor-resolve", site] as const,

  // Web search blob content (fetched from object storage)
  webSearchBlob: (url: string) => ["web-search-blob", url] as const,

  // Deco sections editor (sandbox preview)
  decofile: (previewUrl: string) => ["decofile", previewUrl] as const,
  // Static routes from a non-deco site's file-system router (page picker).
  frameworkRoutes: (
    org: string,
    virtualMcpId: string,
    branch: string,
    threadId: string | null,
    packagePath: string | null,
  ) =>
    [
      "framework-routes",
      org,
      virtualMcpId,
      branch,
      threadId,
      packagePath,
    ] as const,
  // Sandbox-less Fast Preview draft pointer: {version, token} for the current
  // branch head, populated by decofile API reads/writes (never fetched itself).
  decofileDraft: (cacheKey: string) => ["decofile-draft", cacheKey] as const,
  // Variadic so an invalidation call can pass just the org/vmid/branch prefix
  // and still partial-match the full org/vmid/branch/previewUrl query key.
  liveMeta: (...parts: string[]) => ["live-meta", ...parts] as const,
  // Which content backend (legacy / content protocol) a project's editor uses.
  contentBackend: (...parts: string[]) =>
    ["content-backend", ...parts] as const,
  // Whether Localhost's app (the preview `deco serve` names) answers.
  localAppReachable: (url: string) => ["local-app-reachable", url] as const,
  // Last content-protocol blocks revision and schema version a project saw.
  contentRevision: (cacheKey: string) =>
    ["content-revision", cacheKey] as const,
  // Per block, the content-protocol version of the copy the editor holds.
  contentVersions: (cacheKey: string) =>
    ["content-versions", cacheKey] as const,
  // A hosted v8 draft's index (`cms.index`): every name's version and meta,
  // and the names the draft holds with their draft versions.
  contentIndex: (cacheKey: string) => ["content-index", cacheKey] as const,
  // A protocol project's changes against its base (`changes.list`); the
  // prefix of its sides too, so one invalidation refreshes both.
  contentChanges: (cacheKey: string) => ["content-changes", cacheKey] as const,
  /** A chat's hosted draft changes, read without the editor's backend. */
  chatDraftChanges: (orgSlug: string, virtualMcpId: string, branch: string) =>
    ["chat-draft-changes", orgSlug, virtualMcpId, branch] as const,
  // A hosted v8 draft's deletions of blocks main doesn't have (its changes
  // don't list them), by spelling key: their guard is the tombstone's.
  contentDraftTombstones: (cacheKey: string) =>
    ["content-draft-tombstones", cacheKey] as const,
  // Who made the other change a conflict dialog shows (hosted v8 drafts),
  // per version of theirs.
  conflictAuthor: (draftKey: string, blockKey: string, theirs: string) =>
    ["conflict-author", draftKey, blockKey, theirs] as const,
  // Who last changed a block, as a refused hosted save carried it, per
  // version of theirs (`rememberConflictEditor`).
  conflictEditor: (blockKey: string, theirs: string) =>
    ["conflict-editor", blockKey, theirs] as const,
  // The published copies of the blocks a draft deletes (`changes.get`), per
  // set of deletions (names and base versions), so a save elsewhere in the
  // draft doesn't read them again.
  contentDeletedCopies: (cacheKey: string, deletions: string) =>
    ["content-changes", cacheKey, "deleted", deletions] as const,
  // Both sides of the listed changes (`changes.get`), per changes revision.
  contentChangeSides: (cacheKey: string, revision: string) =>
    ["content-changes", cacheKey, "sides", revision] as const,
  // A hosted v8 project's draft pointer ({ draft, version }), from the
  // hosted CMS's `POST /drafts` on open.
  protocolDraftRead: (orgSlug: string, virtualMcpId: string, branch: string) =>
    ["protocol-draft-read", orgSlug, virtualMcpId, branch] as const,
  // Hosted Deco CMS (v8): a project's releases and site tokens.
  hostedReleases: (orgSlug: string, virtualMcpId: string) =>
    ["hosted-releases", orgSlug, virtualMcpId] as const,
  hostedSiteTokens: (orgSlug: string, virtualMcpId: string) =>
    ["hosted-site-tokens", orgSlug, virtualMcpId] as const,
  sandboxInvoke: (sandboxKey: string, loaderKey: string) =>
    ["sandbox-invoke", sandboxKey, loaderKey] as const,
  // icon-select previews: the site's /sprites.svg, fetched via the preview proxy
  sandboxSprite: (sandboxKey: string) =>
    ["sandbox-sprite", sandboxKey] as const,
} as const;

/** Invalidates every CONNECTIONS collection cache entry for an org
 *  (collectionItem/collectionList/collectionListInfinite, all keyed
 *  [client, orgId, scopeKey, "collection", "CONNECTIONS", ...]). */
export function invalidateConnectionsCollection(
  queryClient: import("@tanstack/react-query").QueryClient,
  orgId: string,
) {
  queryClient.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey;
      return (
        key[1] === orgId && key[3] === "collection" && key[4] === "CONNECTIONS"
      );
    },
  });
}

export function invalidateVirtualMcpQueries(
  queryClient: import("@tanstack/react-query").QueryClient,
  orgId?: string,
) {
  queryClient.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey;
      return (
        (!orgId || key[1] === orgId) &&
        key[3] === "collection" &&
        key[4] === "VIRTUAL_MCP"
      );
    },
  });
}
