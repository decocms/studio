/**
 * Storage Port Interfaces
 *
 * These interfaces define the contracts for storage adapters.
 * Following the Ports & Adapters (Hexagonal Architecture) pattern.
 */

import type {
  OrderByExpression,
  WhereExpression,
} from "@decocms/bindings/collections";
import type { ConnectionEntity } from "../tools/connection/schema";
import type { PublicConnectionEntity } from "../tools/connection/public-connection";
import type {
  VirtualMCPEntity,
  VirtualMCPCreateData,
  VirtualMCPUpdateData,
} from "../tools/virtual/schema";
import type {
  AsyncResearchJob,
  AsyncResearchJobCitation,
  CmsDraftListRow,
  CmsDraftRow,
  DomainJoinMode,
  DomainVerificationMethod,
  DomainVerificationStatus,
  JoinRequestStatus,
  MonitoringLog,
  OrganizationDomain,
  OrganizationJoinRequest,
  OrganizationInviteLink,
  OrgSite,
  OrgSiteWithProject,
  OrganizationSettings,
  Thread,
  ThreadMessage,
} from "./types";
import type {
  IngestionConsent,
  PlanObjective,
  UserModelPreferences,
} from "@decocms/shared/organization/schema";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import type { RepositoryBinding } from "@decocms/shared/sdk";

export type ThreadUpdateData = Omit<Partial<Thread>, "harness_id"> & {
  /**
   * Internal liveness heartbeat. Exposed only on updates so RUN_STARTED can
   * clear progress from an older turn in the same write that marks the new run
   * active.
   */
  last_progress_at?: string | null;
  /** Human-readable reason a run ended in "failed" (e.g. a stall). */
  failure_reason?: string | null;
  /** Coarse failure category (e.g. "stall"). */
  failure_kind?: string | null;
};

export type ThreadCreateData = Partial<Thread>;

export interface ThreadRuntimePin {
  harnessId: string;
  branch: string | null;
  messageStorageVersion?: number;
}

export interface ThreadRuntimePinResult {
  thread: Thread | null;
  claimed: boolean;
}

export interface ThreadStoragePort {
  /** `isNew` is false when `data.id` collided with an existing row (the
   *  insert is `ON CONFLICT DO NOTHING`) — callers use it to skip
   *  create-only side effects (e.g. analytics) on a replayed/idempotent call. */
  create(data: ThreadCreateData): Promise<Thread & { isNew: boolean }>;
  get(id: string, organizationId: string): Promise<Thread | null>;
  update(
    id: string,
    organizationId: string,
    data: ThreadUpdateData,
  ): Promise<Thread>;
  /**
   * Atomically pin an unlocked thread's runtime. The `harness_id IS NULL`
   * predicate is the lock: concurrent native and hosted starts cannot
   * overwrite whichever runtime won first.
   */
  appendThreadRepository(
    id: string,
    organizationId: string,
    repo: RepositoryBinding,
  ): Promise<RepositoryBinding[]>;
  /** Record a Jira issue the run created. One guarded statement — see the
   *  impl. */
  recordJiraIssueCreated(
    id: string,
    organizationId: string,
    issueKey: string,
  ): Promise<string[]>;

  pinRuntimeIfUnset(
    id: string,
    organizationId: string,
    pin: ThreadRuntimePin,
  ): Promise<ThreadRuntimePinResult>;
  /**
   * Move a Decopilot thread to claude-code, once. The `harness_id = 'decopilot'`
   * predicate is the guard, as `harness_id IS NULL` is for `pinRuntimeIfUnset`.
   * A repo-less branch (`null` or `"ephemeral"`) becomes `branch`.
   */
  repinDecopilotToClaudeCode(
    id: string,
    organizationId: string,
    branch: string,
  ): Promise<ThreadRuntimePinResult>;
  /** Write `metadata.runtime` only if absent. One guarded statement — see the impl. */
  stampRuntimeIfAbsent(
    id: string,
    organizationId: string,
    runtime: ThreadRuntime,
  ): Promise<boolean>;
  /**
   * Atomically transition an in-progress thread to completed.
   * Returns the updated row when this call won the transition, or null when the
   * run was already terminal or no longer active.
   */
  completeRunIfNotCompleted(
    id: string,
    organizationId: string,
  ): Promise<Thread | null>;
  /**
   * Atomically transitions a thread to "failed" only when its current
   * persisted status is "in_progress". Safe to call concurrently — the
   * conditional WHERE clause prevents clobbering a terminal status.
   *
   * Returns true if the row was updated, false if it was already in a
   * terminal state (no-op).
   */
  forceFailIfInProgress(
    id: string,
    organizationId: string,
    expectedFenceToken?: string | null,
  ): Promise<boolean>;
  delete(id: string, organizationId: string): Promise<void>;
  list(
    organizationId: string,
    createdBy?: string,
    options?: {
      limit?: number;
      offset?: number;
      virtualMcpId?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      status?: string;
      agentId?: string;
      includeArchived?: boolean;
      hasTrigger?: boolean;
    },
  ): Promise<{ threads: Thread[]; total: number }>;
  listByTriggerIds(
    organizationId: string,
    triggerIds: string[],
    options?: { limit?: number; offset?: number },
  ): Promise<{ threads: Thread[]; total: number }>;
  /**
   * Stamp `last_progress_at = now()` on a thread. Cheap single-column UPDATE
   * used by the progress-liveness heartbeat (throttled by the caller). No-op
   * if the row doesn't exist.
   */
  bumpProgress(taskId: string, organizationId: string): Promise<void>;

  /**
   * Read the progress-liveness columns for a thread. `lastProgressAt` is the
   * epoch-ms of the most recent progress signal (null when the run just
   * started and hasn't emitted a chunk yet); `runStartedAt` is the epoch-ms
   * the current run claimed the thread (null when not running). The reaper
   * uses these to decide whether a run is stuck (`isRunStuck`).
   */
  getProgress(
    taskId: string,
    organizationId: string,
  ): Promise<{
    lastProgressAt: number | null;
    runStartedAt: number | null;
  } | null>;

  /**
   * For each given virtual MCP id, return the timestamp and creator of the most recent thread.
   * Used by the dedicated last-used endpoint; not on the agent fetch hot path.
   */
  findLastUsedByVirtualMcpIds(
    organizationId: string,
    virtualMcpIds: string[],
  ): Promise<Map<string, { last_used_at: string; last_used_by: string }>>;

  listMessages(
    taskId: string,
    organizationId: string,
    options?: {
      limit?: number;
      offset?: number;
      sort?: "asc" | "desc";
    },
  ): Promise<{ messages: ThreadMessage[]; total: number }>;
}

// ============================================================================
// Async Research Jobs Storage Port
// ============================================================================

/**
 * Persistent store for async research jobs (Gemini Deep Research et al).
 *
 * Each `web_search` tool call that goes through a submit-then-poll provider
 * gets one row here. The row is the source of truth for the job's lifecycle:
 * the runtime reads it on resume, writes status transitions as the job
 * progresses, and never deletes rows so the table doubles as an audit log.
 *
 * Idempotency on (organizationId, toolCallId) — DBOS replay of the tool
 * step MUST find the existing row instead of submitting a duplicate
 * provider job.
 */
export interface AsyncResearchJobStoragePort {
  /**
   * Insert a new row in status='pending'. Returns the existing row if one
   * already exists for (organizationId, toolCallId) — that's the resume
   * path on DBOS step replay or pod handoff.
   */
  upsertPending(input: {
    organizationId: string;
    threadId: string;
    toolCallId: string;
    messageId?: string | null;
    provider: string;
    modelId: string;
    query: string;
  }): Promise<AsyncResearchJob>;

  findByToolCall(
    organizationId: string,
    toolCallId: string,
  ): Promise<AsyncResearchJob | null>;

  /**
   * Transition pending → polling once the provider has accepted the job
   * and returned an interaction id. The interaction id is the only key
   * Studio operators have for cross-referencing logs with the upstream
   * provider's console.
   *
   * Atomically writes a stub assistant message that carries the
   * `tool-input-available` part into `thread_message_parts`. Without that
   * stub, a browser refresh during the long polling window leaves
   * `loadInitialPage` with no assistant message to seed the AI SDK reader,
   * and the eventual `tool-output-available` chunk on reconnect throws
   * "No tool invocation found for tool call ID …" (ai/dist/index.mjs:5398).
   *
   * The stub uses the deterministic id `msg_async_stub_<toolCallId>`
   * and is deleted by `markCompleted` / `markFailed` / `markCancelled`
   * in the same transaction as the status flip — so callers never
   * observe a half-state of "polling row exists but no stub" or vice
   * versa.
   */
  markPolling(
    organizationId: string,
    toolCallId: string,
    interactionId: string,
    stub: {
      threadId: string;
      toolName: string;
      query: string;
    },
  ): Promise<void>;

  /** Bump `attempts` and refresh `last_polled_at`. Cheap UPDATE per tick. */
  recordPoll(
    organizationId: string,
    toolCallId: string,
    lastError?: string | null,
  ): Promise<void>;

  markCompleted(
    organizationId: string,
    toolCallId: string,
    result: {
      inputTokens: number;
      outputTokens: number;
      citations: AsyncResearchJobCitation[];
      /**
       * Blob-storage URI when the report was offloaded for size, NULL
       * for inline results. When set, `resultContent` is NULL and the
       * full text is fetched from blob storage on read.
       */
      resultUri: string | null;
      /** Short truncated snippet for SQL-side inspection. */
      resultPreview: string;
      /**
       * Full report text for inline results; NULL when offloaded to
       * blob. Used by replays of the same tool_call_id so a re-entry
       * returns the original content rather than just the preview.
       */
      resultContent: string | null;
    },
  ): Promise<void>;

  markFailed(
    organizationId: string,
    toolCallId: string,
    error: string,
  ): Promise<void>;

  markCancelled(
    organizationId: string,
    toolCallId: string,
    reason?: string,
  ): Promise<void>;

  /**
   * Flip any row in pending/polling that hasn't been touched within
   * `staleAfterMs` to status='abandoned'. Returns the number of rows
   * affected so the caller can log when it actually does something.
   */
  sweepAbandoned(staleAfterMs: number): Promise<number>;
}

// ============================================================================
// Connection Storage Port
// ============================================================================

export interface ConnectionStoragePort {
  create(data: Partial<ConnectionEntity>): Promise<ConnectionEntity>;
  createNew(data: Partial<ConnectionEntity>): Promise<ConnectionEntity>;
  findById(id: string): Promise<ConnectionEntity | null>;
  findPublicById(
    id: string,
    organizationId?: string,
  ): Promise<PublicConnectionEntity | null>;
  listPublic(
    organizationId: string,
    options?: {
      includeVirtual?: boolean;
      slug?: string;
      where?: WhereExpression;
      orderBy?: OrderByExpression[];
      limit?: number;
      offset?: number;
    },
  ): Promise<{ items: PublicConnectionEntity[]; totalCount: number }>;
  list(
    organizationId: string,
    options?: {
      includeVirtual?: boolean;
      slug?: string;
      where?: WhereExpression;
      orderBy?: OrderByExpression[];
      limit?: number;
      offset?: number;
    },
  ): Promise<{ items: ConnectionEntity[]; totalCount: number }>;
  update(
    id: string,
    data: Partial<ConnectionEntity>,
  ): Promise<ConnectionEntity>;
  /** The org's project or connection a URL slug (current or old) names. */
  resolveUrlSlug(
    organizationId: string,
    slug: string,
    kind: "project" | "connection",
  ): Promise<{ id: string; canonicalSlug: string } | null>;
  delete(id: string): Promise<void>;
}

// ============================================================================
// Organization Settings Storage Port
// ============================================================================

export interface OrganizationSettingsStoragePort {
  get(organizationId: string): Promise<OrganizationSettings | null>;
  upsert(
    organizationId: string,
    data?: Partial<
      Pick<
        OrganizationSettings,
        "sidebar_items" | "simple_mode" | "default_home_agents" | "flags"
      >
    >,
  ): Promise<OrganizationSettings>;
  setPlanObjective(
    organizationId: string,
    objective: PlanObjective | null,
  ): Promise<OrganizationSettings>;
  setIngestionConsent(
    organizationId: string,
    consent: IngestionConsent,
  ): Promise<OrganizationSettings>;
}

// ============================================================================
// User Model Preferences Storage Port
// ============================================================================

export interface UserModelPreferencesStoragePort {
  get(
    userId: string,
    organizationId: string,
  ): Promise<UserModelPreferences | null>;
  upsert(
    userId: string,
    organizationId: string,
    prefs: UserModelPreferences,
  ): Promise<UserModelPreferences>;
}

// ============================================================================
// Monitoring Storage Interface
// ============================================================================

/**
 * Property filter options for querying monitoring logs
 */
export interface PropertyFilters {
  /** Exact match: filter logs where property key equals value */
  properties?: Record<string, string>;
  /** Exists: filter logs that have these property keys */
  propertyKeys?: string[];
  /** Pattern match: filter logs where property value matches pattern (SQL LIKE) */
  propertyPatterns?: Record<string, string>;
  /** In match: filter logs where property value (comma-separated) contains the specified value */
  propertyInValues?: Record<string, string>;
}

export type AggregationFunction =
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "count"
  | "count_all"
  | "last";

export type GroupByColumn =
  | "connection_id"
  | "user_id"
  | "tool_name"
  | "virtual_mcp_id";

export interface AggregationParams {
  organizationId: string;
  path: string;
  from: "input" | "output";
  aggregation: AggregationFunction;
  groupBy?: string;
  groupByColumn?: GroupByColumn;
  interval?: string;
  limit?: number;
  filters?: {
    connectionIds?: string[];
    virtualMcpIds?: string[];
    toolNames?: string[];
    startDate?: Date;
    endDate?: Date;
    propertyFilters?: PropertyFilters;
  };
}

export interface AggregationResult {
  value: number | null;
  groups?: Array<{ key: string; value: number }>;
  timeseries?: Array<{ timestamp: string; value: number }>;
}

export interface MonitoringStorage {
  query(filters: {
    organizationId: string;
    connectionId?: string;
    excludeConnectionIds?: string[];
    virtualMcpId?: string;
    toolName?: string;
    isError?: boolean;
    startDate?: Date;
    endDate?: Date;
    limit?: number;
    offset?: number;
    propertyFilters?: PropertyFilters;
  }): Promise<{ logs: MonitoringLog[]; total: number }>;
  getById(organizationId: string, id: string): Promise<MonitoringLog | null>;
  getStats(filters: {
    organizationId: string;
    startDate?: Date;
    endDate?: Date;
  }): Promise<{
    totalCalls: number;
    errorRate: number;
    avgDurationMs: number;
  }>;
  aggregate(params: AggregationParams): Promise<AggregationResult>;
  countMatched(params: {
    organizationId: string;
    path: string;
    from: "input" | "output";
    filters?: {
      connectionIds?: string[];
      toolNames?: string[];
      virtualMcpIds?: string[];
      startDate?: Date;
      endDate?: Date;
      propertyFilters?: PropertyFilters;
    };
  }): Promise<number>;

  /** Query pre-aggregated OTel metrics for timeseries charts */
  queryMetricTimeseries(params: {
    organizationId: string;
    interval: string;
    startDate?: Date;
    endDate?: Date;
    filters?: {
      connectionIds?: string[];
      excludeConnectionIds?: string[];
      toolNames?: string[];
      status?: "success" | "error";
    };
  }): Promise<{
    totalCalls: number;
    totalErrors: number;
    avgDurationMs: number;
    p50DurationMs: number;
    p95DurationMs: number;
    connectionBreakdown: Array<{
      connectionId: string;
      calls: number;
      errors: number;
      errorRate: number;
      avgDurationMs: number;
    }>;
    timeseries: Array<{
      timestamp: string;
      calls: number;
      errors: number;
      errorRate: number;
      avg: number;
      p50: number;
      p95: number;
    }>;
  }>;
  queryMetricTopToolsTimeseries(params: {
    organizationId: string;
    interval: string;
    startDate?: Date;
    endDate?: Date;
    topN?: number;
    filters?: {
      connectionIds?: string[];
      excludeConnectionIds?: string[];
      toolNames?: string[];
      status?: "success" | "error";
    };
  }): Promise<{
    topTools: Array<{
      toolName: string;
      connectionId: string | null;
      calls: number;
    }>;
    timeseries: Array<{
      timestamp: string;
      toolName: string;
      calls: number;
      errors: number;
      avg: number;
      p95: number;
    }>;
  }>;

  /**
   * Tool-call volume per (agent, tool) pair — powers the Monitoring heatmap.
   * Excludes llm_call rows (only counts type = 'tool_call').
   */
  queryToolCallHeatmap(params: {
    organizationId: string;
    startDate?: Date;
    endDate?: Date;
    filters?: {
      virtualMcpIds?: string[];
      excludeConnectionIds?: string[];
    };
    limit?: number;
  }): Promise<{
    cells: Array<{
      virtualMcpId: string | null;
      toolName: string;
      calls: number;
      errors: number;
      /**
       * Sum of tool-output character length — a proxy for context weight (how
       * much text this tool feeds back into the LLM's context), not LLM token
       * count. tool_call rows carry no token data of their own.
       */
      outputSize: number;
    }>;
  }>;

  /**
   * Aggregate LLM-call usage (tokens + USD cost) for the AI Usage dashboard.
   *
   * Unlike queryMetricTimeseries (which reads pre-aggregated metric histograms),
   * this reads the raw log rows — one row per LLM completion — so it can SUM the
   * token/cost values stored in the `output` JSON and filter by `user_id`.
   * Cost is only populated for providers that report it (deco ai-gateway /
   * OpenRouter); it is 0 otherwise and for rows logged before cost capture shipped.
   */
  queryLlmUsageStats(params: {
    organizationId: string;
    interval: string;
    connectionId: string;
    startDate?: Date;
    endDate?: Date;
    userIds?: string[];
    topN?: number;
  }): Promise<{
    totalCalls: number;
    totalErrors: number;
    avgDurationMs: number;
    p50DurationMs: number;
    p95DurationMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    topTools: Array<{
      toolName: string;
      connectionId: string | null;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    }>;
    timeseries: Array<{
      timestamp: string;
      calls: number;
      errors: number;
      errorRate: number;
      avg: number;
      p50: number;
      p95: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
    }>;
  }>;

  /**
   * Per-thread LLM usage (tokens + USD cost), aggregated from llm_call logs
   * grouped by `properties.thread_id`. Used to decorate the Threads monitoring
   * tab. Filtered to the given thread IDs to keep the scan bounded.
   */
  queryThreadUsage(params: {
    organizationId: string;
    connectionId: string;
    threadIds: string[];
    startDate?: Date;
    endDate?: Date;
  }): Promise<
    Array<{
      threadId: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
    }>
  >;
}

// ============================================================================
// Virtual MCP Storage Port
// ============================================================================

export type {
  VirtualMCPEntity,
  VirtualMCPCreateData,
  VirtualMCPUpdateData,
} from "../tools/virtual/schema";

export interface VirtualMCPStoragePort {
  create(
    organizationId: string,
    userId: string,
    data: VirtualMCPCreateData,
    options?: { id?: string },
  ): Promise<VirtualMCPEntity>;
  findById(
    id: string,
    organizationId?: string,
  ): Promise<VirtualMCPEntity | null>;
  list(
    organizationId: string,
    options?: { pinnedOnly?: boolean },
  ): Promise<VirtualMCPEntity[]>;
  listByIds(organizationId: string, ids: string[]): Promise<VirtualMCPEntity[]>;
  listByConnectionId(
    organizationId: string,
    connectionId: string,
  ): Promise<VirtualMCPEntity[]>;
  update(
    id: string,
    userId: string,
    data: VirtualMCPUpdateData,
  ): Promise<VirtualMCPEntity>;
  delete(id: string): Promise<void>;
  removeConnectionReferences(connectionId: string): Promise<void>;
}

// ============================================================================
// Organization Domain Storage Port
// ============================================================================

export interface AddDomainInput {
  joinMode?: DomainJoinMode;
  verificationStatus?: DomainVerificationStatus;
  verificationMethod?: DomainVerificationMethod | null;
  verificationToken?: string | null;
}

export interface OrganizationDomainStoragePort {
  /** Every org claiming a domain (across orgs) — used by discovery/lookup. */
  getAllByDomain(domain: string): Promise<OrganizationDomain[]>;
  /** All domains an org has claimed. */
  listByOrganizationId(organizationId: string): Promise<OrganizationDomain[]>;
  getById(id: string): Promise<OrganizationDomain | null>;
  getByOrgAndDomain(
    organizationId: string,
    domain: string,
  ): Promise<OrganizationDomain | null>;
  add(
    organizationId: string,
    domain: string,
    input?: AddDomainInput,
  ): Promise<OrganizationDomain>;
  updateJoinMode(
    id: string,
    joinMode: DomainJoinMode,
  ): Promise<OrganizationDomain>;
  markVerified(
    id: string,
    method: DomainVerificationMethod,
  ): Promise<OrganizationDomain>;
  removeById(id: string): Promise<void>;
}

export interface JoinRequestWithUser extends OrganizationJoinRequest {
  user: {
    id: string;
    name: string;
    email: string;
    image: string | null;
  } | null;
}

export interface OrganizationJoinRequestStoragePort {
  /** Create a pending request, or return the existing pending one (idempotent). */
  create(
    organizationId: string,
    userId: string,
  ): Promise<OrganizationJoinRequest>;
  getById(id: string): Promise<OrganizationJoinRequest | null>;
  getPending(
    organizationId: string,
    userId: string,
  ): Promise<OrganizationJoinRequest | null>;
  /** Pending requests for an org, enriched with the requesting user's profile. */
  listPendingWithUser(organizationId: string): Promise<JoinRequestWithUser[]>;
  /** Atomic pending→decided transition; null if it was already decided. */
  decide(
    id: string,
    organizationId: string,
    status: Exclude<JoinRequestStatus, "pending">,
    decidedBy: string,
  ): Promise<OrganizationJoinRequest | null>;
}

export interface OrganizationInviteLinkStoragePort {
  create(input: {
    organizationId: string;
    tokenHash: string;
    role: string;
    redirectPath: string | null;
    createdBy: string | null;
    expiresAt: Date;
  }): Promise<OrganizationInviteLink>;
  /** Unrevoked, unexpired links for an org, newest first. */
  listActive(organizationId: string): Promise<OrganizationInviteLink[]>;
  /** Any link with this token digest, including expired or revoked ones. */
  findByTokenHash(tokenHash: string): Promise<OrganizationInviteLink | null>;
  /** False when the link is unknown, belongs to another org, or was already revoked. */
  revoke(id: string, organizationId: string): Promise<boolean>;
  incrementUse(id: string): Promise<void>;
}

/** The hosted CMS's named drafts (`drafts` table, migration 263). */
export interface DraftStoragePort {
  /** The site's drafts, newest first. */
  list(site: string): Promise<CmsDraftListRow[]>;
  get(site: string, name: string): Promise<CmsDraftRow | null>;
  /**
   * Inserts the row unless (site, name) exists, then reads the row that is
   * there: the race loser gets the winner's slug. `created` says whether
   * this call inserted it.
   */
  insertIfAbsent(
    row: Omit<CmsDraftRow, "createdAt">,
  ): Promise<{ row: CmsDraftRow; created: boolean }>;
  /** Deletes the row; false when there was none. */
  delete(site: string, name: string): Promise<boolean>;
}

export interface OrgSiteStoragePort {
  /**
   * Claim a globally-unique site slug for an organization. Idempotent for the
   * same org; throws OrgSiteConflictError if a different org already owns it
   * and OrgSiteLinkError("reserved") for a tombstone.
   */
  claimSite(params: {
    slug: string;
    organizationId: string;
    source?: string;
    by: string;
  }): Promise<OrgSite>;
  /**
   * Move a slug to `organizationId` from its current owner (deployment-admin
   * override); insert it when unclaimed. Throws OrgSiteLinkError for a
   * tombstone ("reserved") or a slug a project has used ("in_use").
   */
  reassignSite(params: {
    slug: string;
    organizationId: string;
    source?: string;
    by: string;
  }): Promise<OrgSite>;
  /**
   * Release a slug owned by this org; false when it wasn't owned by it.
   * Throws OrgSiteLinkError("in_use") once a project has used it (never reused).
   */
  releaseSite(slug: string, organizationId: string): Promise<boolean>;
  getBySlug(slug: string): Promise<OrgSite | null>;
  /** The slug linked to this project, if any. */
  getByProject(projectId: string): Promise<OrgSite | null>;
  /**
   * Make `slug` the site of `projectId`, once. Idempotent for the same pair;
   * throws OrgSiteLinkError when the slug isn't this org's (not_found,
   * reserved, not_owned), is another project's (linked_elsewhere), or the
   * project already has a different site (project_has_other_slug). A slug
   * whose project was deleted stays the org's: the same org may link it to
   * another of its projects; another org never can.
   */
  link(params: {
    slug: string;
    organizationId: string;
    projectId: string;
    by: string;
  }): Promise<OrgSite>;
  /** Every slug this org owns, slug-ascending. */
  listByOrg(organizationId: string): Promise<OrgSite[]>;
  /**
   * Every site the given orgs own, slug-ascending, each with its linked
   * project when that project belongs to the same org; only `slug` when
   * given. One query.
   */
  listWithProjects(
    organizationIds: string[],
    slug?: string,
    /** At most this many rows (the first in slug order). */
    limit?: number,
  ): Promise<OrgSiteWithProject[]>;
  /** Authorization primitive: does this org own this slug? */
  isOwnedBy(slug: string, organizationId: string): Promise<boolean>;
}
