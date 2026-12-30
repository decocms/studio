/**
 * Database Types for Studio
 *
 * These TypeScript interfaces define the database schema using Kysely's type-only approach.
 * PostgreSQL database schema types.
 *
 * Key Principles:
 * - Database = Organization boundary (all users are org members)
 * - Organizations managed by Better Auth organization plugin
 * - Connections are organization-scoped
 * - Access control via Better Auth permissions and organization roles
 */

import type { ColumnType } from "kysely";
import type { SprintState } from "@decocms/shared/sprints";
import type { OAuthConfig } from "../tools/connection/schema";
import type { TaskBoardActivityAction } from "../tools/task-board/schema";
import type { ChatMessage } from "../api/routes/decopilot/types";
import type { ProviderId, ThreadStatus } from "@decocms/shared/sdk";
import type { NotificationType } from "@decocms/shared/notification-types";
import type {
  ProjectFolder,
  SidebarPreferences,
} from "@decocms/shared/project-sidebar";
import type {
  OrgFlags,
  PlanObjective,
  IngestionConsent,
  SubmoduleCredential,
  UserModelPreferences,
} from "@decocms/shared/organization/schema";
import type { OrgNoticeSeverity } from "@decocms/shared/organization/notice";
import type { ThreadMetadata } from "@decocms/shared/entities";
import type {
  TaskBoardHarnessId,
  ReviewerKind,
  TaskCommentAudience,
} from "@decocms/shared/task-board";

export type {
  OrgSsoConfigPublic,
  ThreadExpandedTool,
  ThreadMetadata,
} from "@decocms/shared/entities";

// ============================================================================
// Type Utilities
// ============================================================================

/**
 * Helper for JSON columns that store arrays
 * Kysely maps JSON to string in database, but T[] in TypeScript
 */
export type JsonArray<T> = ColumnType<T[], string, string>;

/**
 * Helper for JSON columns that store objects
 * Kysely maps JSON to string in database, but T in TypeScript
 */
export type JsonObject<T> = ColumnType<T, string, string>;

// ============================================================================
// Permission Type (Better Auth format)
// ============================================================================

/**
 * Permission format used by Better Auth
 * Format: { [resource]: [actions...] }
 *
 * Examples:
 * - Organization-level: { "self": ["PROJECT_CREATE", "PROJECT_LIST"] }
 * - Connection-specific: { "conn_<UUID>": ["SEND_MESSAGE", "LIST_THREADS"] }
 */
export type Permission = Record<string, string[]>;

// ============================================================================
// Core Entity Interfaces
// ============================================================================

// ============================================================================
// Database Table Definitions (for Kysely schema)
// ============================================================================

/**
 * User table definition - System users
 * Managed by Better Auth, but defined here for reference
 */
export interface UserTable {
  id: string;
  email: string;
  name: string;
  role: string; // System role: 'admin' | 'user'
  createdAt: ColumnType<Date, Date | string, never>;
  updatedAt: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Better Auth core user table definition (singular: "user")
 * Includes avatar image and other auth-related fields.
 */
export interface BetterAuthUserTable {
  id: string;
  email: string;
  emailVerified: number;
  name: string;
  image: string | null;
  role: string | null;
  banned: number | null;
  banReason: string | null;
  banExpires: string | null;
  createdAt: ColumnType<Date, string, string>;
  updatedAt: ColumnType<Date, string, string>;
}
// ============================================================================
// Runtime Entity Types (for application code)
// ============================================================================

/**
 * User entity - Runtime representation
 */
export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * User entity with image - Extended representation including Better Auth avatar
 */
export interface UserWithImage extends User {
  image?: string;
}

/**
 * Organization entity - Runtime representation (from Better Auth)
 * Better Auth organization plugin provides this data
 */
export interface Organization {
  id: string;
  slug: string;
  name: string;
  logo: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface SidebarItem {
  title: string;
  url: string;
  icon: string;
}

export interface SimpleModeModelSlot {
  keyId: string;
  modelId: string;
  title?: string;
}

export type SimpleModeTier =
  | "fast"
  | "smart"
  | "thinking"
  | "image"
  | "web_search"
  | "deep_research";

export interface SimpleModeConfig {
  tiers: Record<SimpleModeTier, SimpleModeModelSlot | null>;
}

export interface UserModelPreferencesTable {
  user_id: string;
  organization_id: string;
  tiers: JsonObject<UserModelPreferences["tiers"]>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/** An org's sidebar folders, one JSON document — see migration 230. */
export interface OrgProjectFoldersTable {
  organization_id: string;
  folders: JsonObject<ProjectFolder[]>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One member's pins and hides in one org — see migration 230. */
export interface UserSidebarPreferencesTable {
  user_id: string;
  organization_id: string;
  preferences: JsonObject<SidebarPreferences>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface DefaultHomeAgentsConfig {
  ids: string[];
}

export interface OrganizationSettingsTable {
  organizationId: string;
  voice_provider: string | null;
  voice_model: string | null;
  sidebar_items: JsonArray<SidebarItem[]> | null;
  // Connection ids a coding-agent run must not mount, even with
  // `coding_agent_org_mcps` on. See migration 212.
  coding_agent_mcp_excluded: JsonArray<string[]> | null;
  simple_mode: JsonObject<SimpleModeConfig> | null;
  default_home_agents: JsonObject<DefaultHomeAgentsConfig> | null;
  // Boolean toggles bag — the flag set lives in OrgFlagsSchema
  // (@decocms/shared/organization/schema); updates shallow-merge.
  flags: JsonObject<OrgFlags> | null;
  // Per-host PATs every sandbox in the org installs in its git config.
  submodule_credentials: JsonArray<SubmoduleCredential[]> | null;
  // The store goal on the Plan page. See migration 267.
  plan_objective: JsonObject<PlanObjective> | null;
  // See migration 314.
  ingestion_consent: JsonObject<IngestionConsent> | null;
  createdAt: ColumnType<Date, Date | string, never>;
  updatedAt: ColumnType<Date, Date | string, Date | string>;
}

export interface OrganizationSettings {
  organizationId: string;
  voice_provider: string | null;
  voice_model: string | null;
  sidebar_items: SidebarItem[] | null;
  coding_agent_mcp_excluded: string[] | null;
  simple_mode: SimpleModeConfig | null;
  default_home_agents: DefaultHomeAgentsConfig | null;
  flags: OrgFlags | null;
  submodule_credentials: SubmoduleCredential[] | null;
  plan_objective: PlanObjective | null;
  ingestion_consent: IngestionConsent | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/** A `url_slug` a connection used to have, kept so old links resolve. */
export interface ConnectionSlugAliasTable {
  organization_id: string;
  slug: string;
  connection_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/**
 * MCP Connection table definition
 * Uses snake_case column names to align with ConnectionEntitySchema
 */
export interface MCPConnectionTable {
  id: string;
  organization_id: string; // All connections are organization-scoped
  created_by: string; // User who created this connection
  updated_by: string | null; // User who last updated this connection
  title: string;
  description: string | null;
  icon: string | null;
  app_name: string | null;
  app_id: string | null;
  slug: string | null;
  url_slug: string | null; // Unique per org; names the row in Studio URLs

  // Connection details
  connection_type: "HTTP" | "SSE" | "Websocket" | "STDIO" | "VIRTUAL";
  connection_url: string | null; // Null for STDIO, virtual://$id for VIRTUAL
  connection_token: string | null; // Encrypted
  connection_headers: string | null; // JSON - encrypted envVars for STDIO

  // OAuth config for downstream MCP (if MCP supports OAuth)
  oauth_config: JsonObject<OAuthConfig> | null;

  // Connection-provided configuration state
  configuration_state: string | null; // Encrypted JSON state
  configuration_scopes: JsonArray<string[]> | null; // Array of scope strings
  configuration_secret_fields: JsonArray<string[]> | null; // configuration_state keys returned redacted
  configuration_secret_delivery: "fetch" | null;

  // Metadata and discovery
  metadata: JsonObject<Record<string, unknown>> | null;
  bindings: JsonArray<string[]> | null; // Detected bindings (CHAT, EMAIL, etc.)

  /**
   * The repository a VIRTUAL connection (an agent) works in — migration 205.
   * Null for every other connection type, and for an agent with no repository.
   *
   * Preferred over `metadata.repository`, which is still written and read as
   * the fallback until the expand completes. A GitLab project in subgroups
   * only fits here: the JSON's `owner`/`name` pair cannot carry a namespace.
   */
  repository_id: string | null;

  status: "active" | "inactive" | "error";
  pinned: boolean;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/** One order-monitor rule's last verdict for one store (an ingest connection);
 *  see monitoring/dbos-order-monitor.ts. `since` is when `status` began. */
export interface OrderMonitorStateTable {
  organization_id: string;
  connection_id: string;
  rule: string;
  status: string;
  since: ColumnType<Date, Date, Date>;
  evaluated_at: ColumnType<Date, Date, Date>;
  verdict: JsonObject<Record<string, unknown>>;
  /** The status the last tick replaced. */
  prev_status: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  task_board_item_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
}

/** The Monitor's model forecast for one store from one local clock hour on
 *  (migration 275); see monitoring/order-forecast.ts. */
export interface OrderMonitorForecastTable {
  organization_id: string;
  connection_id: string;
  local_date: string;
  hour: number;
  source: "live" | "backfill";
  status: "ok" | "failed" | "timeout";
  error: string | null;
  latency_ms: number | null;
  series_sent: ColumnType<number, number | undefined, number>;
  backfilled_days: ColumnType<number, number | undefined, number>;
  orders: JsonArray<number> | null;
  revenue: JsonArray<number> | null;
  orders_rest: number | null;
  revenue_rest: number | null;
  ratios: JsonArray<{
    daysAgo: number;
    orders: number;
    revenue: number;
  }> | null;
  so_far_orders: number | null;
  so_far_revenue: number | null;
  pred_close_orders: number | null;
  pred_close_revenue: number | null;
  band_lo_orders: number | null;
  band_hi_orders: number | null;
  band_lo_revenue: number | null;
  band_hi_revenue: number | null;
  baseline_close_orders: number | null;
  baseline_close_revenue: number | null;
  actual_close_orders: number | null;
  actual_close_revenue: number | null;
  actual_is_outage: boolean | null;
  computed_at: ColumnType<Date, Date, Date>;
}

/** Something a detector saw, open until a person or an agent acks it (migration 265). */
export interface AlertTable {
  id: string;
  organization_id: string;
  source: string;
  subject_id: ColumnType<string, string | undefined, string>;
  rule: string;
  title: string;
  body: ColumnType<string, string | undefined, string>;
  link: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  acked_at: ColumnType<Date | null, never, Date | string | null>;
  acked_by: ColumnType<string | null, never, string | null>;
  ack_note: ColumnType<string | null, never, string | null>;
  task_board_item_id: ColumnType<string | null, never, string | null>;
  /** When its email went out; null = not yet (migration 278). */
  emailed_at: ColumnType<Date | null, never, Date | string | null>;
  /** When the row was written; `created_at` may be backdated (migration 278). */
  opened_at: ColumnType<Date, never, never>;
}

/** Who gets the org's new alerts by email; a row = subscribed (migration 278). */
export interface AlertEmailSubscriptionsTable {
  organization_id: string;
  user_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  /** Only critical alerts (migration 303). */
  only_critical: ColumnType<boolean, boolean | undefined, boolean>;
}

/** An outside channel's account and the Studio user it is (migration 271). */
export interface ChannelAccountTable {
  channel: string;
  account_id: string;
  account_name: ColumnType<string, string | undefined, string>;
  account_where: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  user_id: string;
  organization_id: string;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  last_used_at: ColumnType<Date | null, never, Date | string | null>;
}

/** A one-time link for a person to connect a channel account (migration 271). */
export interface ChannelAccountClaimTable {
  /** SHA-256 of the link's token, in hex (migration 297). */
  id: string;
  organization_id: string;
  channel: string;
  account_id: string;
  account_name: ColumnType<string, string | undefined, string>;
  account_where: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  account_email: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  return_url: string;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  used_at: ColumnType<Date | null, never, Date | string | null>;
}

/** A user `provisionChannelAccount` made for a channel account (migration 294). */
export interface ChannelAccountProvisionalUserTable {
  user_id: string;
  channel: string;
  account_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  /** When the account first followed a link sent to it (migration 297). */
  verified_at: ColumnType<Date | null, never, Date | string | null>;
}

/**
 * The hash of a code sent to a channel account before a claim hands its org
 * over (migration 294).
 */
export interface ChannelAccountTakeoverCodeTable {
  id: string;
  claim_id: string;
  channel: string;
  account_id: string;
  user_id: string;
  organization_id: string;
  code_hash: string;
  attempts: ColumnType<number, number | undefined, number>;
  sends: ColumnType<number, number | undefined, number>;
  sent_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  consumed_at: ColumnType<Date | null, never, Date | string | null>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Where to signal the end of a thread's current run (migration 295). */
export interface ThreadRunNotifyTable {
  thread_id: string;
  organization_id: string;
  message_id: string;
  fence_token: string;
  url: string;
  encrypted_secret: string;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

// Channels (migration 276, schema `channels`).
type ChannelsOptional<T> = ColumnType<T | null, T | null | undefined, T | null>;
type ChannelsOptionalStamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
type ChannelsStamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** jsonb: written as a JSON string, read back parsed. */
type ChannelsJsonb = ColumnType<
  unknown,
  string | null | undefined,
  string | null
>;

export interface ChannelsConnectionTable {
  id: string;
  organization_id: string;
  source: string;
  external_id: string;
  name: ChannelsOptional<string>;
  kind: ChannelsOptional<string>;
  token_hash: string;
  created_by: ChannelsOptional<string>;
  created_at: ChannelsStamp;
  updated_at: ChannelsStamp;
  last_event_at: ChannelsOptionalStamp;
  source_cursor_at: ChannelsOptionalStamp;
  source_cursor_id: ChannelsOptional<string>;
  source_error: ChannelsOptional<string>;
  source_synced_at: ChannelsOptionalStamp;
  source_linked_at: ChannelsOptionalStamp;
  source_linked_by: ChannelsOptional<string>;
  /** Migration 284: the share key (vault-encrypted) a virtual connection reads through. */
  virtual_key: ChannelsOptional<string>;
  /** Migration 284: the connection it reads, in the organization that issued the key. */
  virtual_origin_id: ChannelsOptional<string>;
  /** Migration 288: the account's kind at its worker, as the hub has it. */
  source_kind: ChannelsOptional<string>;
  /** Migration 288: who connected the account at its worker, as the hub has it. */
  source_owner_email: ChannelsOptional<string>;
}

export interface ChannelsConversationTable {
  connection_id: string;
  organization_id: string;
  external_id: string;
  kind: ColumnType<string, string | undefined, string>;
  title: ChannelsOptional<string>;
  parent_id: ChannelsOptional<string>;
  space: ChannelsOptional<string>;
  started_at: ChannelsOptionalStamp;
  last_message_at: ChannelsOptionalStamp;
  deleted_at: ChannelsOptionalStamp;
  raw: ChannelsJsonb;
  updated_at: ChannelsStamp;
  visibility: ColumnType<
    ChannelVisibility,
    ChannelVisibility | undefined,
    ChannelVisibility
  >;
  /** Migration 285: the last move (or put-off move) and where it came from. */
  moved_at: ChannelsOptionalStamp;
  moved_from: ChannelsOptional<string>;
  /** Migration 292: the dispatcher's switch and its position. */
  dispatcher_enabled: ColumnType<boolean, boolean | undefined, boolean>;
  dispatched_through_ts: ChannelsOptionalStamp;
  dispatched_through_id: ChannelsOptional<string>;
  /** Migration 331: when the connected account stopped receiving it; null while it does. */
  not_receiving_since: ChannelsOptionalStamp;
  /** Migration 337: who decided the visibility; null when nobody did since it was stored. */
  visibility_source: ChannelsOptional<"manual" | "rule">;
}

export type ChannelVisibility = "internal" | "external";

export interface ChannelsLabelKeyTable {
  id: string;
  organization_id: string;
  key: string;
  created_at: ChannelsStamp;
}

export interface ChannelsLabelValueTable {
  id: string;
  key_id: string;
  organization_id: string;
  value: string;
  created_at: ChannelsStamp;
}

export interface ChannelsConversationLabelTable {
  connection_id: string;
  conversation_id: string;
  label_value_id: string;
  organization_id: string;
  source: "ingest" | "manual";
  created_at: ChannelsStamp;
  /** Migration 337: a rule gives it: alone (`made`), or besides `source` (`matched`). */
  rule_state: ChannelsOptional<"made" | "matched">;
}

export type ChannelLabelRuleKind = "email_domain" | "email";

/** Migration 337: a connection's rule (`storage/channel-label-rules.ts`). */
export interface ChannelsLabelRuleTable {
  id: string;
  organization_id: string;
  connection_id: string;
  kind: ChannelLabelRuleKind;
  value: string;
  label_value_id: string;
  created_at: ChannelsStamp;
  updated_at: ChannelsStamp;
}

/** Migration 337: one time a rule opened a conversation to a label's readers. */
export interface ChannelsLabelRuleShareTable {
  id: ColumnType<string, never, never>;
  organization_id: string;
  connection_id: string;
  conversation_id: string;
  rule_id: string;
  rule_value: string;
  label_value_id: string;
  label: string;
  shared_at: ChannelsStamp;
}

/** Migration 337: who the source last said takes part in a conversation. */
export interface ChannelsConversationParticipantTable {
  connection_id: string;
  conversation_id: string;
  email: string;
}

/** Migration 312: a native connection's credential, vault-encrypted. */
export interface ChannelsConnectionCredentialTable {
  connection_id: string;
  organization_id: string;
  encrypted_value: string;
  created_at: ChannelsStamp;
  updated_at: ChannelsStamp;
}

/** Which credential a connection uses for what (`api`, `webhook`, `reader`). */
export interface ChannelsCredentialLinkTable {
  connection_id: string;
  purpose: string;
  credential_id: string;
}

/** Migration 326: a connection's policy (`tools/channels/policy.ts`); no row until set. */
export interface ChannelsConnectionPolicyTable {
  connection_id: string;
  allow_scope: ChannelsOptional<"room" | "author">;
  addressed_only: ColumnType<boolean, boolean | undefined, boolean>;
  welcome_message: ChannelsOptional<string>;
  created_at: ChannelsStamp;
  updated_at: ChannelsStamp;
}

/** Migration 326: one normalized entry of a connection policy's allow or block list. */
export interface ChannelsConnectionPolicyEntryTable {
  id: ColumnType<string, never, never>;
  connection_id: string;
  list: "allow" | "block";
  kind: "email_domain" | "email" | "phone";
  value: string;
  created_at: ChannelsStamp;
}

/** Migration 312: a webhook delivery a native connection already took in. */
export interface ChannelsWebhookDeliveryTable {
  connection_id: string;
  delivery_id: string;
  received_at: ChannelsStamp;
}

export interface ChannelsPersonTable {
  connection_id: string;
  organization_id: string;
  external_id: string;
  name: ChannelsOptional<string>;
  email: ChannelsOptional<string>;
  phone: ChannelsOptional<string>;
  raw: ChannelsJsonb;
  updated_at: ChannelsStamp;
}

export interface ChannelsMessageTable {
  connection_id: string;
  organization_id: string;
  conversation_id: string;
  external_id: string;
  author_id: ChannelsOptional<string>;
  author_name: ChannelsOptional<string>;
  ts: ColumnType<Date, Date | string, Date | string>;
  text: ChannelsOptional<string>;
  derived_text: ChannelsOptional<string>;
  kind: ChannelsOptional<string>;
  reply_to: ChannelsOptional<string>;
  thread_id: ChannelsOptional<string>;
  attachments: ChannelsJsonb;
  offset_ms: ChannelsOptional<number>;
  duration_ms: ChannelsOptional<number>;
  edited_at: ChannelsOptionalStamp;
  deleted_at: ChannelsOptionalStamp;
  raw: ChannelsJsonb;
  updated_at: ChannelsStamp;
  /** Migration 292: addressed to the bot, as the worker said; null if it didn't. */
  addressed: ChannelsOptional<boolean>;
  /** Migration 292: the connection whose account it was addressed to. */
  addressed_connection_id: ChannelsOptional<string>;
  /** Migration 292: the source ids it mentions (a JSON array). */
  mentions: ChannelsJsonb;
  /** Migration 315: when it was offered to the message triggers;
   *  null while it never was. */
  offered_at: ChannelsOptionalStamp;
  /** Migration 327: when its source last read it; null if it didn't say. */
  observed_at: ChannelsOptionalStamp;
}

/** One of an org's Plan goals (migration 268). */
export interface PlanGoalTable {
  id: string;
  organization_id: string;
  statement: string;
  source_label: string | null;
  source_quote: string | null;
  created_by: string;
  updated_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  archived_at: ColumnType<Date | null, never, Date | string | null>;
}

/** The goal a member's Plan page opens on (migration 268). */
export interface MemberPlanStateTable {
  user_id: string;
  organization_id: string;
  active_goal_id: string | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** Which goal a business case chat went toward (migration 268). */
export interface PlanGoalCaseTable {
  organization_id: string;
  thread_id: string;
  goal_id: string;
  user_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
type Jsonb = ColumnType<unknown, string, string>;
type NullableJsonb = ColumnType<unknown, string | null, string | null>;

/** The store the Plan engine analyses, one per org (migration 272). */
export interface PlanUxSiteProfileTable {
  organization_id: string;
  domain: string;
  studio_site: string | null;
  pdp_path_template: string;
  competitors: Jsonb;
  competitors_confirmed_at: NullableTimestamp;
  design_system: NullableJsonb;
  design_system_at: NullableTimestamp;
  sources: NullableJsonb;
  code_tokens: NullableJsonb;
  code_repo: string | null;
  code_project_id: string | null;
  code_volume: string | null;
  page_templates: NullableJsonb;
  updated_at: Timestamp;
}

/** The BigQuery connection and GA4 dataset the Plan engine reads (migration 273). */
export interface PlanUxBigQueryBindingTable {
  organization_id: string;
  connection_id: string;
  project_id: string;
  dataset_id: string;
  updated_at: Timestamp;
}

/** One page's analysis by the Plan engine (migration 272). */
export interface PlanUxDiagnosisTable {
  id: string;
  organization_id: string;
  seq: ColumnType<string, never, never>;
  page_type: string;
  status: string;
  stage: string;
  progress_note: string | null;
  domain: string;
  summary: NullableJsonb;
  evidence: NullableJsonb;
  error: string | null;
  cost_usd: number | null;
  started_at: Timestamp;
  finished_at: NullableTimestamp;
  restarted_at: NullableTimestamp;
  site_run_id: string | null;
  goal_id: string | null;
  objective_statement: string | null;
}

/** A measured loss in one analysis (migration 272). */
export interface PlanUxOpportunityTable {
  id: string;
  organization_id: string;
  diagnosis_id: string;
  rank: number;
  area: string;
  title: string;
  summary: string;
  device: string;
  sources: Jsonb;
  money: NullableJsonb;
  confidence: number;
  metric: NullableJsonb;
  measured: NullableJsonb;
  reliability: NullableJsonb;
  drilldown: NullableJsonb;
  tree_notes: NullableJsonb;
  outcome: NullableJsonb;
  observations: NullableJsonb;
  updated_at: Timestamp;
}

/** A hypothesis for an opportunity (migration 272). */
export interface PlanUxHypothesisTable {
  id: string;
  organization_id: string;
  diagnosis_id: string;
  opportunity_id: string | null;
  rank: number;
  kind: string;
  title: string;
  device: string;
  evidence_md: string;
  idea: string;
  why: string;
  where: string;
  money: NullableJsonb;
  confidence: number;
  benchmark_refs: Jsonb;
  benchmark: Jsonb;
  before_url: string | null;
  after_url: string | null;
  after_patch: string | null;
  mockup_error: string | null;
  status: string;
  status_note: string | null;
  code_status: string | null;
  code_note: string | null;
  code_before_url: string | null;
  code_after_url: string | null;
  code_diff: string | null;
  code_error: string | null;
  code_started_at: NullableTimestamp;
  verification: NullableJsonb;
  category: string | null;
  tree: NullableJsonb;
  lifecycle: string | null;
  lifecycle_log: NullableJsonb;
  validation: NullableJsonb;
  relevance: NullableJsonb;
  experiment: NullableJsonb;
  priority: NullableJsonb;
  priority_test: number | null;
  review: NullableJsonb;
  updated_at: Timestamp;
}

/** A competitor page the Plan engine captured (migration 272). */
export interface PlanUxBenchmarkPdpTable {
  organization_id: string;
  domain: string;
  url: string;
  screenshot_url: string | null;
  full_url: string | null;
  anatomy: Jsonb;
  captured_at: Timestamp;
}

/** Something the store knows, for the Plan engine (migration 272). */
export interface PlanUxKnowledgeTable {
  id: string;
  organization_id: string;
  conhecimento: string;
  categoria: string;
  fonte: string;
  fonte_url: string | null;
  tipo_fonte: string;
  contexto: string;
  areas: Jsonb;
  evidencia: string;
  trecho: string | null;
  assinatura: string | null;
  confiabilidade: string;
  limitacoes: string;
  resultado: string | null;
  origem: string;
  diagnosis_id: string | null;
  hypothesis_id: string | null;
  active: boolean;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** One billed call of the Plan engine (migration 272). */
export interface PlanCostEventTable {
  id: string;
  organization_id: string;
  at: Timestamp;
  provider: string;
  kind: string;
  feature: string;
  model: string | null;
  units_in: ColumnType<string | null, number | null, number | null>;
  units_out: ColumnType<string | null, number | null, number | null>;
  cost_usd: number | null;
  execution_id: string | null;
  job_id: string | null;
  product_id: string | null;
  created_at: Timestamp;
}

/** An org's thresholds for one alert rule (migration 266). */
export interface AlertRuleSettingsTable {
  organization_id: string;
  source: string;
  rule: string;
  threshold: number;
  min_volume: number;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_by: string | null;
}

/**
 * A repository checked out into a thread's run, beyond the agent's own.
 *
 * `TASK_ADD_REPO` appends here so one run can hold several checkouts. The
 * primary key is what makes a concurrent double-add a no-op — the reason this
 * is a table and not the `metadata.additionalRepositories` array it replaces.
 */
export interface ThreadRepositoryTable {
  thread_id: string;
  organization_id: string;
  repository_id: string;
  added_at: ColumnType<Date, Date | string | undefined, never>;
}

// MCPConnection runtime type is now ConnectionEntity from "../tools/connection/schema"
// OAuthConfig is also exported from schema.ts

/**
 * API Key table definition
 */
export interface ApiKeyTable {
  id: string;
  userId: string; // Owner of this API key
  name: string;
  hashedKey: string; // Hashed API key (Better Auth handles this)
  permissions: JsonObject<Permission>; // { [resource]: [actions...] }
  expiresAt: ColumnType<Date, Date | string, never> | null;
  remaining: number | null; // Request quota
  metadata: JsonObject<Record<string, unknown>> | null;
  createdAt: ColumnType<Date, Date | string, never>;
  updatedAt: ColumnType<Date, Date | string, Date | string>;
}

/**
 * API Key entity - Runtime representation
 */
export interface ApiKey {
  id: string;
  userId: string;
  name: string;
  hashedKey: string;
  permissions: Permission;
  expiresAt: Date | string | null;
  remaining: number | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AIProviderKeyTable {
  id: string;
  organization_id: string;
  provider_id: string; // ProviderId — enforced at app level, not DB level
  label: string;
  encrypted_api_key: string;
  key_hash: string | null; // SHA-256 of the plaintext key; null for legacy rows
  /**
   * Frontend-controlled subtype for grouping keys under branded preset cards
   * (e.g. "litellm", "ollama" all map to provider_id = "openai-compatible").
   * Null for non-preset keys.
   */
  preset_id: string | null;
  created_by: string;
  created_at: ColumnType<Date, Date | string, never>;
}

/** Public DTO for an AI provider key — never exposes the encrypted key. */
export interface ProviderKeyInfo {
  id: string;
  providerId: ProviderId;
  label: string;
  presetId: string | null;
  organizationId: string;
  createdBy: string;
  createdAt: string;
}

export type SecretScopeKind = "user" | "organization";

export interface SecretTable {
  id: string;
  organization_id: string;
  scope: SecretScopeKind;
  user_id: string | null;
  name: string;
  encrypted_value: string;
  description: string | null;
  created_by: string;
  created_at: ColumnType<Date, Date | string, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/** Public DTO for a secret — never exposes the encrypted value. */
export interface SecretInfo {
  id: string;
  organizationId: string;
  scope: SecretScopeKind;
  userId: string | null;
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/**
 * Org-scoped S3-compatible bucket configuration. Stores connection metadata
 * plus an encrypted JSON blob holding the access key / secret key pair.
 * `endpoint` and `force_path_style` support non-AWS S3 (R2, MinIO, GCS).
 */
export interface OrgFileConfigTable {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  bucket: string;
  region: string;
  endpoint: string | null;
  force_path_style: ColumnType<boolean, boolean | undefined, boolean>;
  prefix: string | null;
  // Public URL host (e.g. R2 dev domain, CDN). Null = compute from bucket+region.
  public_url_base: string | null;
  // "static" (long-lived key pair in encrypted_credentials), "sts-session"
  // (temporary creds fetched on demand from refresh_url; the encrypted blob
  // holds only the API key for the refresh call), or "managed" (no stored
  // secret — studio mints prefix-scoped STS creds in-process for `site_slug`,
  // authorized by org_sites ownership). Has a DB default of 'static'.
  credential_type: ColumnType<
    "static" | "sts-session" | "managed",
    "static" | "sts-session" | "managed" | undefined,
    "static" | "sts-session" | "managed"
  >;
  // Endpoint that vends temporary credentials for `sts-session` configs. Null
  // for `static` / `managed`.
  refresh_url: string | null;
  // Site slug a `managed` config mints credentials for (its `<slug>/` prefix on
  // the shared tenant bucket). Null for `static` / `sts-session`.
  site_slug: string | null;
  encrypted_credentials: string;
  created_by: string;
  created_at: ColumnType<Date, Date | string, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Org filesystem manifest row. Indexes the org-prefixed object-storage
 * keyspace under `_fs/{volume}/...` with path/tree semantics. Bytes live in
 * object storage; this carries metadata + the change-feed cursor (`seq`) and
 * conflict oracle (`content_hash`). See `.context/org-filesystem-proposal.md`.
 */
export interface OrgFsEntryTable {
  organization_id: string;
  volume: string;
  /** Normalized path, no leading/trailing slash. "" is the volume root. */
  path: string;
  /** Parent directory path ("" for top-level). Drives listDir. */
  parent: string;
  kind: "file" | "dir";
  /** sha256 of the bytes for files; null for dirs. */
  content_hash: string | null;
  // bigint columns come back from pg as strings; coerce in the storage layer.
  size: ColumnType<string, string | number | undefined, string | number>;
  seq: ColumnType<string, string | number | undefined, string | number>;
  deleted_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  /** Chat/run that last wrote this file; null for writes not tied to a
   *  dispatch (mount write-backs, backfill). Scopes live deck previews to
   *  the originating chat. */
  thread_id: string | null;
  /** When true, the `/fs/:volume/read` proxy serves this entry to anyone — no
   *  auth, no org membership. On a dir it publishes the whole subtree (reads
   *  inherit from a published ancestor). Defaults to false (org-only).
   *  Preserved across in-place overwrites; reset to false on delete + recreate. */
  read_public: ColumnType<boolean, boolean | undefined, boolean>;
  /** scrypt hash of the share password. Null on a published entry = fully
   *  public; set = the proxy serves a password form first. Never sent to
   *  clients. Meaningless unless `read_public`. */
  share_password_hash: string | null;
  /** Random per-node token mixed into unlock-cookie signatures; rotated on
   *  every password change so old cookies stop validating. Null when not
   *  password-protected. */
  share_secret: string | null;
}

/**
 * Optional per-volume settings for the org filesystem. Volumes are not
 * registered here: a row exists only to override a default.
 */
export interface OrgFsVolumeTable {
  organization_id: string;
  volume: string;
  /** Raises the default per-volume quota; null means the default. */
  size_limit_bytes: ColumnType<
    string | null,
    string | number | null | undefined,
    string | number | null
  >;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** Public DTO for a file config — never exposes access key / secret key. */
export interface FileConfigInfo {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  bucket: string;
  region: string;
  endpoint: string | null;
  forcePathStyle: boolean;
  prefix: string | null;
  publicUrlBase: string | null;
  credentialType: "static" | "sts-session" | "managed";
  refreshUrl: string | null;
  siteSlug: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/**
 * Short-lived PKCE state table — stores codeVerifier server-side during OAuth flow.
 * Records expire after 10 minutes and are deleted on consumption (single-use).
 */
export interface OAuthPkceStateTable {
  id: string; // state token (UUID), returned as stateToken to client
  organization_id: string; // scoped to the org that initiated the flow
  user_id: string; // scoped to the user that initiated the flow
  code_verifier: string; // PKCE verifier — never leaves the server
  expires_at: ColumnType<Date, Date | string, never>;
  created_at: ColumnType<Date, Date | string, never>;
}

/** A user's linked Claude subscription token (migration 162), and the same
 *  shape for a linked GitHub Copilot token (migration 250). */
export interface ClaudeSubscriptionTable {
  user_id: string;
  encrypted_access_token: string;
  /** Null when the pasted token carries no readable expiry. */
  expires_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  created_at: ColumnType<Date, Date | string, Date | string>;
}

/**
// ============================================================================
// OAuth Table Definitions (for MCP OAuth server)
// ============================================================================

/**
 * OAuth Client table definition (RFC 7591 - Dynamic Client Registration)
 */
export interface OAuthClientTable {
  id: string;
  clientId: string; // Unique
  clientSecret: string | null; // Hashed, null for public clients
  clientName: string;
  redirectUris: JsonArray<string[]>; // JSON array
  grantTypes: JsonArray<string[]>; // JSON array
  scope: string | null;
  clientUri: string | null;
  logoUri: string | null;
  createdAt: ColumnType<Date, Date | string, never>;
}

/**
 * OAuth Authorization Code table definition (PKCE support)
 */
export interface OAuthAuthorizationCodeTable {
  code: string; // Primary key
  clientId: string; // Foreign key
  userId: string;
  redirectUri: string;
  scope: string | null;
  codeChallenge: string | null; // PKCE
  codeChallengeMethod: string | null; // 'S256'
  expiresAt: ColumnType<Date, Date | string, never>;
  createdAt: ColumnType<Date, Date | string, never>;
}

/**
 * OAuth Refresh Token table definition
 */
export interface OAuthRefreshTokenTable {
  token: string; // Primary key
  clientId: string; // Foreign key
  userId: string;
  scope: string | null;
  expiresAt: ColumnType<Date, Date | string, never> | null;
  createdAt: ColumnType<Date, Date | string, never>;
}

/**
 * Downstream Token table definition - Cache tokens from downstream MCPs
 */
export interface DownstreamTokenTable {
  id: string; // Primary key
  connectionId: string; // Foreign key (unique - one token per connection)
  accessToken: string; // Encrypted
  refreshToken: string | null; // Encrypted
  scope: string | null;
  expiresAt: ColumnType<Date, Date | string, Date | string | null> | null;
  createdAt: ColumnType<Date, Date | string, never>;
  updatedAt: ColumnType<Date, Date | string, Date | string>;
  // Dynamic Client Registration info (for token refresh)
  clientId: string | null;
  clientSecret: string | null; // Encrypted
  tokenEndpoint: string | null;
}

export interface ConnectionWorkloadTokenTable {
  id: string;
  organization_id: string;
  subject_connection_id: string;
  token_hash: string;
  token_prefix: string;
  name: string;
  revoked_at: ColumnType<Date, Date | string, Date | string> | null;
  last_used_at: ColumnType<Date, Date | string, Date | string> | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface ConnectionCredentialGrantTable {
  id: string;
  organization_id: string;
  subject_connection_id: string;
  target_connection_id: string;
  scope: string;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type CredentialType = "token" | "oauth" | "webhook";

/** The shared table for credentials (`storage/credentials.ts`). */
export interface CredentialTable {
  id: string;
  organization_id: string;
  type: CredentialType;
  /** Encrypted: an API token, an OAuth access token or a webhook signing secret. */
  secret: string;
  refresh_token: string | null; // Encrypted
  client_id: string | null;
  client_secret: string | null; // Encrypted
  token_endpoint: string | null;
  scope: string | null;
  expires_at: Date | null;
  /** Who saved the secret the row has now, and when. A refresh changes neither. */
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

// ============================================================================
// OAuth Runtime Entity Types
// ============================================================================

/**
 * OAuth Client entity - Runtime representation
 */
export interface OAuthClient {
  id: string;
  clientId: string;
  clientSecret: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  scope: string | null;
  clientUri: string | null;
  logoUri: string | null;
  createdAt: Date | string;
}

/**
 * OAuth Authorization Code entity - Runtime representation
 */
export interface OAuthAuthorizationCode {
  code: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  scope: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  expiresAt: Date | string;
  createdAt: Date | string;
}

/**
 * OAuth Refresh Token entity - Runtime representation
 */
export interface OAuthRefreshToken {
  token: string;
  clientId: string;
  userId: string;
  scope: string | null;
  expiresAt: Date | string | null;
  createdAt: Date | string;
}

/**
 * Downstream Token entity - Runtime representation
 */
export interface DownstreamToken {
  id: string;
  connectionId: string;
  accessToken: string;
  refreshToken: string | null;
  scope: string | null;
  expiresAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  // Dynamic Client Registration info (for token refresh)
  clientId: string | null;
  clientSecret: string | null;
  tokenEndpoint: string | null;
}

/** A token as read from its row. */
export interface StoredDownstreamToken extends DownstreamToken {
  /**
   * The access token's ciphertext. Every write encrypts with a new IV, so it
   * changes on every write, even when the token itself does not.
   */
  version: string;
}

// ============================================================================
// Database Schema
// ============================================================================

// ============================================================================
// Organization SSO Table Definitions
// ============================================================================

/**
 * OIDC SSO provider configuration per organization
 */
export interface OrgSsoConfigTable {
  id: string;
  organization_id: string;
  issuer: string;
  client_id: string;
  client_secret: string; // Encrypted via vault
  discovery_endpoint: string | null;
  scopes: string; // JSON array
  domain: string; // Email domain (e.g. "company.com")
  enforced: number; // 0 or 1
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Organization SSO config - Runtime representation
 */
export interface OrgSsoConfig {
  id: string;
  organizationId: string;
  issuer: string;
  clientId: string;
  clientSecret: string; // Decrypted
  discoveryEndpoint: string | null;
  scopes: string[];
  domain: string;
  enforced: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * Sanitized SSO config for API responses (no secrets)
 */
/**
 * Per-user SSO authentication session per organization
 */
export interface OrgSsoSessionTable {
  id: string;
  user_id: string;
  organization_id: string;
  authenticated_at: string;
  expires_at: string;
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Organization SSO session - Runtime representation
 */
export interface OrgSsoSession {
  id: string;
  userId: string;
  organizationId: string;
  authenticatedAt: string;
  expiresAt: string;
  createdAt: Date | string;
}

// ============================================================================
// Better Auth Organization Tables (managed by Better Auth plugin)
// ============================================================================

/**
 * Better Auth organization table
 */
export interface BetterAuthOrganizationTable {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  metadata: string | null;
  createdAt: ColumnType<Date, string, string>;
}

/** A member's linked plan shared with their org (migration 251). */
export interface OrgSharedPlanTable {
  organization_id: string;
  provider_id: string;
  user_id: string;
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Better Auth member table (organization membership)
 */
export interface BetterAuthMemberTable {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt: ColumnType<Date, string, string>;
}

/**
 * Better Auth organization role table (custom roles)
 */
export type PermissionRequestKind = "temporary_grant" | "role_grant";
export type PermissionRequestStatus = "pending" | "approved" | "denied";

export interface PermissionRequestTable {
  id: string;
  organization_id: string;
  requester_user_id: string;
  kind: PermissionRequestKind;
  /** jsonb `{ resource: [tool] }`: written as a JSON string, read back parsed. */
  permissions: ColumnType<Permission, string, string>;
  reason: string;
  duration_seconds: number | null;
  target_role: string | null;
  status: ColumnType<
    PermissionRequestStatus,
    PermissionRequestStatus | undefined,
    PermissionRequestStatus
  >;
  expires_at: ColumnType<Date, Date, Date>;
  decided_by: string | null;
  decided_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  granted_key_id: string | null;
  granted_key_enc: string | null;
  granted_key_expires_at: ColumnType<
    Date | null,
    Date | null | undefined,
    Date | null
  >;
  granted_key_claimed_at: ColumnType<
    Date | null,
    Date | null | undefined,
    Date | null
  >;
  created_at: ColumnType<Date, Date | undefined, never>;
}

export interface BetterAuthOrganizationRoleTable {
  id: string;
  organizationId: string;
  role: string;
  permission: string; // JSON string
  createdAt: ColumnType<Date, string, string>;
}

/**
 * Monitoring Log runtime type
 */
export interface MonitoringLog {
  id?: string;
  organizationId: string;
  connectionId: string;
  toolName: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  isError: boolean;
  errorMessage?: string | null;
  durationMs: number;
  timestamp: Date | string;
  userId: string | null;
  requestId: string;
  userAgent?: string | null; // x-studio-client header
  virtualMcpId?: string | null; // Virtual MCP (Agent) ID if routed through an agent
  properties?: Record<string, string> | null; // Custom key-value metadata
}

// ============================================================================
// Event Bus Table Definitions
// ============================================================================

/**
 * Event status for delivery tracking
 * - pending: Not yet processed
 * - processing: Claimed by a worker, delivery in progress
 * - delivered: Successfully delivered
 * - failed: Max retries reached, delivery failed
 */
export type EventStatus = "pending" | "processing" | "delivered" | "failed";

/**
 * Event table definition - Stores CloudEvents
 * Follows CloudEvents v1.0 specification
 */
export interface EventTable {
  id: string; // UUID
  organization_id: string;
  // CloudEvent required attributes
  type: string; // Event type (e.g., "order.created")
  source: string; // Connection ID of publisher
  specversion: string; // Always "1.0"
  // CloudEvent optional attributes
  subject: string | null; // Resource identifier
  time: string; // ISO 8601 timestamp
  datacontenttype: string; // Content type (default: "application/json")
  dataschema: string | null; // Schema URI
  data: JsonObject<unknown> | null; // JSON payload
  // Recurring event support
  cron: string | null; // Cron expression for recurring delivery
  // Delivery tracking
  status: EventStatus;
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null; // ISO 8601 timestamp for retry
  // Audit fields
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Event entity - Runtime representation
 */
export interface Event {
  id: string;
  organizationId: string;
  type: string;
  source: string;
  specversion: string;
  subject: string | null;
  time: string;
  datacontenttype: string;
  dataschema: string | null;
  data: unknown | null;
  cron: string | null;
  status: EventStatus;
  attempts: number;
  lastError: string | null;
  nextRetryAt: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * Event subscription table definition
 * Links subscriber connections to event type patterns
 */
export interface EventSubscriptionTable {
  id: string; // UUID
  organization_id: string;
  connection_id: string; // Subscriber connection (who receives events)
  publisher: string | null; // Filter by publisher connection (null = wildcard)
  event_type: string; // Event type pattern to match
  filter: string | null; // Optional JSONPath filter on event data
  enabled: boolean;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Event subscription entity - Runtime representation
 */
export interface EventSubscription {
  id: string;
  organizationId: string;
  connectionId: string;
  publisher: string | null;
  eventType: string;
  filter: string | null;
  enabled: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * Event delivery table definition
 * Tracks per-subscription delivery status for each event
 */
export interface EventDeliveryTable {
  id: string; // UUID
  event_id: string;
  subscription_id: string;
  status: EventStatus;
  attempts: number;
  last_error: string | null;
  delivered_at: string | null; // ISO 8601 timestamp
  next_retry_at: string | null; // ISO 8601 timestamp for next retry
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Event delivery entity - Runtime representation
 */
export interface EventDelivery {
  id: string;
  eventId: string;
  subscriptionId: string;
  status: EventStatus;
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
  nextRetryAt: string | null;
  createdAt: Date | string;
}

// ============================================================================
// Virtual MCP Table Definitions
// ============================================================================

/**
 * Tool selection mode for virtual MCPs
 * - "inclusion": Include selected tools/connections (default behavior)
 * - "exclusion": Exclude selected tools/connections (inverse filter)
 */
export type ToolSelectionMode = "inclusion" | "exclusion";

/**
 * Dependency mode for connection aggregations
 * - 'direct': User explicitly added this connection to the Virtual MCP (tools exposed)
 * - 'indirect': Connection is referenced by virtual tool code (FK only, tools hidden)
 */
export type DependencyMode = "direct" | "indirect";

/**
 * Connection aggregation table definition
 * Many-to-many relationship linking VIRTUAL connections (agents) to their child connections
 * with selected tools/resources/prompts
 *
 * Note: VirtualMCPTable has been eliminated. Virtual MCPs are now stored as
 * regular connections with connection_type = 'VIRTUAL'
 */
export interface ConnectionAggregationTable {
  id: string;
  parent_connection_id: string; // The VIRTUAL connection (agent)
  child_connection_id: string; // The connection being aggregated
  selected_tools: JsonArray<string[]> | null; // null = all tools
  selected_resources: JsonArray<string[]> | null; // null = all resources, supports URI patterns with * and **
  selected_prompts: JsonArray<string[]> | null; // null = all prompts
  dependency_mode: DependencyMode; // 'direct' = tools exposed, 'indirect' = FK only
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Thread table definition
 * Threads are scopes users in organizations and store messages with Agents.
 */

/** Stored thread statuses (persisted in DB). Canonical source: @decocms/shared/sdk */
export type { ThreadStatus } from "@decocms/shared/sdk";

export interface ThreadTable {
  id: string;
  organization_id: string;
  title: string;
  description: string | null;
  hidden: boolean | null;
  status: ThreadStatus;
  trigger_id: string | null;
  context_start_message_id: string | null;
  run_owner_pod: string | null;
  run_config: ColumnType<
    Record<string, unknown> | null,
    string | null,
    string | null
  >;
  run_started_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  /** Virtual MCP (agent) this thread was initiated with */
  virtual_mcp_id: string;
  /** Git branch this thread is pinned to (repository-linked projects only) */
  branch: string | null;
  /** Dormant legacy column retained in the physical schema; runtime code ignores it. */
  sandbox_provider_kind: string | null;
  /** Harness id pinned on first message (e.g. "claude-code", "codex", "decopilot") */
  harness_id: string | null;
  /** Per-task UI state (e.g., expanded_tools for right-panel tabs) */
  metadata: ColumnType<ThreadMetadata, string | undefined, string>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
  created_by: string; // User ID;
  updated_by: string | null;
  message_storage_version: ColumnType<number, number | undefined, number>;
  last_progress_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  /** Single-writer fence for the active run; null when none minted (Phase A). */
  run_fence_token: ColumnType<string | null, string | null, string | null>;
  /**
   * Durable cancel flag (Phase C). Set by the cancel endpoint; the ingest
   * backstop rejects with 409 when non-null, regardless of fence state.
   * Null = no cancel requested; non-null timestamp = cancel was requested.
   */
  cancel_requested_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  /**
   * Human-readable reason the run was marked failed (e.g. the error message
   * from the harness or the projector). Null for runs that completed normally
   * or were failed without a reason (pre-migration rows).
   */
  failure_reason: string | null;
  /**
   * Coarse failure category. One of "harness" | "projection" | "transport" |
   * "liveness" | "stall" (the last written only by the progress-based reaper,
   * `run-registry.ts`; "liveness" is the consume-side subject-silence
   * terminal — see `projector-workflow.ts`'s `livenessFailureReason`).
   * Null for pre-migration rows or runs failed without kind information.
   */
  failure_kind: string | null;
  /**
   * Highest contiguous publish-confirmed seq for the active run. Written via a
   * monotonic CAS (only advances, never regresses). Null for pre-existing rows
   * and runs that haven't published a chunk yet. Cleared implicitly when a new
   * run resets the floor at the call site (fence epoch change).
   */
  run_acked_seq: number | null;
}

export interface Thread {
  id: string;
  organization_id: string;
  title: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string | undefined;
  hidden: boolean | null;
  status: ThreadStatus;
  trigger_id: string | null;
  context_start_message_id: string | null;
  run_owner_pod: string | null;
  run_config: Record<string, unknown> | null;
  run_started_at: string | null;
  /**
   * Progress-liveness heartbeat, bumped per streamed chunk (throttled). Used to
   * derive the virtual "expired" status while a run is streaming — the same
   * signal the reaper trusts — so a still-streaming thread never shows expired.
   * Null when the run has never streamed a chunk.
   */
  last_progress_at: string | null;
  /** Virtual MCP (agent) this thread was initiated with */
  virtual_mcp_id: string;
  /** Git branch this thread is pinned to (repository-linked projects only) */
  branch: string | null;
  /** Harness id pinned on first message (e.g. "claude-code", "codex", "decopilot") */
  harness_id: string | null;
  metadata: ThreadMetadata;
  /**
   * Message storage format for this thread's history.
   * 1 = legacy `thread_messages` rows (folded server-side as whole messages).
   * 2 = `thread_message_parts` stream-of-record (folded via `foldParts`).
   * Pinned on the thread row; read path forks on this value.
   */
  message_storage_version: number;
}

/**
 * Lifecycle states for a single async research job.
 *
 * pending   — row inserted, provider job not yet submitted (rare; the gap
 *             between INSERT and the submit call).
 * polling   — submitted to the provider, driving to terminal state.
 * completed — provider returned a final report.
 * failed    — provider reported terminal failure.
 * cancelled — user aborted; provider job (best-effort) cancelled too.
 * abandoned — sweeper flipped a stale polling row whose `last_polled_at`
 *             is older than the staleness threshold. Visible in audit logs;
 *             contrast with the old approach that silently filtered stale
 *             rows at read time.
 */
const ASYNC_RESEARCH_JOB_STATUSES = [
  "pending",
  "polling",
  "completed",
  "failed",
  "cancelled",
  "abandoned",
] as const;
export type AsyncResearchJobStatus =
  (typeof ASYNC_RESEARCH_JOB_STATUSES)[number];

export interface AsyncResearchJobCitation {
  url: string;
  title?: string;
}

export interface AsyncResearchJobTable {
  id: ColumnType<string, string | undefined, never>;
  interaction_id: string | null;
  tool_call_id: string;

  organization_id: string;
  thread_id: string;
  message_id: string | null;

  provider: string;
  model_id: string;
  query: string;

  status: AsyncResearchJobStatus;
  attempts: number;
  last_polled_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  last_error: string | null;

  input_tokens: number | null;
  output_tokens: number | null;
  citations: JsonArray<AsyncResearchJobCitation> | null;
  result_uri: string | null;
  result_preview: string | null;
  /**
   * Full report text for inline-sized completed jobs. NULL when the
   * report was offloaded to blob storage via `result_uri`. Drives the
   * replay path so a re-entry with the same tool_call_id returns the
   * exact original content (not the truncated preview).
   */
  result_content: string | null;

  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
  completed_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
}

/** Runtime representation of an async research job (decoded JSON columns). */
export interface AsyncResearchJob {
  id: string;
  interactionId: string | null;
  toolCallId: string;

  organizationId: string;
  threadId: string;
  messageId: string | null;

  provider: string;
  modelId: string;
  query: string;

  status: AsyncResearchJobStatus;
  attempts: number;
  lastPolledAt: string | null;
  lastError: string | null;

  inputTokens: number | null;
  outputTokens: number | null;
  citations: AsyncResearchJobCitation[] | null;
  resultUri: string | null;
  resultPreview: string | null;
  resultContent: string | null;

  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ThreadMessageTable {
  id: string;
  thread_id: string;
  metadata: string | null;
  parts: JsonArray<Record<string, unknown>>;
  role: "user" | "assistant" | "system";
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}
export interface ThreadMessage extends ChatMessage {
  thread_id: string;
  created_at: string;
  updated_at: string;
}

export type PartKind =
  | "text"
  | "reasoning"
  | "tool_call"
  | "tool_result"
  | "file"
  | "error"
  | "finish";

export interface ThreadMessagePartTable {
  id: string; // "<run_id>:<message_id>:<seq>"
  seq: number; // integer, monotonic per message
  org_id: string;
  thread_id: string;
  run_id: string;
  message_id: string;
  role: "user" | "assistant" | "system";
  kind: PartKind;
  payload: unknown; // jsonb
  payload_ref: string | null;
  metadata: unknown | null; // jsonb
  created_at: string; // ISO; derived from durable seq order, NOT now+i
  /**
   * Wall clock at INSERT, stamped by Postgres (migration 174). `created_at` is
   * an ordering key (`base + seq`), so it cannot answer "when did this row
   * actually land" — this can. Never insertable/updatable: the default is the
   * only writer, which is what keeps it honest. NULL on rows predating 174.
   */
  persisted_at: ColumnType<Date | null, never, never>;
}

// ============================================================================
// Member Tags Table Definitions
// ============================================================================

/** Per-org billing identity (migration 139). Platform-written only —
 *  never writable by org members. */
export interface OrganizationBillingTable {
  organization_id: string;
  /** Subscription status: "none" | "active" | "past_due" | "canceled". */
  status: ColumnType<string, string | undefined, string>;
  stripe_customer_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  stripe_subscription_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  current_period_end: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** High-water mark of the newest applied Stripe event's `created` time
   *  (migration 142) — older webhook deliveries are skipped, so out-of-order
   *  redeliveries can never regress subscription state. */
  last_stripe_event_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/**
 * Organization tag table definition
 * Stores normalized tag definitions per organization
 */
export interface OrganizationTagTable {
  id: string;
  organization_id: string;
  name: string;
  /** Hex color (e.g. "#3b82f6") the tag renders its dot with. Null pre-dates
   *  task-board tags, which is the only place color is set today. */
  color: string | null;
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Organization tag entity - Runtime representation
 */
export interface OrganizationTag {
  id: string;
  organizationId: string;
  name: string;
  color: string | null;
  createdAt: Date | string;
}

/**
 * Member tag junction table definition
 * Links members to tags (many-to-many)
 */
export interface MemberTagTable {
  id: string;
  member_id: string;
  tag_id: string;
  created_at: ColumnType<Date, Date | string, never>;
}

/**
 * Member tag entity - Runtime representation
 */
export interface MemberTag {
  id: string;
  memberId: string;
  tagId: string;
  createdAt: Date | string;
}

// ============================================================================
// Automations Table Definitions
// ============================================================================

/**
 * Automation table definition
 * Stores automation configurations with agent, messages, and model settings
 */
export interface AutomationTable {
  id: string;
  organization_id: string;
  name: string;
  active: boolean;
  created_by: string;
  messages: string;
  models: string;
  // JSON-encoded string[] of model-facing tool names the run is restricted to.
  // null = all of the bound agent's tools (default / pre-existing behavior).
  tools: string | null;
  temperature: number;
  // Parent agent-loop step cap (AI SDK stopWhen). null = PARENT_STEP_LIMIT.
  max_agent_steps: number | null;
  virtual_mcp_id: string;
  /** JSON `{connection_id, tool, arguments}`: a fire calls this tool itself
   *  instead of running the agent. null on an agent automation. */
  tool_call: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** Set on a built-in automation Studio seeds in every org (see
   *  `automations/builtin.ts`); null on the ones people create. */
  system_key: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * Automation entity - Runtime representation
 */
export interface Automation {
  id: string;
  organization_id: string;
  name: string;
  active: boolean;
  created_by: string;
  messages: string;
  models: string;
  tools: string | null;
  temperature: number;
  max_agent_steps: number | null;
  virtual_mcp_id: string;
  tool_call: string | null;
  system_key: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Automation trigger table definition
 * Defines when automations should run (cron or event-based)
 */
export interface AutomationTriggerTable {
  id: string;
  automation_id: string;
  type: string;
  cron_expression: string | null;
  connection_id: string | null;
  event_type: string | null;
  params: string | null; // JSON string
  last_run_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  next_run_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  // For webhook triggers: Better Auth apikey.id used to authenticate POSTs.
  // Null for cron/event triggers.
  api_key_id: string | null;
  // For board_column_transition triggers: the column a card entered, and
  // which moves count by where it came from. Null / '{}' for the others.
  column_key: string | null;
  from_kind: BoardTransitionFromKind | null;
  from_statuses: ColumnType<string[], string[] | undefined, string[]>;
  created_at: ColumnType<Date, Date | string, never>;
}

/** Which moves into a column a `board_column_transition` trigger answers, by
 *  where the card came from. */
export type BoardTransitionFromKind = "any" | "earlier" | "later" | "statuses";

/**
 * A message-trigger automation's segment of a channel conversation, and the
 * Studio thread its turns go to (migration 305). One per (automation, segment
 * key): each automation has its own threads.
 */
export interface ChannelSegmentTable {
  id: string;
  organization_id: string;
  automation_id: string;
  /** The trigger whose config (debounce, delivery) the segment last matched. */
  trigger_id: string | null;
  /** `chseg:<connection>:<conversation>:<anchor message>`. */
  segment_key: string;
  connection_id: string;
  conversation_id: string;
  anchor_message_id: string;
  scope_author_id: string | null;
  native_thread: boolean;
  thread_id: string | null;
  opened_at: ColumnType<Date, Date | string | undefined, never>;
  last_message_at: ColumnType<Date, Date | string, Date | string>;
  /**
   * The last delivered message, by when it arrived (its
   * `channel_segment_messages.created_at`) and its id: the pump delivers in
   * arrival order, so a late copy with an older source timestamp still goes.
   */
  delivered_through_ts: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  delivered_through_id: string | null;
  /** Migration 320: a turn took through `delivered_through` (from
   *  `taken_after_*`) and hasn't finished; the next turn takes it again. */
  taken_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  taken_after_ts: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  taken_after_id: ColumnType<string | null, string | null | undefined>;
  closed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  closed_why: string | null;
}

/** A channel message's segment, for the reply chain and the pump's read. */
export interface ChannelSegmentMessageTable {
  segment_id: string;
  connection_id: string;
  conversation_id: string;
  message_id: string;
  ts: ColumnType<Date, Date | string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A founder DM hand-over Dex's DM automation took (migration 311). */
export interface ChannelHandoverTable {
  event_key: string;
  organization_id: string;
  trigger_id: string;
  pump: ColumnType<unknown, string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A turn a segment's pump delivered, for the hourly caps (migration 313). */
export interface ChannelSegmentTurnTable {
  /** The turn's message id (`turnMessageId`): a retried delivery counts once. */
  id: string;
  segment_id: string;
  automation_id: string;
  organization_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A message an agent will send to a channel conversation later — see migration 318. */
export interface ChannelFollowUpTable {
  id: string;
  organization_id: string;
  automation_id: string;
  connection_id: string;
  conversation_id: string;
  fire_at: ColumnType<Date, Date | string, Date | string>;
  /** A recurring one's schedule (cron, UTC): `fire_at` is its next run. */
  cron: string | null;
  fired_at: ColumnType<Date | null, never, Date | string | null>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A connect link sent from a segment, kept until it expires — see migration 339. */
export interface ChannelConnectWaitTable {
  id: string;
  organization_id: string;
  segment_id: string;
  kind: "connection" | "wordpress" | "repository";
  /** Set only for a `connection`. */
  connection_id: string | null;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  resumed_at: ColumnType<Date | null, never, Date | string | null>;
}

/** One fire claimed per (trigger, event) — see migration 241. */
export interface AutomationTriggerFireTable {
  trigger_id: string;
  event_key: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/**
 * Automation trigger entity - Runtime representation
 */
export interface AutomationTrigger {
  id: string;
  automation_id: string;
  type: AutomationTriggerType;
  cron_expression: string | null;
  connection_id: string | null;
  event_type: string | null;
  params: string | null;
  last_run_at: string | null;
  next_run_at: string | null;
  api_key_id: string | null;
  column_key: string | null;
  from_kind: BoardTransitionFromKind | null;
  from_statuses: string[];
  created_at: string;
}

export type AutomationTriggerType =
  | "cron"
  | "event"
  | "webhook"
  | "board_column_transition"
  | "board_pr_ready"
  | "linked_chat_run"
  | "board_pr_merged"
  | "chat_pr_opened"
  | "card_mention"
  | "github_pull_request"
  | "alert_opened"
  | "channel_trigger";

/**
 * Trigger callback token table - stores hashed tokens for external MCP callbacks
 */
export interface TriggerCallbackTokenTable {
  id: string;
  organization_id: string;
  connection_id: string;
  token_hash: string;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface KVTable {
  organization_id: string;
  key: string;
  value: JsonObject<Record<string, unknown>>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

/** Each organization repository's last built Freestyle repo snapshot. */
export interface SandboxRepoSnapshotTable {
  organization_id: string;
  repo_url: string;
  /** '' for the default install. */
  install_command: ColumnType<string, string | undefined, string>;
  base_snapshot: string;
  snapshot_slug: string;
  head_commit: string;
  lockfile_hash: string | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface SandboxProviderStateTable {
  user_id: string;
  project_ref: string;
  sandbox_provider_kind: string;
  handle: string;
  state: JsonObject<Record<string, unknown>>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

// ============================================================================
// Organization Domain Table Definition
// ============================================================================

export type DomainJoinMode = "off" | "request";
export type DomainVerificationStatus = "pending" | "verified";
export type DomainVerificationMethod = "email" | "dns";

export interface OrganizationDomainTable {
  id: string;
  organization_id: string;
  domain: string;
  join_mode: DomainJoinMode;
  verification_status: DomainVerificationStatus;
  verification_method: DomainVerificationMethod | null;
  verification_token: string | null;
  verified_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

export interface OrganizationDomain {
  id: string;
  organizationId: string;
  domain: string;
  joinMode: DomainJoinMode;
  verificationStatus: DomainVerificationStatus;
  verificationMethod: DomainVerificationMethod | null;
  verificationToken: string | null;
  verifiedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export type JoinRequestStatus = "pending" | "approved" | "denied";

export interface OrganizationJoinRequestTable {
  id: string;
  organization_id: string;
  user_id: string;
  status: JoinRequestStatus;
  decided_by: string | null;
  decided_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

export interface OrganizationJoinRequest {
  id: string;
  organizationId: string;
  userId: string;
  status: JoinRequestStatus;
  decidedBy: string | null;
  decidedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface OrganizationInviteLinkTable {
  id: string;
  organization_id: string;
  token_hash: string;
  role: string;
  redirect_path: string | null;
  created_by: string | null;
  expires_at: ColumnType<Date, Date | string, never>;
  revoked_at: ColumnType<Date | null, Date | string | null, Date | string>;
  use_count: ColumnType<number, number | undefined, number>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface ShortLinkTable {
  id: string;
  organization_id: string;
  target_path: string;
  label: string;
  title: string;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface OrganizationInviteLink {
  id: string;
  organizationId: string;
  role: string;
  redirectPath: string | null;
  createdBy: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  useCount: number;
  createdAt: Date;
}

// ============================================================================
// Org Sites (asset tenancy: org owns globally-unique site slugs)
// ============================================================================

export interface OrgSiteTable {
  // Globally-unique site slug = object-key prefix namespace in the shared
  // tenant bucket. Primary key enforces global uniqueness across orgs.
  slug: string;
  // NULL = tombstone: the org was deleted and the slug stays reserved forever.
  organization_id: ColumnType<string | null, string, string | null>;
  // Provenance of the claim: 'deco-import' (migrated) or 'manual'.
  source: ColumnType<string, string | undefined, string>;
  // The project (VIRTUAL connection) this slug is the site of; one per project.
  project_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  // First time the slug was linked to a project; never cleared.
  linked_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface OrgSite {
  slug: string;
  /** Null for a tombstone (its org was deleted): reserved, nobody can claim it. */
  organizationId: string | null;
  source: string;
  /** The project this slug is the site of, if linked. */
  projectId: string | null;
  /** When the slug was first linked to a project; set once, never cleared. */
  linkedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** A site and the project it is linked to, when that project is its org's. */
export interface OrgSiteWithProject {
  slug: string;
  organizationId: string;
  /** The linked project id, as `org_sites` stores it. */
  projectId: string | null;
  /** That project, or null when none is linked or it is not the org's. */
  project: {
    id: string;
    title: string;
    metadata: Record<string, unknown> | null;
  } | null;
}

// ============================================================================
// Hosted CMS named drafts (migration 263)
// ============================================================================

/** How a draft or revision was made, set by the server from the auth method. */
export type CmsVia = "studio" | "cli" | "token" | "studio-agent" | "editor";

export interface CmsDraftTable {
  /** The `org_sites` slug. */
  site: string;
  /** Unique within the site; the Studio editor's draft is its thread's branch. */
  name: string;
  /** The random slug of the draft folder `sites/<site>/drafts/<slug>/`; never changes. */
  slug: string;
  created_by: string;
  via: CmsVia;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface CmsDraftRow {
  site: string;
  name: string;
  slug: string;
  createdBy: string;
  via: CmsVia;
  createdAt: string;
}

/** A site's draft as the list answers it: with the name and dot color its
 *  `project_drafts` row gives it, null without one. */
export interface CmsDraftListRow extends CmsDraftRow {
  label: string | null;
  color: string | null;
}

// ============================================================================
// A project's named drafts (migration 328)
// ============================================================================

export interface ProjectDraftTable {
  /** The project, a VIRTUAL row in `connections`. */
  project_id: string;
  /** The branch the draft is on; for a hosted CMS draft, its name. */
  branch: string;
  name: string;
  /** Dot color token in the version switcher, e.g. `orange`. */
  color: string;
  /** The runtime a session on it opens in; null: the project's default. */
  runtime: "cms" | "sandbox" | null;
  /** `pull-request`: a CMS session on it renders on the deploy preview of the
   *  branch's open pull request, so its code changes show. */
  preview: "pull-request" | null;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A project's named draft, as the version switcher lists it. */
export interface ProjectDraft {
  branch: string;
  name: string;
  color: string;
  runtime: "cms" | "sandbox" | null;
  preview: "pull-request" | null;
  createdBy: string | null;
  createdAt: string;
}

/** A draft in the hosted CMS that no `project_drafts` row names. */
export interface UnlistedCmsDraft {
  name: string;
  color: string;
  via: CmsVia;
  createdBy: string;
  createdAt: string;
}

// ============================================================================
// Fast Preview saves held in Studio (migration 264)
// ============================================================================

export interface DecofilePendingBlockTable {
  organization_id: string;
  virtual_mcp_id: string;
  branch: string;
  block_key: string;
  /** The block's JSON text (key order kept); null when the save deleted it. */
  content: string | null;
  /** Reassigned on every write; bigint comes back as a string. */
  revision: ColumnType<string, never, string>;
  updated_by: string | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One block saved on a branch and not committed yet. */
export interface DecofilePendingBlock {
  blockKey: string;
  /** The block's new content, or null when it was deleted. */
  content: Record<string, unknown> | null;
  revision: string;
}

// ============================================================================
// Organization Notices (deployment-admin billing warning / block)
// ============================================================================

export interface OrganizationNoticeTable {
  id: string;
  organization_id: string;
  /** 'warn' renders a banner; 'block' replaces the org UI and gates writes. */
  severity: string;
  title: string;
  message: string;
  cta_label: string | null;
  cta_url: string | null;
  /** 'manual' (typed in the admin UI) or, later, an invoice sync's id. */
  source: ColumnType<string, string | undefined, string>;
  resolved_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  resolved_by: string | null;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface OrganizationNotice {
  id: string;
  organizationId: string;
  severity: OrgNoticeSeverity;
  title: string;
  message: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  source: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

// ============================================================================
// Org Repo Sync (per-org GitHub repo → org-fs volume mirror)
// ============================================================================

export interface OrgRepoSyncTable {
  id: ColumnType<string, string | undefined, never>;
  organization_id: string;
  /** Repo-scoped `mcp-github` connection the sync mints tokens from; null
   *  once the sync is backed by a first-class `repository_id` instead. */
  connection_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  repo_owner: string;
  repo_name: string;
  ref: ColumnType<string, string | undefined, string>;
  /** Same shape as PublicSkillSetSource.paths: [{from, to?}]. */
  paths: ColumnType<
    Array<{ from: string; to?: string }>,
    string | undefined,
    string
  >;
  volume: string;
  /** First-class repository (migration 204); null until backfilled/linked. */
  repository_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  last_synced_at: ColumnType<Date | null, never, Date | string | null>;
  last_sync_error: ColumnType<string | null, never, string | null>;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface OrgRepoSync {
  id: string;
  organizationId: string;
  connectionId: string | null;
  repositoryId: string | null;
  repoOwner: string;
  repoName: string;
  ref: string;
  paths: Array<{ from: string; to?: string }>;
  volume: string;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type TaskBoardItemStatus =
  | "triage"
  | "todo"
  | "in_progress"
  | "in_review"
  | "qa"
  | "customer_approval"
  | "ready_for_deployment"
  | "post_deploy_validation"
  | "done"
  | "archived";

export type TaskBoardItemPriority =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "urgent";

/** What KIND of work a card is — its shape, not its area (that's tags). */
export type TaskBoardItemType =
  | "bug"
  | "feature"
  | "chore"
  | "spike"
  | "security";

export interface TaskBoardItemTable {
  harness_id: ColumnType<
    TaskBoardHarnessId,
    TaskBoardHarnessId | undefined,
    TaskBoardHarnessId
  >;
  id: string;
  organization_id: string;
  title: string;
  description: string | null;
  /** The key of the column the card sits in — free text, because on a board
   *  whose columns are the org's own the key comes from their tracker. */
  status: ColumnType<string, string | undefined, string>;
  priority: ColumnType<
    TaskBoardItemPriority,
    TaskBoardItemPriority | undefined,
    string
  >;
  type: ColumnType<TaskBoardItemType, TaskBoardItemType | undefined, string>;
  assignee_id: string | null;
  assigned_by: string | null;
  repo: string | null;
  /** First-class repository (migration 204); null until backfilled/linked. */
  repository_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** The project the card belongs to (`connections.id`, migration 249). */
  virtual_mcp_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** The card this one sits under: an epic, or a card it is a subtask of
   *  (migration 257). */
  parent_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  is_epic: ColumnType<boolean, boolean | undefined, boolean>;
  /** The sprint the card is planned into (`task_board_sprints.id`); null =
   *  backlog. */
  sprint_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  due_date: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** The card's issue in the tracker it came from (`{site}/browse/{KEY}`), for
   *  a human to open. Written by the Jira pull; null for a card Studio owns.
   *  Deliberately NOT in the description — see migration 198. */
  /** What created the card, when not a person or an import: `jira` for the
   *  hidden anchor a Jira-triggered run hangs off. Null for a card the board
   *  shows. */
  source: ColumnType<"jira" | null, "jira" | null | undefined, "jira" | null>;
  external_url: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** Paths the task's work created or edited (`["/cliente-vip"]`), joined onto
   *  a PR's deploy-preview origin by the card. Reported by the run through
   *  `TASK_BOARD_ITEM_UPDATE`; null for a task that never named one. */
  preview_routes: ColumnType<
    string[] | null,
    string | null | undefined,
    string | null
  >;
  /** A preview URL the run recorded for a change request whose CI names none.
   *  Only on the repository's `preview_host` — see migration 329. */
  preview_url: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** Sender-minted finding identity (e.g. `diag:{domain}:{check_id}`) — the
   *  import refreshes an OPEN item with the same key instead of duplicating
   *  it. Null for human-created cards. */
  external_key: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** The channel message the card was opened for, where its result is posted
   *  back (`ChannelOrigin`, read through `ChannelOriginSchema`). Written only
   *  by `setChannelOrigin`; no tool, update or import path touches it. */
  channel_origin: ColumnType<unknown, string | null | undefined, string | null>;
  /** Set when a reports-pushed finding's card is dismissed (its "delete") —
   *  the card leaves the board and the import skips its `external_key`, so the
   *  finding doesn't return on the next scan. Null for a live card. Cleared by
   *  `TASK_BOARD_DISMISSED_RESTORE`. */
  dismissed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** Manual drag-to-reorder position within a lane, ascending. */
  sort_order: ColumnType<number, number | undefined, number>;
  /** Per-org sequence behind the card's human key (`DECO-01`), assigned once at
   *  create. Never null (enforced by migration 172). */
  key_seq: ColumnType<number, number | undefined, never>;
  /** When the review sweeper last reconciled this card. Null = never, which is
   *  always due. The sweeper's interval hangs off this column rather than off
   *  its own timer so that every replica shares one budget and a permanently
   *  parked card costs one GitHub round-trip per interval, not one per tick —
   *  see `migrations/166-task-board-last-swept-at.ts`. Not `updated_at`: a
   *  sweep is not a user-visible edit. */
  last_swept_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** When this card's CURRENT review cycle opened — the boundary that decides
   *  which reviewer verdicts still count (`reviewCycleStart`). Null = no cycle
   *  open, i.e. nothing is waiting on a reviewer.
   *
   *  It is a column rather than a derivation off the newest
   *  `status_changed → in_review` precisely so the cycle does NOT ride on the
   *  lane: an agent reviewer runs while the card reads In Progress, which it
   *  could not do while moving the card meant resetting the cycle. See
   *  `migrations/190-task-board-review-cycle-started-at.ts`. */
  review_cycle_started_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** When this card is next due for an automatic re-dispatch after its run
   *  failed on infrastructure. Null = not waiting on a retry. Lives on the row
   *  so the schedule survives a pod restart — see
   *  `migrations/167-task-board-run-retry.ts`. */
  retry_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** How many infrastructure retries this card has already spent. Counted on
   *  the card, not the thread: each attempt is a NEW thread, so a per-thread
   *  counter would reset every time and never exhaust. */
  retry_attempts: ColumnType<number, number | undefined, number>;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** A sprint the board owns (migration 236). Days are `date` columns, read
 *  back as `YYYY-MM-DD` text by the storage adapter. */
export interface TaskBoardSprintTable {
  id: string;
  organization_id: string;
  name: string;
  state: ColumnType<SprintState, SprintState | undefined, SprintState>;
  start_date: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  end_date: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/**
 * Instructions appended to the system prompt of every agent run dispatched
 * from a board card (migration 197). `column_key` null is the org-wide row;
 * a non-null key scopes the text to one column.
 */
export interface TaskBoardPromptTable {
  id: string;
  organization_id: string;
  column_key: string | null;
  prompt: string;
  skills: ColumnType<string[], string[] | undefined, string[]>;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One processed task-board import request: PK (organization_id, run_id).
 *  Claimed inside the import's transaction — a replay of the same run (the
 *  reports worker's payment success page and Stripe webhook both push) loses
 *  the claim and no-ops instead of duplicating the board. */
export interface TaskBoardImportRunTable {
  organization_id: string;
  run_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** One per demo org; see `tools/demo-board/snapshot.ts` for `snapshot`. */
export interface DemoBoardSnapshotTable {
  organization_id: string;
  snapshot: ColumnType<unknown, string, string>;
  frozen_item_ids: ColumnType<unknown, string, string>;
  pr_cards: ColumnType<unknown, string, string>;
  captured_at: ColumnType<Date, Date | string, Date | string>;
  captured_by: string;
  last_reset_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  last_reset_error: string | null;
  dead_preview_urls: ColumnType<
    unknown,
    string | null | undefined,
    string | null
  >;
}

/** Join row: a task board item ↔ an agent thread (many-to-many). */
export interface TaskBoardItemThreadTable {
  task_board_item_id: string;
  thread_id: string;
  organization_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Join row: a task board item ↔ a GitHub pull request an agent opened for it. */
export interface TaskBoardItemPrTable {
  task_board_item_id: string;
  organization_id: string;
  url: string;
  pr_number: number;
  repo_owner: string;
  repo_name: string;
  /** Source GitHub MCP connection, when the PR was opened via MCP. Null for
   *  bash-opened PRs — the live fetcher falls back to the org's shared conn. */
  connection_id: string | null;
  /** First-class repository (migration 204); null until backfilled/linked. */
  repository_id: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** One comment on a task. `parent_id` NULL means a thread root; a reply always
 *  points at a root (one level only). `resolved` is a thread property, so it is
 *  only meaningful on roots. Org scope comes from the task. */
export interface TaskBoardCommentTable {
  id: string;
  task_board_item_id: string;
  parent_id: string | null;
  author_id: string;
  /** The agent run that wrote it (migration 187); null for a human's comment. */
  thread_id: string | null;
  /** Migration 234. */
  audience: ColumnType<
    TaskCommentAudience,
    TaskCommentAudience | undefined,
    TaskCommentAudience
  >;
  body: string;
  resolved: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One review claim: a (task, reviewer, review-cycle) slot, minted at reviewer
 *  dispatch. The primary key dedups concurrent enqueues; `token` binds the
 *  reviewer's decision back to the run that was dispatched. */
export interface TaskBoardReviewClaimTable {
  task_board_item_id: string;
  reviewer: string;
  cycle_at: ColumnType<Date, Date | string, never>;
  token: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Join row: a task board item ↔ an org tag (many-to-many). `id` is the tag's
 *  id; both sides are org-scoped already, so the join carries no org column. */
export interface TaskBoardItemTagTable {
  task_board_item_id: string;
  id: string;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A tag attached to a task, snapshotted for rendering (name/color can change
 *  independently of the task), plus who attached it and when. */
export interface TaskBoardItemTagRef {
  id: string;
  name: string;
  color: string | null;
  createdBy: string;
  createdAt: string;
}

/**
 * A change request linked to a task — identity only. Title/state are fetched
 * live through a `ChangeRequestClient`.
 *
 * `url` is the identity that matters: it names the provider, the host and the
 * repository path, which is the only shape a GitLab project nested in
 * subgroups fits. `repoOwner`/`repoName` are the pre-provider split, kept for
 * the legacy readers; `repositoryId` is the credential, and `connectionId` the
 * legacy one it replaces.
 */
export interface TaskBoardItemPrRef {
  url: string;
  number: number;
  repoOwner: string;
  repoName: string;
  connectionId: string | null;
  repositoryId: string | null;
  createdAt: string;
}

/**
 * One reviewer's standing verdict, within the task's CURRENT review cycle.
 * Verdicts from before it last entered In Review are stale and not reported;
 * absent from the array = that reviewer has not decided yet.
 *
 * A reviewer thread that reads `completed` may well have asked for changes, so
 * thread status cannot stand in for this.
 */
export interface TaskBoardItemReviewVerdict {
  reviewer: ReviewerKind;
  verdict: "approved" | "changes_requested";
  /** Whether the approval was token-verified. An unverified approval still
   *  counts as an approval, but it can never satisfy the auto-merge gate — see
   *  `approvedButUnverified`, which is why the flag travels with the verdict
   *  rather than being collapsed into it. Always false for a change-request. */
  verified: boolean;
}

/** A thread linked to a task, with the run state the board needs to render it. */
export interface TaskBoardItemThreadRef {
  threadId: string;
  /** Owning agent — needed to open the thread's chat. */
  virtualMcpId: string | null;
  status: ThreadStatus | null;
  title: string | null;
  /** Latest assistant text, for the card's one-line activity preview. */
  lastMessage: string | null;
  /** True when a repo is bound to the thread (`metadata.repository`) — the
   *  card opens the live dev Preview instead of staying on the board. */
  hasPreview: boolean;
  /** `threads.failure_kind` — null unless `status` is `failed`. Some kinds mean
   *  the failure is settled history rather than the task's outcome; see
   *  `isResolvedRunFailure`. */
  failureKind: string | null;
  /** True when the thread has at least one message in either storage format.
   *  False means it was created and never used — clicking "New chat" persists
   *  the row up-front, and `create` defaults `status` to "completed", so such a
   *  thread looks finished without ever having run. Status alone can't tell the
   *  two apart; see `shouldAdvanceToReview`. */
  hasMessages: boolean;
  /** Newest of the thread's `updated_at` / `last_progress_at` — the same
   *  heartbeat the stall reaper trusts. A non-terminal thread whose heartbeat
   *  went cold is not running, whatever its status says; see
   *  `reviewerHandledThisCycle`. */
  lastActiveAt: string;
  /** What this run has cost so far, in USD, summed from the usage the harness
   *  recorded on each assistant message. `null` when nothing is recorded yet
   *  (a run that has not finished a message, or a harness that reports no
   *  cost) — which is NOT the same as zero. An estimate the provider reported,
   *  never a billed amount. */
  costUsd: number | null;
  /** Which provider `costUsd` was spent against (`claude-subscription`,
   *  `openrouter`, …). `null` when unrecorded, or when the run's steps did not
   *  all agree — the board turns this into a claim about whose money paid, so
   *  a mixed run must read as unknown rather than pick one. */
  costProvider: string | null;
  createdAt: string;
}

export interface TaskBoardItem {
  harnessId: TaskBoardHarnessId;
  /** The epic or card this one sits under; null at the top level. */
  parentId: string | null;
  isEpic: boolean;
  id: string;
  organizationId: string;
  title: string;
  description: string | null;
  status: TaskBoardItemStatus;
  priority: TaskBoardItemPriority;
  /** What kind of work this is. Required; defaults to `chore`. */
  type: TaskBoardItemType;
  assigneeId: string | null;
  assignedBy: string | null;
  /** `owner/name` of the repo (site) this task pertains to. Nullable: tasks
   *  created org-wide (no site context) carry none. */
  repo: string | null;
  /**
   * The first-class repository this task was written against, when its writer
   * knew it. Preferred over `repo` when binding a run's checkout: a name can
   * match two rows in an org that mirrors a repository across hosts, an id
   * cannot. Null for a card that names only a name, or none at all.
   */
  repositoryId: string | null;
  /** The project this card belongs to, and the agent a built-in works on it as;
   *  a run still checks out `repo`/`repositoryId`. Null leaves the card
   *  attributed by its repository and runs, as before migration 249. */
  virtualMcpId: string | null;
  /** The sprint this card is planned into; null = backlog. */
  sprintId: string | null;
  dueDate: string | null;
  /** Manual drag-to-reorder position within a lane, ascending. */
  sortOrder: number;
  /** Per-org sequence behind the card's human key (`DECO-01`), never null. */
  keySeq: number;
  /** Link to that issue in the tracker, for a human to open. Never part of the
   *  description, which is quoted into agent prompts verbatim. */
  externalUrl: string | null;
  /** Paths this task's work created or edited; empty when it named none. */
  previewRoutes: string[];
  /** A preview URL the run recorded, on the repository's preview host. */
  previewUrl: string | null;
  /** `jira` for the hidden anchor of a Jira-triggered run; null for a card the
   *  board shows. */
  source: "jira" | null;
  /** Infrastructure retries already spent on this card's runs — the budget
   *  `reactToFailedTaskRun` spends against `MAX_RUN_RETRIES`. */
  retryAttempts: number;
  /** When this card's current review cycle opened; null when none is open.
   *  The anchor every cycle-scoped reducer takes (`reviewCycleStart`), and the
   *  one thing that says "a reviewer owns this card" independently of its
   *  lane — see `reviewCycleOpen`. */
  reviewCycleStartedAt: string | null;
  /** Agent threads linked to this task (most-recent first). */
  threads: TaskBoardItemThreadRef[];
  /** Org tags attached to this task, name ascending. */
  tags: TaskBoardItemTagRef[];
  /** Each reviewer's standing verdict in the current review cycle, in
   *  `REVIEWER_KINDS` order. Reviewers that have not decided are absent. */
  reviewVerdicts: TaskBoardItemReviewVerdict[];
  /** When the card entered its current status; null when the log cannot say. */
  statusSince: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** What happened, for one entry in a task's change timeline. Derived from
 *  `TASK_BOARD_ACTIVITY_ACTIONS`, which the DB's CHECK constraint mirrors. */
export type { TaskBoardActivityAction };

/** Append-only: who did what to a task, and when. */
export interface TaskBoardActivityTable {
  id: string;
  task_board_item_id: string;
  action: TaskBoardActivityAction;
  /** The user who did it; null when the agent/system did, or when that user's
   *  account was deleted (FK `on delete set null`). */
  actor_id: string | null;
  data: ColumnType<
    Record<string, unknown> | null,
    string | null | undefined,
    string | null
  >;
  /** Updatable: a burst of prose edits coalesces onto one entry, moving it
   *  forward instead of appending a near-duplicate (`touchRecentActivity`). */
  occurred_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface TaskBoardActivity {
  id: string;
  taskBoardItemId: string;
  action: TaskBoardActivityAction;
  actorId: string | null;
  /** Event payload — e.g. { from, to } for a status/assignee change. */
  data: Record<string, unknown>;
  occurredAt: string;
}

/** Per-org Jira Cloud integration config. */
export interface OrgJiraIntegrationTable {
  id: ColumnType<string, string | undefined, never>;
  organization_id: string;
  site_url: string;
  email: string;
  /** Vault-encrypted Jira API token (Basic auth pairs it with `email`). */
  api_token: string;
  created_by: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  /** Migration 301: the site's native channel connection. */
  connection_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  /** Migration 302: vault-encrypted secret Jira signs deliveries with. */
  webhook_signing_secret: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
}

export interface OrgJiraIntegration {
  id: string;
  organizationId: string;
  siteUrl: string;
  email: string;
  /** Decrypted — never include in tool outputs. */
  apiToken: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** The site's channel connection; null until the next save recreates it. */
  connectionId: string | null;
}

/** Board card ↔ Jira issue link: the issue a card stands for. */
export interface TaskBoardItemJiraLinkTable {
  item_id: string;
  organization_id: string;
  jira_issue_id: string;
  jira_issue_key: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** One row per Jira transition a run was dispatched for — the fence between
 *  a redelivered webhook, the safety-net poll, and a second paid run. */
export interface JiraTriggerClaimTable {
  organization_id: string;
  jira_issue_id: string;
  changelog_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/**
 * Complete database schema
 * All tables exist within the organization scope (database boundary)
 *
 * NOTE: This uses *Table types with ColumnType for proper Kysely type mapping
 * NOTE: Organizations, teams, members, and roles are managed by Better Auth organization plugin
 */
/** Who follows a task. No row = never involved; `subscribed = false` = muted on
 *  purpose, which auto-subscribe must never overwrite. */
export interface NotificationSubscriptionTable {
  id: string;
  user_id: string;
  task_board_item_id: string;
  subscribed: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One row per recipient per event. Immutable except for the two timestamps,
 *  each of which is the record of its own event. */
export interface NotificationTable {
  id: string;
  user_id: string;
  /** Its own column, never a join: tenancy must stay one indexable equality. */
  organization_id: string;
  task_board_item_id: string;
  type: NotificationType;
  /** Null = the agent/system did it, or the actor's account was deleted. */
  actor_id: string | null;
  /** Everything the inbox row renders — see `NotificationDataSchema`. */
  data: ColumnType<Record<string, unknown>, string, string>;
  read_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  emailed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

// ============================== Git providers ===============================

export type GitProviderKindColumn = "github" | "gitlab" | "bitbucket";
export type GitAuthKindColumn = "github_app" | "oauth" | "token" | "github_cli";
export type GitAccountStatusColumn = "active" | "revoked";

export interface GitProviderAccountTable {
  /**
   * The granted repositories of the installation, by id. Null is the whole
   * installation; an empty list would grant nothing and is never written.
   */
  installation_repository_ids: ColumnType<
    number[] | null,
    string | null | undefined,
    string | null
  >;
  installation_authorized_by: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  id: ColumnType<string, string | undefined, never>;
  organization_id: string;
  type: GitProviderKindColumn;
  host: string;
  auth_kind: GitAuthKindColumn;
  external_account_id: string;
  login: string;
  avatar_url: string | null;
  /** bigint: pg returns it as a string. */
  installation_id: ColumnType<
    string | number | null,
    string | number | null | undefined,
    string | number | null
  >;
  /** Legacy `mcp-github` connection whose grant a backfilled account borrows. */
  credential_connection_id: string | null;
  status: ColumnType<
    GitAccountStatusColumn,
    GitAccountStatusColumn | undefined,
    GitAccountStatusColumn
  >;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface GitProviderAccountCredentialTable {
  account_id: string;
  access_token: string; // Encrypted
  refresh_token: string | null; // Encrypted
  scope: string | null;
  expires_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  client_id: string | null;
  client_secret: string | null; // Encrypted
  token_endpoint: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface GitProviderOAuthStateTable {
  id: string;
  organization_id: string;
  user_id: string;
  provider: GitProviderKindColumn;
  host: string;
  return_to: string;
  expires_at: ColumnType<Date, Date | string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface RepositoryTable {
  id: ColumnType<string, string | undefined, never>;
  organization_id: string;
  account_id: string | null;
  provider: GitProviderKindColumn;
  host: string;
  path: string;
  external_id: string | null;
  default_branch: string | null;
  web_url: string;
  visibility: "public" | "private" | "internal" | null;
  /** SandboxImage. NULL = the deployment default image. */
  sandbox_image: string | null;
  /** Repo-scoped `mcp-github` child whose token still clones this repo. */
  legacy_connection_id: string | null;
  monitor_deploys: ColumnType<boolean, boolean | undefined, boolean>;
  /** The one host a card's recorded preview URL may point at (migration 329). */
  preview_host: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** A/B experiments — per-site metadata (the traffic-split block lives in the
 *  site's decofile, not here). */
export interface ExperimentVariant {
  id: string;
  weight: number;
  role?: "control" | "treatment" | null;
  /** One sentence, from EXPERIMENT_SUGGEST or typed by the operator: what
   *  this arm specifically shows/does. Optional — manually-created rows
   *  before this field existed have none. */
  description?: string | null;
}

export interface ExperimentTable {
  id: string;
  organization_id: string;
  /** Admin site slug the experiment belongs to. */
  site: string;
  /** Stable per-site key (also the decofile block key). */
  key: string;
  name: string;
  /** draft | running | paused | ended. */
  status: string;
  goals: JsonObject<string[]>;
  variants: JsonObject<ExperimentVariant[]>;
  started_at: ColumnType<
    Date | null,
    Date | string | null,
    Date | string | null
  >;
  ended_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  /** The task board card the frontend implementation was delegated to, so the
   *  tab can follow its pull request and deploy preview. NULL until delegated. */
  task_board_item_id: string | null;
  created_by: string;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
}

export interface Experiment {
  id: string;
  organizationId: string;
  site: string;
  key: string;
  name: string;
  status: "draft" | "running" | "paused" | "ended";
  goals: string[];
  variants: ExperimentVariant[];
  startedAt: string | null;
  endedAt: string | null;
  /** @see ExperimentTable.task_board_item_id */
  taskBoardItemId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Database {
  // Core tables (all within organization scope)
  users: UserTable; // System users
  user: BetterAuthUserTable; // Better Auth core table (singular)
  connections: MCPConnectionTable; // MCP connections (organization-scoped)
  thread_repositories: ThreadRepositoryTable;
  organization_settings: OrganizationSettingsTable; // Organization-level configuration
  user_model_preferences: UserModelPreferencesTable; // Per-user chat tier → model overrides
  org_project_folders: OrgProjectFoldersTable; // Org-wide sidebar folders
  user_sidebar_preferences: UserSidebarPreferencesTable; // Per-user pins / hides
  api_keys: ApiKeyTable; // Better Auth API keys

  // OAuth tables (for MCP OAuth server)
  oauth_clients: OAuthClientTable;
  oauth_authorization_codes: OAuthAuthorizationCodeTable;
  oauth_refresh_tokens: OAuthRefreshTokenTable;
  downstream_tokens: DownstreamTokenTable;
  credentials: CredentialTable;
  connection_workload_tokens: ConnectionWorkloadTokenTable;
  connection_credential_grants: ConnectionCredentialGrantTable;

  // Better Auth organization tables (managed by Better Auth plugin)
  organization: BetterAuthOrganizationTable;
  member: BetterAuthMemberTable;
  organizationRole: BetterAuthOrganizationRoleTable;
  permission_requests: PermissionRequestTable;

  // Event bus tables
  events: EventTable;
  event_subscriptions: EventSubscriptionTable;
  event_deliveries: EventDeliveryTable;

  // Connection aggregations (for VIRTUAL connections / agents)
  connection_aggregations: ConnectionAggregationTable;
  connection_slug_aliases: ConnectionSlugAliasTable;

  threads: ThreadTable;
  thread_messages: ThreadMessageTable;
  thread_message_parts: ThreadMessagePartTable;
  thread_run_notify: ThreadRunNotifyTable;
  async_research_jobs: AsyncResearchJobTable;

  // Member tags tables
  organization_tags: OrganizationTagTable;
  member_tags: MemberTagTable;

  // Plan billing
  organization_billing: OrganizationBillingTable;

  // Virtual MCP plugin configs

  // AI Provider keys tables
  ai_provider_keys: AIProviderKeyTable;

  // Generic secrets vault (org and user scoped)
  secrets: SecretTable;

  // Org-scoped S3 bucket configurations
  org_file_configs: OrgFileConfigTable;

  // Org filesystem manifest (indexes the `_fs/{volume}/...` keyspace)
  org_fs_entry: OrgFsEntryTable;

  // Optional per-volume settings for the org filesystem
  org_fs_volume: OrgFsVolumeTable;

  // OAuth PKCE state table (short-lived, server-side verifier storage)
  oauth_pkce_states: OAuthPkceStateTable;
  codex_subscriptions: {
    user_id: string;
    encrypted_auth: string;
    auth_hash: string;
    created_at: Date;
  };
  claude_subscriptions: ClaudeSubscriptionTable;
  github_copilot_subscriptions: ClaudeSubscriptionTable;
  org_shared_plans: OrgSharedPlanTable;
  order_monitor_state: OrderMonitorStateTable;
  order_monitor_forecasts: OrderMonitorForecastTable;
  alerts: AlertTable;
  channel_accounts: ChannelAccountTable;
  channel_account_claims: ChannelAccountClaimTable;
  channel_account_provisional_users: ChannelAccountProvisionalUserTable;
  channel_account_takeover_codes: ChannelAccountTakeoverCodeTable;
  "channels.connections": ChannelsConnectionTable;
  "channels.conversations": ChannelsConversationTable;
  "channels.people": ChannelsPersonTable;
  "channels.messages": ChannelsMessageTable;
  "channels.label_keys": ChannelsLabelKeyTable;
  "channels.label_values": ChannelsLabelValueTable;
  "channels.conversation_labels": ChannelsConversationLabelTable;
  "channels.label_rules": ChannelsLabelRuleTable;
  "channels.label_rule_shares": ChannelsLabelRuleShareTable;
  "channels.conversation_participants": ChannelsConversationParticipantTable;
  "channels.connection_credentials": ChannelsConnectionCredentialTable;
  "channels.credential_links": ChannelsCredentialLinkTable;
  "channels.connection_policies": ChannelsConnectionPolicyTable;
  "channels.connection_policy_entries": ChannelsConnectionPolicyEntryTable;
  "channels.webhook_deliveries": ChannelsWebhookDeliveryTable;
  alert_rule_settings: AlertRuleSettingsTable;
  alert_email_subscriptions: AlertEmailSubscriptionsTable;
  plan_goals: PlanGoalTable;
  member_plan_state: MemberPlanStateTable;
  plan_goal_cases: PlanGoalCaseTable;
  plan_ux_site_profiles: PlanUxSiteProfileTable;
  plan_ux_bigquery_bindings: PlanUxBigQueryBindingTable;
  plan_ux_diagnoses: PlanUxDiagnosisTable;
  plan_ux_opportunities: PlanUxOpportunityTable;
  plan_ux_hypotheses: PlanUxHypothesisTable;
  plan_ux_benchmark_pdps: PlanUxBenchmarkPdpTable;
  plan_ux_knowledge: PlanUxKnowledgeTable;
  plan_cost_events: PlanCostEventTable;

  // Automations tables
  automations: AutomationTable;
  automation_triggers: AutomationTriggerTable;
  automation_trigger_fires: AutomationTriggerFireTable;
  channel_segments: ChannelSegmentTable;
  channel_segment_messages: ChannelSegmentMessageTable;
  channel_handovers: ChannelHandoverTable;
  channel_segment_turns: ChannelSegmentTurnTable;
  channel_follow_ups: ChannelFollowUpTable;
  channel_connect_waits: ChannelConnectWaitTable;

  // Trigger callback tokens (for external MCP → Studio callbacks)
  trigger_callback_tokens: TriggerCallbackTokenTable;

  // Organization SSO tables
  org_sso_config: OrgSsoConfigTable;
  org_sso_sessions: OrgSsoSessionTable;

  // Generic org-scoped KV store
  kv: KVTable;

  // Organization domain claims (for request-to-join)
  organization_domains: OrganizationDomainTable;

  // Pending/decided requests to join an org
  organization_join_requests: OrganizationJoinRequestTable;
  organization_invite_links: OrganizationInviteLinkTable;
  short_links: ShortLinkTable;

  // Asset tenancy: org ownership of globally-unique site slugs
  org_sites: OrgSiteTable;
  drafts: CmsDraftTable;
  project_drafts: ProjectDraftTable;
  decofile_pending_blocks: DecofilePendingBlockTable;
  experiments: ExperimentTable;

  // Deployment-admin billing warning / block pinned on an org
  organization_notices: OrganizationNoticeTable;
  org_repo_sync: OrgRepoSyncTable;
  git_provider_accounts: GitProviderAccountTable;
  git_provider_account_credentials: GitProviderAccountCredentialTable;
  git_provider_oauth_states: GitProviderOAuthStateTable;
  wordpress_connect_states: {
    id: string;
    organization_id: string;
    user_id: string;
    site_url: string;
    home_url: string;
    expires_at: ColumnType<Date, Date, never>;
    created_at: ColumnType<Date, Date | string | undefined, never>;
  };
  github_connect_flows: {
    id: string;
    organization_id: string;
    user_id: string;
    encrypted_access_token: string;
    expires_at: ColumnType<Date, Date, never>;
  };
  repositories: RepositoryTable;
  task_board_items: TaskBoardItemTable;
  task_board_sprints: TaskBoardSprintTable;
  task_board_prompts: TaskBoardPromptTable;
  task_board_item_threads: TaskBoardItemThreadTable;
  task_board_activity: TaskBoardActivityTable;
  task_board_item_prs: TaskBoardItemPrTable;
  task_board_review_claims: TaskBoardReviewClaimTable;
  task_board_comments: TaskBoardCommentTable;
  task_board_item_tags: TaskBoardItemTagTable;
  task_board_import_runs: TaskBoardImportRunTable;
  demo_board_snapshots: DemoBoardSnapshotTable;

  // Jira integration
  org_jira_integrations: OrgJiraIntegrationTable;
  task_board_item_jira_links: TaskBoardItemJiraLinkTable;
  jira_trigger_claims: JiraTriggerClaimTable;

  // Follow/inbox for the task board
  notification_subscriptions: NotificationSubscriptionTable;
  notifications: NotificationTable;

  sandbox_runner_state: SandboxProviderStateTable;
  sandbox_repo_snapshots: SandboxRepoSnapshotTable;
}
