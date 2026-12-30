import { CodexSubscriptionStorage } from "../storage/codex-subscriptions";
/**
 * Context Factory
 *
 * Creates StudioContext instances from HTTP requests (via Hono Context).
 * Handles:
 * - API key verification
 * - Organization scope extraction (from Better Auth)
 * - Storage adapter initialization
 * - Base URL derivation
 */

import {
  SpanStatusCode,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { Kysely } from "kysely";
import { getToolsByCategory } from "@decocms/shared/tools/registry-metadata";
import { grantedScopes, isTokenUsable } from "../auth/mcp-userinfo";
import { CHANNELS_TOKEN_AUDIENCE, verifyStudioToken } from "../auth/jwt";
import { isOrgHeldKey } from "../auth/org-held-keys";
import { CredentialVault } from "../encryption/credential-vault";
import { getSettings } from "../settings";
import { getBaseUrl } from "./server-constants";
import { z } from "zod";
import { readSignedGrant } from "./signed-grant";
import { ConnectionStorage } from "../storage/connection";
import { ConnectionCredentialVaultStorage } from "../storage/connection-credential-vault";
import {
  createRequestCachedVirtualMcps,
  VirtualMCPStorage,
} from "../storage/virtual";
import {
  SqlMonitoringStorage,
  type SqlDialect,
} from "../storage/monitoring-sql";
import {
  createMonitoringEngine,
  ClickHouseClientEngine,
  DuckDBEngine,
  buildOtlpFlatSource,
} from "../monitoring/query-engine";
import type {
  QueryEngine,
  DuckDBGcsConfig,
  MonitoringDateRange,
} from "../monitoring/query-engine";
import { getLogsDir, getMetricsDir } from "../monitoring/schema";
import { OrganizationSettingsStorage } from "../storage/organization-settings";
import { UserModelPreferencesStorage } from "../storage/user-model-preferences";
import { createAutomationsStorage } from "../storage/automations";
import { KyselyTriggerCallbackTokenStorage } from "../storage/trigger-callback-tokens";
import { OrganizationDomainStorage } from "../storage/organization-domains";
import { OrganizationJoinRequestStorage } from "../storage/organization-join-requests";
import { OrganizationInviteLinkStorage } from "../storage/organization-invite-links";
import { KyselyKVStorage } from "../storage/kv";
import { KyselyInterestsStorage } from "../storage/interests";
import { OrgSsoConfigStorage } from "../storage/org-sso-config";
import { OrgSsoSessionStorage } from "../storage/org-sso-sessions";
import { TagStorage } from "../storage/tags";
import { SprintStorage } from "../storage/sprints";
import { PlanEngineStorage } from "../storage/plan-engine";
import { PlanEngineCostStorage } from "../storage/plan-engine-costs";
import { PlanEngineKnowledgeStorage } from "../storage/plan-engine-knowledge";
import { PlanGoalStorage } from "../storage/plan-goals";
import { ProjectSidebarStorage } from "../storage/project-sidebar";
import { ExperimentStorage } from "../storage/experiments";
import { OrganizationBillingStorage } from "../storage/organization-billing";
import type { Database, Permission } from "../storage/types";
import { UserStorage } from "../storage/user";
import { isProvisionalUserId } from "../storage/channel-account-takeover";
import { AccessControl, ForbiddenError } from "./access-control";
import {
  getFullOrganizationForUser,
  listOrganizationsForUser,
} from "./sessionless-organization";
import {
  deleteApiKeyForUser,
  getApiKeyForUser,
  listApiKeysForUser,
  pageApiKeys,
} from "./sessionless-api-keys";
import { APIError } from "better-auth/api";
import { buildWildcardPermission } from "./permission-wildcard";
import {
  activeOrganizations,
  isOrgArchived,
  ORG_ARCHIVED_ERROR,
} from "@decocms/shared/organization/org-archived";
import type {
  BetterAuthInstance,
  BoundAuthClient,
  ListApiKeysResult,
  StudioContext,
  Timings,
} from "./studio-context";

// ============================================================================
// Configuration
// ============================================================================

import type { MemberRoleCache } from "../auth/member-role-cache";
import { readStudioHeader } from "./studio-headers";
import { isTaskBoardAdminUser } from "./task-board-admin";
import {
  evictExpiredTtlCacheEntries,
  refreshTtlCacheEntry,
} from "./ttl-lru-cache";

// ============================================================================
// Helper Functions
// ============================================================================

export const MAX_PROPERTIES_COUNT = 50;
export const MAX_PROPERTY_STRING_LENGTH = 500;

/**
 * Parse the Studio properties header into a Record<string, string>.
 * The header value should be a JSON object with string values.
 * Returns undefined if the header is missing, empty, or invalid.
 *
 * Capped at MAX_PROPERTIES_COUNT entries / MAX_PROPERTY_STRING_LENGTH chars
 * each — this unsigned, caller-set header lands verbatim in the monitoring
 * log's `properties` column on every request (see mergeProperties).
 */
export function parsePropertiesHeader(
  headerValue: string | null | undefined,
): Record<string, string> | undefined {
  if (!headerValue) return undefined;

  try {
    const parsed = JSON.parse(headerValue);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }

    // Validate all values are strings
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Object.keys(result).length >= MAX_PROPERTIES_COUNT) break;
      if (
        typeof value === "string" &&
        key.length <= MAX_PROPERTY_STRING_LENGTH &&
        value.length <= MAX_PROPERTY_STRING_LENGTH
      ) {
        result[key] = value;
      }
    }

    return Object.keys(result).length > 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

const RunMetadataSchema = z.record(z.string(), z.string());

/**
 * The run metadata a sandbox run's key carries (see `mintMcpEndpoint`), so
 * its tool calls forward the same run context a hosted run's do. Only Studio
 * writes key metadata; anything that is not a flat string map is dropped.
 */
export function runMetadataFromApiKey(
  metadata: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  const parsed = RunMetadataSchema.safeParse(metadata?.runMetadata);
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    return undefined;
  }
  return parsed.data;
}

const ThreadGrantSchema = z.object({
  threadId: z.string().min(1),
  organizationId: z.string(),
  expiresAt: z.number(),
});

/**
 * The thread a sandbox run's key is bound to (see `mcpKeyMetadata`). Read from
 * the key's stored metadata only: the run holds the bearer, so a thread named
 * by a header, query or body would let it act on another run's thread. Signed,
 * because a caller can write any metadata on a key it creates (`API_KEY_CREATE`).
 */
export function threadIdFromApiKey(
  metadata: Record<string, unknown> | undefined,
  organizationId: string | undefined,
  now: number = Date.now(),
): string | undefined {
  const token = metadata?.threadGrant;
  if (typeof token !== "string") return undefined;
  const grant = ThreadGrantSchema.safeParse(readSignedGrant(token));
  return grant.success &&
    grant.data.organizationId === organizationId &&
    grant.data.expiresAt > now
    ? grant.data.threadId
    : undefined;
}

export interface StudioContextConfig {
  db: Kysely<Database>;
  auth: BetterAuthInstance;
  encryption: {
    key: string;
  };
  observability: {
    tracer: Tracer;
    meter: Meter;
  };
  modelListCache?: ModelListCache;
  providerKeyCache?: ProviderKeyCache;
  memberRoleCache?: MemberRoleCache;
  /**
   * Test-only escape hatch: pre-built monitoring + metric engines. When
   * provided, skips the `@duckdb/node-api` import path that otherwise
   * runs in dev/test (when no `clickhouseUrl` is set). DuckDB's native
   * binding triggers a Bun teardown crash (SIGSEGV/SIGILL/SIGABRT) on
   * process exit, even on 1.3.14 / 1.4-canary. Production never sets
   * this — it either has a real `clickhouseUrl` or wants the real
   * DuckDB engine.
   */
  monitoringEngines?: {
    monitoringEngine: QueryEngine;
    metricEngine: QueryEngine;
  };
}

// ============================================================================
// Errors
// ============================================================================

// ============================================================================
// Types
// ============================================================================

// ============================================================================
// Authentication Helpers
// ============================================================================

interface OrganizationContext {
  id: string;
  slug?: string;
  name?: string;
}

interface AuthenticatedUser {
  id: string;
  connectionId?: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  image?: string;
  role?: string;
}

/** Prefers the JWT-verified connectionId over the client-set x-caller-id header. */
export function resolveCallerConnectionId(
  req: Request | undefined,
  user: Pick<AuthenticatedUser, "connectionId"> | undefined,
): string | undefined {
  return user?.connectionId ?? req?.headers.get("x-caller-id") ?? undefined;
}

// The `self:<TOOL>` scopes auth/index.ts accepts.
// ponytail: an OAuth token counts as narrowed only below half of these (heuristic ceiling); upgrade path = store an explicit "all tools" marker scope at consent.
const ADVERTISED_TOOL_SCOPE_COUNT = Object.values(getToolsByCategory()).flat()
  .length;

/**
 * Extract the canonical organization slug from an org-scoped API path.
 * Header hints are still supported for legacy, unscoped routes, but the URL
 * path is authoritative whenever it is present.
 */
function getOrgSlugFromRequestPath(req: Request): string | undefined {
  try {
    const segments = new URL(req.url).pathname.split("/").filter(Boolean);
    if (segments[0] === "api" && segments[1]) {
      return decodeURIComponent(segments[1]);
    }
  } catch {
    // Fall through to legacy header/single-membership resolution.
  }
  return undefined;
}

// Type for the hasPermission API (from the Better Auth organization plugin)
type HasPermissionAPI = (params: {
  headers: Headers;
  body: { permission: Permission; organizationId?: string };
}) => Promise<{ success?: boolean; error?: unknown } | null>;

/** Which credential authenticated the request, set by `authenticateRequest`. */
type AuthMethod = "session" | "apiKey" | "mcpOAuth" | "studioJwt";

/**
 * Auth context needed to create a bound auth client
 *
 * Two permission flows:
 * 1. API Key / MCP OAuth → permissions are queried and stored here
 * 2. Browser sessions → use Better Auth's hasPermission API (no stored permissions)
 */
export interface AuthContext {
  headers: Headers;
  auth: BetterAuthInstance;
  /** Omitted when the caller didn't come through `authenticateRequest`. */
  authMethod?: AuthMethod;
  role?: string; // User's role (for built-in role bypass)
  permissions?: Permission; // Permissions from API key or custom role (MCP OAuth)
  userId?: string; // User ID for server-side API key operations
  apiKeyId?: string; // Set when the principal authenticated with an API key
  /** Tool names from an MCP OAuth token's `self:` scopes; absent when it has none. */
  oauthToolScopes?: ReadonlySet<string>;
  /** Org `role`/`permissions` were resolved for — they must not decide a
   *  check against a different one. */
  organizationId?: string;
  /** Reads custom role statements so browser sessions evaluate them here. */
  db?: Kysely<Database>;
}

/**
 * Create a bound auth client that encapsulates HTTP headers and auth context
 * StudioContext stays HTTP-agnostic while delegating all Better Auth calls
 *
 * Two permission flows:
 * 1. API Key / MCP OAuth → check directly against stored `permissions`
 * 2. Browser sessions → delegate to Better Auth's hasPermission API
 */
export function createBoundAuthClient(ctx: AuthContext): BoundAuthClient {
  const {
    auth,
    headers,
    role,
    permissions,
    userId,
    apiKeyId,
    oauthToolScopes,
    organizationId: authOrganizationId,
    authMethod,
    db,
  } = ctx;

  // An API key is authorized SOLELY by its own stored allowlist — the owner's
  // admin/owner role never widens it, or a "read-only" key minted by an admin
  // would silently act with full org power. A full-access key carries an
  // explicit wildcard. Only genuine API keys (apiKeyId present) are gated this
  // way; browser sessions, MCP OAuth, and studio JWTs keep the role-based path.
  const isApiKeyPrincipal = !!apiKeyId;
  // Better Auth acts as the key's owner only on these calls (see API_KEY_SESSION_CALL).
  const sessionArgs = isApiKeyPrincipal
    ? { headers, [API_KEY_SESSION_CALL]: true }
    : { headers };

  // Better Auth holds no session for these credentials, so its session-gated
  // organization and API key endpoints reject them; use its adapter instead.
  const sessionless = authMethod === "mcpOAuth" || authMethod === "studioJwt";
  // Key listing and deletion stay off for Studio JWTs: those are minted for
  // downstream MCP servers, which must not read or revoke the user's keys.
  const sessionlessApiKeys = authMethod === "mcpOAuth";
  // Callers whose own keys are read straight from Better Auth's table. Its
  // `/api-key/list` stops at `defaultFindManyLimit` rows, so listing it would
  // hide keys from a user with more than that. Studio JWTs and callers with no
  // auth method keep Better Auth's session-gated endpoints, which refuse them.
  const ownApiKeysFromTable =
    sessionlessApiKeys || authMethod === "session" || authMethod === "apiKey";

  // Get hasPermission from Better Auth's organization plugin (for browser sessions)
  // Narrowed to the call shape used here; Better Auth's own type carries the
  // organization's role generics.
  const hasPermissionApi = (
    auth.api as unknown as { hasPermission?: HasPermissionAPI }
  ).hasPermission;

  return {
    isApiKeyPrincipal,
    oauthToolScopes,
    hasPermission: async (
      requestedPermission: Permission,
      options?: { organizationId?: string; role?: string },
    ): Promise<boolean> => {
      // API key → its allowlist IS the authorization. Checked before the role
      // bypass so the owner's role can never widen it. No allowlist → grants
      // nothing (fail-closed).
      if (isApiKeyPrincipal) {
        return checkApiKeyPermission(permissions ?? {}, requestedPermission);
      }

      // Checking a tenant other than the one `role`/`permissions` came from.
      const isCrossOrg =
        !!options?.organizationId &&
        !!authOrganizationId &&
        options.organizationId !== authOrganizationId;

      // Only owner/admin bypass all permission checks (full org access). The
      // built-in `user` role is enforced like any member: it gets basic-usage
      // (granted out-of-band in AccessControl) plus its explicit Better Auth /
      // connection grants, and nothing else. See ADMIN_ROLES in
      // @decocms/shared/auth/roles.
      // `role` may be Better Auth's comma-joined multi-role string, so a
      // plain exact-match here would deny a legitimate multi-role
      // owner/admin the bypass — see `hasAdminRole`.
      // Bypass on the role for the org being CHECKED: the captured `role` is
      // the session-active org's, which on a cross-org check is another tenant.
      const effectiveRole = options ? options.role : role;
      if (hasAdminRole(effectiveRole)) {
        return true;
      }

      // Flow 1: MCP OAuth — the principal's own-org permissions. Cross-org
      // falls through to Better Auth, which verifies membership.
      if (permissions && !isCrossOrg) {
        return checkApiKeyPermission(permissions, requestedPermission);
      }

      // Flow 2: Browser sessions.
      //
      // Fast path: resolve static roles (built-in and `bot`) in-memory. The caller
      // (AccessControl.checkResource) passes the member's role for the SAME
      // effective org as `organizationId`, so this matches what Better Auth
      // would resolve server-side — without two DB-backed calls. For custom /
      // multi-role / unknown roles this returns "fallback" and we drop to the
      // unchanged Better Auth path below. Admin/owner already bypassed above and
      // in AccessControl, so in practice only `user` and `bot` resolve here.
      // See auth/builtin-role-permission.ts for the full parity argument.
      const builtinDecision = resolveBuiltinRolePermission(
        options?.role,
        requestedPermission,
        getCachedBuiltinRoleStatements(),
      );
      if (builtinDecision !== "fallback") {
        return builtinDecision === "grant";
      }

      // Custom roles: Better Auth matches actions literally, so it would read
      // `["*", "!TOOL"]` as a grant of TOOL. Evaluate the stored statements
      // with our own rules instead (see checkRolePermission).
      if (db && options?.role && options.organizationId) {
        try {
          const statements = await fetchRoleStatements(
            db,
            options.organizationId,
            options.role,
          );
          return statements.some((statement) =>
            checkRolePermission(statement, requestedPermission),
          );
        } catch (err) {
          console.error(
            "[Auth] Role permission lookup failed:",
            err instanceof Error ? err.message : String(err),
          );
          return false;
        }
      }

      // Slow path: delegate to Better Auth's hasPermission API.
      if (!hasPermissionApi) {
        console.error("[Auth] hasPermission API not available");
        return false;
      }

      // When organizationId is provided (e.g. via path-resolved org middleware),
      // pass it to Better Auth so it overrides the session-based active org.
      // Without this, signup races in CI cause "No active organization" 403s
      // even when the path slug points at a valid org the user belongs to.
      const orgIdOverride = options?.organizationId
        ? { organizationId: options.organizationId }
        : {};

      try {
        // Check exact permission first: { resource: [tool] }
        const exactResult = await hasPermissionApi({
          headers,
          body: { permission: requestedPermission, ...orgIdOverride },
        });

        if (exactResult?.success === true) {
          return true;
        }

        // Check wildcard permission: { resource: ["*"] }
        // Better Auth's authorize() matches actions literally with no wildcard
        // expansion, so the `*` grant on a (custom) role is only reachable by
        // probing for the literal `"*"` action — a SEPARATE call from the exact
        // probe above (a merged array would be AND-matched and fail both). See
        // permission-wildcard.ts.
        const wildcardPermission = buildWildcardPermission(requestedPermission);

        const wildcardResult = await hasPermissionApi({
          headers,
          body: { permission: wildcardPermission, ...orgIdOverride },
        });

        return wildcardResult?.success === true;
      } catch (err) {
        // A 401/403 from the permission API is an expected denial (no session
        // or insufficient scope) — we already deny by returning `false`, so
        // don't log it as an error. Only surface genuinely unexpected failures
        // (5xx, network), and log the message rather than dumping the whole
        // APIError object.
        const statusCode = (err as { statusCode?: number } | null)?.statusCode;
        if (statusCode !== 401 && statusCode !== 403) {
          console.error(
            "[Auth] Permission check failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
        return false;
      }
    },

    organization: {
      create: async (data) => {
        // Don't pass headers — same reason as apiKey.create below. A Bearer-JWT
        // caller's Authorization header trips the apiKey plugin's global
        // before-hook ("Invalid API key") before this handler runs. `data`
        // already carries `userId` for server-side creation (see
        // tools/organization/create.ts), and boundAuth resolves the actor once
        // from the session, so identity is preserved for cookie and JWT callers
        // alike. Authorization is enforced by ctx.access.check() before the call.
        return auth.api.createOrganization({
          body: data,
        } as unknown as Parameters<typeof auth.api.createOrganization>[0]);
      },

      update: async (data) => {
        return auth.api.updateOrganization({
          ...sessionArgs,
          body: data,
        });
      },

      delete: async (organizationId) => {
        await auth.api.deleteOrganization({
          ...sessionArgs,
          body: { organizationId },
        });
      },

      get: async (organizationId) => {
        if (sessionless) {
          const id = organizationId ?? authOrganizationId;
          return id && userId
            ? getFullOrganizationForUser(auth, userId, id)
            : null;
        }
        return auth.api.getFullOrganization({
          ...sessionArgs,
          query: organizationId ? { organizationId } : undefined,
        });
      },

      list: async () => {
        // Choke point: archived (soft-deleted) orgs are invisible to every
        // API/UI surface, so filter them here — no caller of this method ever
        // sees them. A future restore flow would read archived orgs from
        // storage directly, not via this method.
        const orgs = sessionless
          ? userId
            ? await listOrganizationsForUser(auth, userId)
            : []
          : await auth.api.listOrganizations(sessionArgs);
        return activeOrganizations(orgs);
      },

      addMember: async (data) => {
        // Don't pass headers — see organization.create above. `data` carries
        // userId/organizationId/role; the member-add tool already checks the
        // caller's real membership + canAssignRole before calling. Matches the
        // headerless pattern in auth/ensure-user-organization.ts.
        return auth.api.addMember({
          body: data,
        } as unknown as Parameters<typeof auth.api.addMember>[0]);
      },

      removeMember: async (data) => {
        return auth.api.removeMember({
          ...sessionArgs,
          body: data,
        });
      },

      updateMemberRole: async (data) => {
        return auth.api.updateMemberRole({
          ...sessionArgs,
          body: data,
        } as unknown as Parameters<typeof auth.api.updateMemberRole>[0]);
      },
    },

    apiKey: {
      create: async (data) => {
        // Every key minted for the caller comes through here. A channel
        // account's provisional user (signed in from a connect link, or its
        // MCP OAuth token) gets none: a key would outlive the org's takeover.
        if (db && userId && (await isProvisionalUserId(db, userId))) {
          throw new ForbiddenError("This account can't create API keys.");
        }
        // Don't pass headers - Better Auth treats requests with headers as "client" requests
        // and blocks server-only properties like `permissions`. By not passing headers and
        // providing userId in the body, Better Auth treats this as a server-side call.
        // Note: Authorization to create API keys is already checked by ctx.access.check()
        return auth.api.createApiKey({
          body: {
            ...data,
            userId, // Required for server-side calls (no headers = no session lookup)
          },
        });
      },

      list: async (options) => {
        if (ownApiKeysFromTable) {
          return userId
            ? listApiKeysForUser(auth, userId, options)
            : { keys: [], nextCursor: null };
        }
        return pageApiKeys(
          (await auth.api.listApiKeys(sessionArgs)).apiKeys,
          options,
        );
      },

      get: async (keyId) => {
        if (ownApiKeysFromTable) {
          return userId ? getApiKeyForUser(auth, userId, keyId) : null;
        }
        try {
          return (await auth.api.getApiKey({
            ...sessionArgs,
            query: { id: keyId },
          })) as ListApiKeysResult[number];
        } catch (error) {
          if (error instanceof APIError && error.status === "NOT_FOUND") {
            return null;
          }
          throw error;
        }
      },

      update: async (data) => {
        // Don't pass headers - same reason as create: enables server-only properties
        // Note: Authorization is already checked by ctx.access.check()
        return auth.api.updateApiKey({
          body: {
            ...data,
            userId, // Required for server-side calls
          },
        });
      },

      delete: async (keyId) => {
        if (sessionlessApiKeys) {
          if (!userId) throw new Error("User ID required to delete API key");
          await deleteApiKeyForUser(auth, userId, keyId);
          return;
        }
        await auth.api.deleteApiKey({
          ...sessionArgs,
          body: { keyId },
        });
      },

      verify: async (key) => {
        try {
          const result = (await auth.api.verifyApiKey({ body: { key } })) as {
            valid?: boolean;
            key?: {
              id: string;
              // The owning user (the column is still `userId`, see auth/schema-options.ts).
              referenceId: string;
              metadata?: Record<string, unknown> | null;
              permissions?: Permission | null;
            } | null;
          } | null;
          if (!result?.valid || !result.key) return null;
          const metadata = result.key.metadata ?? {};
          const organization = metadata.organization;
          const organizationId =
            typeof organization === "object" &&
            organization !== null &&
            "id" in organization &&
            typeof organization.id === "string"
              ? organization.id
              : null;
          // Same refusal as a request made with the key: an archived
          // organization's keys open nothing. Without a database to ask,
          // nothing is known, so nothing opens.
          if (
            organizationId &&
            (!db ||
              (await isOrgArchivedCached(
                db,
                DEFAULT_TIMINGS,
                organizationId,
                "auth_query_org_for_api_key",
              )))
          ) {
            return null;
          }
          return {
            id: result.key.id,
            userId: result.key.referenceId,
            permissions: result.key.permissions ?? {},
            metadata,
          };
        } catch {
          // An unknown key throws; the reason carries nothing worth keeping.
          return null;
        }
      },
    },
  };
}

import { createMCPProxy } from "@/api/routes/mcp-proxy-factory";
import { ConnectionEntity } from "@/tools/connection/schema";
import {
  BOT_ROLE,
  BUILTIN_ROLES,
  type BuiltinRole,
  hasAdminRole,
  isStaticRole,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { botRolePermission } from "../auth/bot-role";
import {
  API_KEY_SESSION_CALL,
  checkApiKeyPermission,
  checkRolePermission,
} from "../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../auth/builtin-role-permission";
import { OrgScopedThreadStorage, SqlThreadStorage } from "@/storage/threads";
import {
  OrgScopedAsyncResearchJobStorage,
  SqlAsyncResearchJobStorage,
} from "@/storage/async-research-jobs";
import {
  createClientPool,
  OUTBOUND_CLIENT_IDLE_TIMEOUT_MS,
} from "@/mcp-clients/outbound/client-pool";
import { AIProviderKeyStorage } from "@/storage/ai-provider-keys";
import { SecretStorage } from "@/storage/secrets";
import { OrgFileConfigStorage } from "@/storage/org-file-configs";
import { OrgSiteStorage } from "@/storage/org-sites";
import { DraftStorage } from "@/storage/cms-drafts";
import { ProjectDraftStorage } from "@/storage/project-drafts";
import { DecofilePendingBlockStorage } from "@/storage/decofile-pending-blocks";
import { OrgRepoSyncStorage } from "@/storage/org-repo-syncs";
import { GitProviderAccountStorage } from "@/storage/git-provider-accounts";
import { GitProviderAccountCredentialStorage } from "@/storage/git-provider-account-credentials";
import { RepositoryStorage } from "@/storage/repositories";
import { GithubConnectFlowStorage } from "@/storage/github-connect-flows";
import { GitProviderOAuthStateStorage } from "@/storage/git-provider-oauth-states";
import { JiraConnectionStorage } from "@/storage/jira-connections";
import { TaskBoardPromptStorage } from "@/storage/task-board-prompts";
import { TaskBoardAnalyticsStorage } from "@/storage/task-board-analytics";
import { ThreadAnalyticsStorage } from "@/storage/thread-analytics";
import { TaskBoardStorage } from "@/storage/task-board";
import { DemoBoardStorage } from "@/storage/demo-board";
import { NotificationStorage } from "@/storage/notifications";
import { AlertStorage } from "@/storage/alerts";
import { ChannelAccountStorage } from "@/storage/channel-accounts";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { CredentialStorage } from "@/storage/credentials";
import { PermissionRequestStorage } from "@/storage/permission-requests";
import { OrganizationRoleStorage } from "@/storage/organization-roles";
import { OrgFsEntryStorage } from "@/storage/org-fs";
import { OrgFs } from "@/file-storage/org-fs";
import { OAuthPkceStateStorage } from "@/storage/oauth-pkce-states";
import { ClaudeSubscriptionStorage } from "@/storage/claude-subscriptions";
import { OrgSharedPlanStorage } from "@/storage/org-shared-plans";
import { AIProviderFactory } from "@/ai-providers/factory";
import type { ModelListCache } from "@/ai-providers/model-list-cache";
import type { ProviderKeyCache } from "@/storage/provider-key-cache";
import { getObjectStorageS3Service } from "../object-storage/factory";
import { createBoundObjectStorage } from "../object-storage/bound-object-storage";
import { DevObjectStorage } from "../object-storage/dev-object-storage";
import { decorateStorageWithAssetHoisting } from "../object-storage/asset-hoister";

/**
 * Fetch role permissions from the database.
 * Built-in roles have no row in the organizationRole table, so this returns
 * undefined for them. owner/admin additionally bypass all checks at runtime;
 * `user` falls through to its (intentionally empty) Better Auth role grant.
 * `bot` has no row either; its statement comes from code.
 */
export async function fetchRolePermissions(
  db: Kysely<Database>,
  organizationId: string,
  role: string,
): Promise<Permission | undefined> {
  // Built-in roles have no custom-role permission row to fetch.
  if (BUILTIN_ROLES.includes(role as BuiltinRole)) {
    return undefined;
  }
  if (role === BOT_ROLE) return botRolePermission();

  // Query custom role permissions from the organizationRole table
  const roleRecord = await db
    .selectFrom("organizationRole")
    .select(["permission"])
    .where("organizationId", "=", organizationId)
    .where("role", "=", role)
    .executeTakeFirst();

  if (!roleRecord?.permission) {
    return undefined;
  }

  // Parse JSON permission string
  try {
    return JSON.parse(roleRecord.permission) as Permission;
  } catch {
    console.error(`[Auth] Failed to parse permissions for role: ${role}`);
    return undefined;
  }
}

/**
 * `fetchRolePermissions` for many (organization, role) pairs in one query,
 * keyed by `rolePermissionKey`. Built-in roles and unparseable rows are absent;
 * `bot` maps to its static statement.
 */
export async function fetchRolePermissionsForOrgs(
  db: Kysely<Database>,
  pairs: readonly { organizationId: string; role: string }[],
): Promise<Map<string, Permission>> {
  const out = new Map<string, Permission>();
  for (const { organizationId, role } of pairs) {
    if (role === BOT_ROLE) {
      out.set(rolePermissionKey(organizationId, role), botRolePermission());
    }
  }
  const custom = pairs.filter(({ role }) => !isStaticRole(role));
  if (custom.length === 0) return out;
  const rows = await db
    .selectFrom("organizationRole")
    .select(["organizationId", "role", "permission"])
    .where("organizationId", "in", [
      ...new Set(custom.map((p) => p.organizationId)),
    ])
    .where("role", "in", [...new Set(custom.map((p) => p.role))])
    .execute();
  for (const row of rows) {
    if (!row.permission) continue;
    try {
      out.set(
        rolePermissionKey(row.organizationId, row.role),
        JSON.parse(row.permission) as Permission,
      );
    } catch {
      console.error(`[Auth] Failed to parse permissions for role: ${row.role}`);
    }
  }
  return out;
}

export const rolePermissionKey = (organizationId: string, role: string) =>
  `${organizationId}\u0000${role}`;

/**
 * The statements behind a member's role — each entry of Better Auth's
 * comma-joined multi-role string, OR-ed by the caller. Static roles come
 * from code; a custom role with no stored row contributes an empty statement,
 * which grants nothing.
 */
async function fetchRoleStatements(
  db: Kysely<Database>,
  organizationId: string,
  role: string,
): Promise<Permission[]> {
  const builtin = getCachedBuiltinRoleStatements();
  return Promise.all(
    rolesOf(role).map(async (one) => {
      if (isStaticRole(one)) return builtin[one] ?? {};
      return (await fetchRolePermissions(db, organizationId, one)) ?? {};
    }),
  );
}

/**
 * Authenticate request using either OAuth session or API key
 * Returns unified authentication data with organization context
 *
 * Two permission flows:
 * 1. API Key / MCP OAuth → permissions are queried and returned
 * 2. Browser sessions → no permissions stored (use Better Auth's hasPermission API)
 */
// Tiny TTL cache for org archived-status, keyed by org id. The Studio JWT
// (embedded name/slug) and API-key auth paths check this on every proxied
// request, so caching keeps the lookup off the hot path. Archiving is a
// one-way soft-delete, so a short TTL is plenty.
const ARCHIVED_CACHE_TTL_MS = 60_000;
// Cap: entries are only ever overwritten on their own next lookup, never dropped otherwise.
const ARCHIVED_CACHE_MAX_SIZE = 10_000;
type OrgArchivedCacheEntry = { value: boolean; at: number };
const orgArchivedCache = new Map<string, OrgArchivedCacheEntry>();

/** Write (or refresh) a cache entry, moving it to the most-recently-set
 *  position — see ttl-lru-cache.ts. Exported for unit testing. */
export function refreshOrgArchivedCacheEntry(
  cache: Map<string, OrgArchivedCacheEntry>,
  organizationId: string,
  archived: boolean,
): void {
  refreshTtlCacheEntry(cache, organizationId, archived);
}

/** Exported for unit testing. */
export function evictExpiredOrgArchivedEntries(
  cache: Map<string, OrgArchivedCacheEntry>,
  maxSize: number,
  ttlMs: number,
): void {
  evictExpiredTtlCacheEntries(cache, maxSize, ttlMs);
}

async function isOrgArchivedCached(
  db: Kysely<Database>,
  timings: NonNullable<FactoryOptions["timings"]>,
  organizationId: string,
  spanName: string,
): Promise<boolean> {
  const hit = orgArchivedCache.get(organizationId);
  if (hit && Date.now() - hit.at < ARCHIVED_CACHE_TTL_MS) return hit.value;
  const orgRow = await timings.measure(spanName, () =>
    db
      .selectFrom("organization")
      .select(["metadata"])
      .where("id", "=", organizationId)
      .executeTakeFirst(),
  );
  const archived = isOrgArchived(orgRow);
  refreshOrgArchivedCacheEntry(orgArchivedCache, organizationId, archived);
  evictExpiredOrgArchivedEntries(
    orgArchivedCache,
    ARCHIVED_CACHE_MAX_SIZE,
    ARCHIVED_CACHE_TTL_MS,
  );
  return archived;
}

// Read-through member-role cache; shared by the Studio JWT and API-key auth paths.
async function resolveAndCacheRole(
  db: Kysely<Database>,
  timings: NonNullable<FactoryOptions["timings"]>,
  userId: string,
  organizationId: string,
  memberRoleCache?: MemberRoleCache,
): Promise<string | undefined> {
  const cachedRole = memberRoleCache?.get(userId, organizationId);
  if (cachedRole) return cachedRole;

  const membership = await timings.measure("auth_query_membership", () =>
    db
      .selectFrom("member")
      .select(["member.role"])
      .where("member.userId", "=", userId)
      .where("member.organizationId", "=", organizationId)
      .executeTakeFirst(),
  );
  const role = membership?.role;
  if (role) {
    memberRoleCache?.set(userId, organizationId, role);
  }
  return role;
}

/**
 * Does a forwarded on-behalf-of token's org scope match the API key's org?
 *
 * Exported for unit testing — the intent is "a cross-org token is never
 * honored", so a token minted with no org scope at all must NOT be treated as
 * a match against an org-scoped API key (an absent `tokenOrgId` is not "any
 * org"; it fails closed like a genuine mismatch would).
 */
export function isOnBehalfOfTokenOrgAllowed(
  apiKeyOrgId: string | undefined,
  tokenOrgId: string | undefined,
): boolean {
  if (!apiKeyOrgId) return true;
  return tokenOrgId === apiKeyOrgId;
}

/**
 * Resolve the on-behalf-of user for a self/loopback call.
 *
 * When studio calls its own management server (the `<org>_self` connection — e.g.
 * a Studio Pack agent invoking COLLECTION_VIRTUAL_MCP_CREATE), the outbound
 * request authenticates with that connection's API key (owned by the org
 * creator) but ALSO forwards the REAL acting user in an `x-studio-token` JWT (see
 * `buildRequestHeaders`). Without honoring it, every write routed through a
 * Studio Pack agent is attributed to the org creator instead of the user who
 * actually acted (wrong `created_by`/`updated_by`).
 *
 * `x-studio-token` is only ever set by Studio's outbound header builder, so an
 * inbound API-key request carrying one is always a self/loopback call. We use
 * the forwarded user for IDENTITY/attribution; the API key's permissions remain
 * the authorizing capability (the caller keeps `permissions`/`apiKeyId`).
 */
async function resolveOnBehalfOfUser(
  req: Request,
  db: Kysely<Database>,
  timings: NonNullable<FactoryOptions["timings"]>,
  apiKeyOrgId: string | undefined,
  memberRoleCache?: MemberRoleCache,
): Promise<AuthenticatedUser | undefined> {
  const studioToken = readStudioHeader(req.headers, "token");
  if (!studioToken) return undefined;

  const payload = await timings.measure("auth_verify_onbehalf_studio_jwt", () =>
    verifyStudioToken(studioToken),
  );
  if (!payload?.sub) return undefined;

  // Defensive: only honor a forwarded user scoped to the SAME org the API key
  // authorizes. A cross-org token (never expected for self calls) is ignored —
  // including one minted with no org scope at all, which is just as untrusted
  // as a mismatched one here.
  const tokenOrgId = payload.metadata?.organizationId;
  if (!isOnBehalfOfTokenOrgAllowed(apiKeyOrgId, tokenOrgId)) {
    return undefined;
  }

  // Re-resolve the actor's role for the org (authoritative + cached) rather
  // than trusting the JWT's snapshot. Authorization is unaffected either way —
  // it's decided by the API key's stored permissions, not this role — so an
  // undefined role (e.g. non-member) is harmless.
  const role = apiKeyOrgId
    ? await resolveAndCacheRole(
        db,
        timings,
        payload.sub,
        apiKeyOrgId,
        memberRoleCache,
      )
    : (payload.user?.role ?? undefined);

  return {
    id: payload.sub,
    email: payload.user?.email,
    name: payload.user?.name,
    role,
  };
}

async function authenticateRequest(
  req: Request,
  auth: BetterAuthInstance,
  db: Kysely<Database>,
  timings: FactoryOptions["timings"] = DEFAULT_TIMINGS,
  memberRoleCache?: MemberRoleCache,
): Promise<{
  method?: AuthMethod;
  user?: AuthenticatedUser;
  role?: string;
  permissions?: Permission; // Permissions from API key or custom role (for non-browser sessions)
  oauthToolScopes?: ReadonlySet<string>;
  apiKeyId?: string;
  apiKey?: StudioContext["auth"]["apiKey"];
  tokenOrganizationId?: string;
  organization?: OrganizationContext;
  onBehalfOf?: boolean;
  impersonatedBy?: string;
  credentialExpiresAt?: Date;
  oauthClientId?: string;
  boundThreadId?: string;
}> {
  const authHeader = req.headers.get("Authorization");

  // Try OAuth session first (getMcpSession)
  try {
    const session = await timings.measure(
      "auth_get_mcp_session",
      () =>
        auth.api.getMcpSession({
          headers: req.headers,
        }) as Promise<{
          userId: string;
          clientId?: string | null;
          scopes: string | null;
          accessTokenExpiresAt: Date | string | null;
        } | null>,
    );

    // getMcpSession (auth/mcp-session.ts) leaves the expiry check to the caller.
    if (session && isTokenUsable(session, new Date())) {
      const userId = session.userId;

      // For MCP OAuth sessions we need to query the database directly because
      // getFullOrganization requires a browser session (cookies). The OAuth
      // grant doesn't carry org context. A canonical `/api/:org` path is
      // authoritative; legacy callers may still provide x-org-id / x-org-slug
      // headers, and we fall back to the user's only membership when neither
      // source is present. Without a deterministic hint, multi-org users would
      // get the wrong ctx.organization.
      const orgIdHint = req.headers.get("x-org-id");
      const orgSlugHint = req.headers.get("x-org-slug");
      // External MCP clients (Claude Desktop/Code) authenticate via OAuth and
      // do NOT send x-org-* headers — the org they target is in the request
      // path (`/api/:org/mcp/...`). Without honoring it, a multi-org member
      // falls through to the single-membership guard below, resolves to NO
      // role, and loses the admin/owner bypass (every connection tool call
      // 403s "Access denied"). Derive the authoritative slug from the path.
      const pathOrgSlug = getOrgSlugFromRequestPath(req);

      const membership = await timings.measure("auth_query_membership", () => {
        const base = db
          .selectFrom("member")
          .innerJoin("user", "user.id", "member.userId")
          .innerJoin("organization", "organization.id", "member.organizationId")
          .select([
            "user.email",
            "member.role",
            "member.organizationId",
            "organization.id as orgId",
            "organization.slug as orgSlug",
            "organization.name as orgName",
            "organization.metadata as orgMetadata",
          ])
          .where("member.userId", "=", userId);

        // The canonical org path is authoritative. External MCP clients do not
        // send x-org-* headers, and accepting a stale header ahead of the path
        // can bind permissions to one org while the route serves another.
        if (pathOrgSlug) {
          return base
            .where("organization.slug", "=", pathOrgSlug)
            .executeTakeFirst();
        }
        if (orgIdHint) {
          return base
            .where("organization.id", "=", orgIdHint)
            .executeTakeFirst();
        }
        if (orgSlugHint) {
          return base
            .where("organization.slug", "=", orgSlugHint)
            .executeTakeFirst();
        }
        // No org hint — only resolve when the user has exactly one membership.
        // For multi-org users without a hint, return undefined so callers get
        // no org context instead of a non-deterministic pick (the previous
        // .executeTakeFirst() without ORDER BY could return any membership row
        // depending on PostgreSQL's physical row ordering).
        return base
          .orderBy("member.createdAt", "asc")
          .limit(2)
          .execute()
          .then((rows) => (rows.length === 1 ? rows[0] : undefined));
      });

      if (isOrgArchived({ metadata: membership?.orgMetadata })) {
        throw new Error(ORG_ARCHIVED_ERROR);
      }

      const role = membership?.role;
      const organization = membership
        ? {
            id: membership.orgId,
            slug: membership.orgSlug,
            name: membership.orgName,
          }
        : undefined;

      // Cache the role for future requests
      if (membership && role) {
        memberRoleCache?.set(userId, membership.organizationId, role);
      }

      // Fetch role permissions for MCP OAuth sessions (non-browser)
      let permissions: Permission | undefined;
      if (membership && role) {
        permissions = await timings.measure("auth_fetch_role_permissions", () =>
          fetchRolePermissions(db, membership.organizationId, role),
        );
      }

      const scopes = grantedScopes(session.scopes);
      const toolScopes = [...scopes]
        .filter((scope) => scope.startsWith("self:"))
        .map((scope) => scope.slice("self:".length));

      const credentialExpiresAt = session.accessTokenExpiresAt
        ? new Date(session.accessTokenExpiresAt)
        : undefined;
      return {
        method: "mcpOAuth",
        ...(session.clientId ? { oauthClientId: session.clientId } : {}),
        ...(credentialExpiresAt && !Number.isNaN(credentialExpiresAt.getTime())
          ? { credentialExpiresAt }
          : {}),
        user: {
          id: userId,
          role,
          email: scopes.has("email") ? membership?.email : undefined,
        },
        role,
        permissions,
        oauthToolScopes:
          toolScopes.length > 0 &&
          toolScopes.length < ADVERTISED_TOOL_SCOPE_COUNT / 2
            ? new Set(toolScopes)
            : undefined,
        organization,
      };
    }
  } catch (error) {
    const err = error as Error;
    console.error("[Auth] OAuth session check failed:", err);
  }

  // Try Studio JWT or API Key authentication (Bearer token)
  // These use the same header but different validation
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.replace("Bearer ", "").trim();

    // First, try to verify as Studio JWT token
    // These are issued by studio for downstream services calling back
    try {
      const studioTokenPayload = await timings.measure(
        "auth_verify_studio_token",
        () => verifyStudioToken(token),
      );

      if (studioTokenPayload) {
        // Look up user's organization role for admin/owner bypass
        let role: string | undefined;
        const organizationId = studioTokenPayload.metadata?.organizationId;
        if (studioTokenPayload.sub && organizationId) {
          role = await resolveAndCacheRole(
            db,
            timings,
            studioTokenPayload.sub,
            organizationId,
            memberRoleCache,
          );
        }

        let organization: OrganizationContext | undefined;
        const metaOrgId = studioTokenPayload.metadata?.organizationId;
        if (metaOrgId) {
          const metaName = studioTokenPayload.metadata?.organizationName;
          const metaSlug = studioTokenPayload.metadata?.organizationSlug;
          if (metaName || metaSlug) {
            // Name/slug are embedded in the JWT, but we still need to verify the
            // org isn't archived — the token may have been issued before
            // deletion. Cached to keep this off the hot path.
            if (
              await isOrgArchivedCached(
                db,
                timings,
                metaOrgId,
                "auth_query_org_archived_for_studio_token",
              )
            ) {
              return { user: undefined };
            }
            organization = { id: metaOrgId, name: metaName, slug: metaSlug };
          } else {
            const orgRow = await timings.measure(
              "auth_query_org_for_studio_token",
              () =>
                db
                  .selectFrom("organization")
                  .select(["id", "slug", "name", "metadata"])
                  .where("id", "=", metaOrgId)
                  .executeTakeFirst(),
            );
            if (isOrgArchived(orgRow)) {
              return { user: undefined };
            }
            organization = orgRow
              ? { id: orgRow.id, slug: orgRow.slug, name: orgRow.name }
              : { id: metaOrgId };
          }
        }

        return {
          method: "studioJwt",
          user: {
            id: studioTokenPayload.sub,
            connectionId: studioTokenPayload.metadata?.connectionId,
            role,
          },
          role,
          // A channel token stands for the person the way their own MCP
          // OAuth session does: their role's grants, not a per-connection
          // scope list.
          permissions:
            studioTokenPayload.aud === CHANNELS_TOKEN_AUDIENCE
              ? role && organizationId
                ? await timings.measure("auth_fetch_role_permissions", () =>
                    fetchRolePermissions(db, organizationId, role),
                  )
                : {}
              : studioTokenPayload.permissions,
          tokenOrganizationId: organizationId,
          organization,
        };
      }
    } catch {
      // Not a valid studio JWT, continue to API key check
    }

    // Try API Key authentication
    try {
      const result = (await timings.measure("auth_verify_api_key", () =>
        auth.api.verifyApiKey({ body: { key: token } }),
      )) as {
        valid?: boolean;
        key?: {
          id: string;
          name?: string | null;
          // The owning user (the column is still `userId`, see auth/schema-options.ts).
          referenceId: string;
          metadata?: { organization?: OrganizationContext };
          permissions?: Permission;
          expiresAt?: Date | string | null;
        };
      } | null;

      if (result?.valid && result.key) {
        // For API keys, organization might be embedded in metadata
        const orgMetadata = result.key.metadata?.organization as
          | OrganizationContext
          | undefined;

        // Block access if the org has been soft-deleted since the key was issued
        if (
          orgMetadata?.id &&
          (await isOrgArchivedCached(
            db,
            timings,
            orgMetadata.id,
            "auth_query_org_for_api_key",
          ))
        ) {
          return { user: undefined };
        }

        // A run's key ends with the run. It can't be deleted then: a harness
        // kept for the thread's next run still holds the key it started with.
        const boundThreadId = threadIdFromApiKey(
          result.key.metadata,
          orgMetadata?.id,
        );
        if (
          boundThreadId &&
          orgMetadata?.id &&
          !(await timings.measure("auth_query_active_run", () =>
            new SqlThreadStorage(db).hasActiveRun(
              boundThreadId,
              orgMetadata.id,
            ),
          ))
        ) {
          console.warn("[Auth] run key refused: its thread has no active run", {
            path: new URL(req.url).pathname,
            threadId: boundThreadId,
          });
          return { user: undefined };
        }

        // API keys have permissions stored directly on them
        const permissions = result.key.permissions as Permission | undefined;

        // Look up user's organization role for admin/owner bypass
        let role: string | undefined;
        const userId = result.key.referenceId;
        if (userId && orgMetadata?.id) {
          role = await resolveAndCacheRole(
            db,
            timings,
            userId,
            orgMetadata.id,
            memberRoleCache,
          );
        }

        // A person's key stops when they leave the organization, and works
        // again if they come back. What the organization holds doesn't hang
        // on who made it. An admin org's member needs no membership, as on
        // the org's own routes (`memberRole`).
        if (
          orgMetadata?.id &&
          !role &&
          !isOrgHeldKey(result.key) &&
          !(await isTaskBoardAdminUser(db, userId))
        ) {
          console.warn("[Auth] API key refused: its owner left the org", {
            apiKeyId: result.key.id,
            organizationId: orgMetadata.id,
          });
          return { user: undefined };
        }

        // On-behalf-of: a self/loopback call authenticates with the
        // connection's API key but forwards the real acting user in
        // Studio token header (including its legacy alias). Credit that user
        // (attribution) while keeping the API key's permissions as the
        // authorizing capability.
        const onBehalfOf = await resolveOnBehalfOfUser(
          req,
          db,
          timings,
          orgMetadata?.id,
          memberRoleCache,
        );

        const keyExpiresAt = result.key.expiresAt
          ? new Date(result.key.expiresAt)
          : undefined;
        return {
          method: "apiKey",
          ...(keyExpiresAt && !Number.isNaN(keyExpiresAt.getTime())
            ? { credentialExpiresAt: keyExpiresAt }
            : {}),
          onBehalfOf: !!onBehalfOf,
          apiKeyId: result.key.id,
          // On-behalf-of fully replaces the principal (id + role) so user/role
          // stay consistent; the actor never inherits the key owner's role.
          user: onBehalfOf ?? { id: userId, role },
          role: onBehalfOf ? onBehalfOf.role : role,
          permissions, // Store the API key's permissions
          apiKey: {
            id: result.key.id,
            name: result.key.name ?? "",
            userId,
            metadata: result.key.metadata as
              | Record<string, unknown>
              | undefined,
          },
          ...(boundThreadId ? { boundThreadId } : {}),
          tokenOrganizationId: orgMetadata?.id,
          organization: orgMetadata
            ? {
                id: orgMetadata.id,
                slug: orgMetadata.slug,
                name: orgMetadata.name,
              }
            : undefined,
        };
      }
    } catch (error) {
      const err = error as Error & { body?: { code?: string } };
      // INVALID_API_KEY is expected here (any Bearer token is probed as an API
      // key). Better Auth's noisy ERROR+stack is suppressed in its logger; emit
      // one concise line with caller context so a flood can be traced to its
      // source. Token prefix only — never the full secret.
      const isInvalidKey =
        err.body?.code === "INVALID_API_KEY" ||
        err.message?.includes("Invalid API key");
      if (isInvalidKey) {
        console.warn("[Auth] invalid API key (Bearer)", {
          path: new URL(req.url).pathname,
          method: req.method,
          ua: req.headers.get("user-agent") ?? undefined,
          ip:
            req.headers.get("x-forwarded-for") ??
            req.headers.get("x-real-ip") ??
            undefined,
          tokenPrefix: token.slice(0, 8),
        });
      } else {
        console.error("[Auth] API key check failed:", err);
      }
    }
  }

  try {
    // Strip the Authorization header before calling getSession.
    // We've already tried all Bearer-based auth (Studio JWT, API key) above.
    // If we pass the Bearer token to getSession, Better Auth's API key plugin
    // will attempt to validate it as an API key and throw INVALID_API_KEY,
    // flooding logs with false-positive errors.
    const sessionHeaders = new Headers(req.headers);
    sessionHeaders.delete("Authorization");

    const session = (await timings.measure("auth_get_session", () =>
      auth.api.getSession({ headers: sessionHeaders }),
    )) as {
      user: {
        id: string;
        email: string;
        emailVerified: boolean;
        name?: string;
        image?: string | null;
      };
      session: {
        activeOrganizationId?: string;
        impersonatedBy?: string | null;
      };
    } | null;

    if (session) {
      let organization: OrganizationContext | undefined;
      let role: string | undefined;

      // Prefer per-request org header (x-org-id / x-org-slug) over
      // session.activeOrganizationId. The session row stores a single active
      // org shared across all browser tabs, so switching orgs in one tab
      // would otherwise leak into requests from other tabs. The frontend
      // sends x-org-id derived from the URL (/$org) on every MCP call.
      //
      // Fall back to query params on GET requests for SSE endpoints —
      // `EventSource` can't set custom headers, so SSE callers append
      // `?x-org-id=...` instead. GET-only restricts the surface to read paths
      // (mutations always have a body and never go through EventSource).
      // Membership is still verified below.
      let requestedOrgId = req.headers.get("x-org-id");
      let requestedOrgSlug = req.headers.get("x-org-slug");
      if (
        !requestedOrgId &&
        !requestedOrgSlug &&
        req.method.toUpperCase() === "GET"
      ) {
        try {
          const params = new URL(req.url).searchParams;
          requestedOrgId = params.get("x-org-id");
          requestedOrgSlug = params.get("x-org-slug");
        } catch {
          // Malformed URL — leave both null and fall through to session state
        }
      }

      if (requestedOrgId || requestedOrgSlug) {
        const membership = await timings.measure(
          "auth_query_membership_from_header",
          () => {
            let q = db
              .selectFrom("member")
              .innerJoin(
                "organization",
                "organization.id",
                "member.organizationId",
              )
              .select([
                "member.role",
                "organization.id as orgId",
                "organization.slug as orgSlug",
                "organization.name as orgName",
                "organization.metadata as orgMetadata",
              ])
              .where("member.userId", "=", session.user.id);
            if (requestedOrgId) {
              q = q.where("organization.id", "=", requestedOrgId);
            } else if (requestedOrgSlug) {
              q = q.where("organization.slug", "=", requestedOrgSlug);
            }
            return q.executeTakeFirst();
          },
        );

        if (isOrgArchived({ metadata: membership?.orgMetadata })) {
          throw new Error(ORG_ARCHIVED_ERROR);
        }

        if (membership) {
          organization = {
            id: membership.orgId,
            slug: membership.orgSlug,
            name: membership.orgName,
          };
          role = membership.role;
        }
        // If header was provided but no membership matched, leave
        // organization undefined so downstream access checks fail closed
        // (403) rather than silently falling back to session state.
      } else if (session.session.activeOrganizationId) {
        // Get full organization data (includes members with roles)

        const orgData = (await timings.measure(
          "auth_get_full_organization",
          () =>
            auth.api
              .getFullOrganization({ headers: sessionHeaders })
              .catch(() => null),
        )) as {
          id: string;
          slug: string;
          name: string;
          metadata?: Record<string, unknown> | null;
          members?: {
            userId: string;
            role?: string;
            user?: { id: string; email: string };
          }[];
          session?: { activeOrganizationId?: string };
        } | null;

        // A stale active org means no fallback context, not a failed request.
        if (orgData && !isOrgArchived(orgData)) {
          organization = {
            id: orgData.id,
            slug: orgData.slug,
            name: orgData.name,
          };

          // Extract user's role from the members array
          const currentMember = orgData.members?.find(
            (m) => m.userId === session.user.id,
          );
          role = currentMember?.role;

          // Browser sessions use Better Auth's hasPermission API
          // No need to fetch permissions - they're checked via the API
        } else if (!orgData) {
          organization = {
            id: session.session.activeOrganizationId,
            slug: "",
            name: "",
          };
        }
      }

      const impersonatedBy = session.session.impersonatedBy ?? undefined;
      return {
        method: "session",
        ...(impersonatedBy ? { impersonatedBy } : {}),
        user: {
          id: session.user.id,
          email: session.user.email,
          emailVerified: !!session.user.emailVerified,
          name: session.user.name,
          image: session.user.image ?? undefined,
          role,
        },
        role,
        // No permissions - browser sessions use hasPermission API
        organization,
      };
    }
  } catch (error) {
    const err = error as Error & { body?: unknown };
    // An explicitly requested archived org is an answer, not an auth failure.
    if (err.message === ORG_ARCHIVED_ERROR) {
      throw error;
    }
    console.error(
      "[Auth] Session check failed:",
      JSON.stringify(
        { message: err.message, body: err.body, stack: err.stack },
        null,
        2,
      ),
    );
  }

  // No valid authentication found - return empty auth data
  return {
    user: undefined,
  };
}

// ============================================================================
// Context Factory
// ============================================================================

interface FactoryOptions {
  timings?: Timings;
}

type FactoryFunction = (
  req?: Request,
  options?: FactoryOptions,
) => Promise<StudioContext>;

let createContextFn: FactoryFunction;

export const ContextFactory = {
  set: (fn: FactoryFunction) => {
    createContextFn = fn;
  },
  create: async (req?: Request, options?: FactoryOptions) => {
    return await createContextFn(req, options);
  },
};

const DEFAULT_TIMINGS = {
  measure: async <T>(_name: string, cb: () => Promise<T>): Promise<T> => {
    return await cb();
  },
};

/**
 * Also keeps each step's time, in ms, as an attribute of `span`. Not a span per
 * step: every request authenticates, and each has several steps.
 */
function withStepTimes(timings: Timings, span: Span): Timings {
  const ms: Record<string, number> = {};
  return {
    measure: async (name, cb) => {
      const start = performance.now();
      try {
        return await timings.measure(name, cb);
      } finally {
        ms[name] = (ms[name] ?? 0) + performance.now() - start;
        span.setAttribute(`studio.${name}_ms`, Number(ms[name].toFixed(2)));
      }
    },
  };
}

const wellKnownForwardableHeaders = ["x-hub-signature-256"];
/**
 * Create a context factory function
 *
 * The factory creates storage adapters once (singleton pattern) and
 * returns a function that creates StudioContext from Hono Context
 */
export async function createStudioContextFactory(
  config: StudioContextConfig,
): Promise<FactoryFunction> {
  // Create vault instance for credential encryption
  const vault = new CredentialVault(config.encryption.key);

  // Create monitoring engines (shared across requests).
  // Precedence: ClickHouse (otel_logs view) > GCS OTLP-JSON (embedded DuckDB +
  // httpfs) > local NDJSON (embedded DuckDB). The test-stub path overrides all.
  const settings = getSettings();
  const clickhouseUrl = settings.clickhouseUrl;
  const isClickHouse = !!clickhouseUrl;
  const isGcsOtlp = !isClickHouse && !!settings.monitoringS3Bucket;
  const dialect: SqlDialect = isClickHouse ? "clickhouse" : "duckdb";

  const { resolve } = await import("node:path");
  const logsBasePath = resolve(getLogsDir());
  const metricsBasePath = resolve(getMetricsDir());

  // DuckDB reads local NDJSON files; org-sharded directory layout.
  const localLogSourceFactory = (orgId: string) =>
    `read_ndjson('${logsBasePath}/${orgId}/**/*.ndjson', auto_detect=true)`;
  const localMetricSourceFactory = (orgId: string) =>
    `read_ndjson('${metricsBasePath}/${orgId}/**/*.ndjson', auto_detect=true)`;

  let monitoringEngine: QueryEngine;
  let metricEngine: QueryEngine;
  let logSourceFactory: (orgId: string, range?: MonitoringDateRange) => string;
  let metricSourceFactory: (
    orgId: string,
    range?: MonitoringDateRange,
  ) => string;
  // When true, metrics are derived from flat log rows instead of histogram
  // MetricRow files (the GCS OTLP path; see SqlMonitoringStorage).
  let metricsFromLogs = false;

  if (config.monitoringEngines) {
    // Test-only path: caller supplied stubs to avoid loading
    // `@duckdb/node-api` (whose native finalizer trips a Bun teardown
    // crash). See StudioContextConfig.monitoringEngines for the why.
    monitoringEngine = config.monitoringEngines.monitoringEngine;
    metricEngine = config.monitoringEngines.metricEngine;
    logSourceFactory = localLogSourceFactory;
    metricSourceFactory = localMetricSourceFactory;
  } else if (isClickHouse) {
    // ClickHouse reads the studio_monitoring_logs VIEW (a flat projection of the
    // OTel-native otel_logs table — provisioned manually, see
    // monitoring/clickhouse-setup.md). Metrics are derived from those same log
    // rows, so both factories point at the view.
    const clickhouseEngineOptions = settings.clickhouseMaxMemoryUsage
      ? { maxMemoryUsage: String(settings.clickhouseMaxMemoryUsage) }
      : undefined;
    monitoringEngine = new ClickHouseClientEngine(
      clickhouseUrl!,
      clickhouseEngineOptions,
    );
    metricEngine = new ClickHouseClientEngine(
      clickhouseUrl!,
      clickhouseEngineOptions,
    );
    logSourceFactory = (_orgId: string) => "studio_monitoring_logs";
    metricSourceFactory = (_orgId: string) => "studio_monitoring_logs";
  } else if (isGcsOtlp) {
    // GCS OTLP-JSON path: embedded DuckDB reads OTLP-JSON log files from the
    // bucket over the S3-compatible endpoint, flattens them to the dashboard's
    // flat columns, and derives metrics from those log rows. The flat source is
    // the same for logs and metrics; org scoping is the outer WHERE.
    const accessKeyId =
      settings.monitoringS3AccessKeyId ?? settings.s3AccessKeyId;
    const secretAccessKey =
      settings.monitoringS3SecretAccessKey ?? settings.s3SecretAccessKey;
    const extensionDirectory = settings.duckdbExtensionDirectory;
    if (!accessKeyId || !secretAccessKey || !extensionDirectory) {
      throw new Error(
        "MONITORING_S3_BUCKET is set but the GCS monitoring path is misconfigured: " +
          "MONITORING_S3_ACCESS_KEY_ID/S3_ACCESS_KEY_ID, " +
          "MONITORING_S3_SECRET_ACCESS_KEY/S3_SECRET_ACCESS_KEY, and " +
          "DUCKDB_EXTENSION_DIRECTORY are all required.",
      );
    }
    const gcs: DuckDBGcsConfig = {
      endpoint:
        settings.monitoringS3Endpoint ??
        settings.s3Endpoint ??
        "storage.googleapis.com",
      region: settings.monitoringS3Region ?? settings.s3Region,
      accessKeyId,
      secretAccessKey,
      extensionDirectory,
    };
    // One shared engine: same files for logs and log-derived metrics, so the
    // httpfs + SECRET setup runs once. Memory tuning lets constrained
    // containers cap DuckDB so the OTLP-flatten query spills instead of OOMing.
    const gcsEngine = new DuckDBEngine(gcs, {
      memoryLimit: settings.duckdbMemoryLimit,
      threads: settings.duckdbThreads,
    });
    monitoringEngine = gcsEngine;
    metricEngine = gcsEngine;

    const gcsBucket = settings.monitoringS3Bucket!;
    const gcsPrefix = settings.monitoringS3Prefix ?? "";
    // Source is rebuilt per query so the dashboard date range scopes the read to
    // the relevant year=/month=/day= partitions (the documented collector layout
    // is assumed) instead of flattening the whole prefix — the embedded-DuckDB
    // OOM cause. A range-less query still reads everything.
    const gcsSourceFactory = (_orgId: string, range?: MonitoringDateRange) =>
      buildOtlpFlatSource({ bucket: gcsBucket, prefix: gcsPrefix, range });
    logSourceFactory = gcsSourceFactory;
    metricSourceFactory = gcsSourceFactory;
    metricsFromLogs = true;
  } else {
    const { engine: me } = await createMonitoringEngine({
      basePath: getLogsDir(),
    });
    const { engine: metricE } = await createMonitoringEngine({
      basePath: getMetricsDir(),
    });
    monitoringEngine = me;
    metricEngine = metricE;
    logSourceFactory = localLogSourceFactory;
    metricSourceFactory = localMetricSourceFactory;
  }

  // Create storage adapters once (singleton pattern)
  const threadDb = new SqlThreadStorage(config.db);
  const asyncResearchJobDb = new SqlAsyncResearchJobStorage(config.db);
  const kvStorage = new KyselyKVStorage(config.db);
  const baseStorage = {
    connections: new ConnectionStorage(
      config.db,
      vault,
      () => getSettings().mcpAppUrlOrigins,
    ),
    connectionCredentialVault: new ConnectionCredentialVaultStorage(config.db),
    organizationSettings: new OrganizationSettingsStorage(config.db),
    userModelPreferences: new UserModelPreferencesStorage(config.db),
    monitoring: new SqlMonitoringStorage(
      monitoringEngine,
      logSourceFactory,
      metricEngine,
      metricSourceFactory,
      dialect,
      metricsFromLogs,
    ),
    virtualMcps: new VirtualMCPStorage(config.db),
    users: new UserStorage(config.db),
    tags: new TagStorage(config.db),
    sprints: new SprintStorage(config.db),
    planGoals: new PlanGoalStorage(config.db),
    planEngine: new PlanEngineStorage(config.db),
    planEngineKnowledge: new PlanEngineKnowledgeStorage(config.db),
    planEngineCosts: new PlanEngineCostStorage(config.db),
    projectSidebar: new ProjectSidebarStorage(config.db),
    experiments: new ExperimentStorage(config.db),
    organizationBilling: new OrganizationBillingStorage(config.db),
    aiProviderKeys: new AIProviderKeyStorage(
      config.db,
      vault,
      config.providerKeyCache,
    ),
    secrets: new SecretStorage(config.db, vault),
    orgFileConfigs: new OrgFileConfigStorage(config.db, vault),
    orgSites: new OrgSiteStorage(config.db),
    cmsDrafts: new DraftStorage(config.db),
    projectDrafts: new ProjectDraftStorage(config.db),
    decofilePendingBlocks: new DecofilePendingBlockStorage(config.db),
    orgRepoSyncs: new OrgRepoSyncStorage(config.db),
    gitProviderAccounts: new GitProviderAccountStorage(config.db),
    gitProviderAccountCredentials: new GitProviderAccountCredentialStorage(
      config.db,
      vault,
    ),
    gitProviderOAuthStates: new GitProviderOAuthStateStorage(config.db),
    githubConnectFlows: new GithubConnectFlowStorage(config.db),
    repositories: new RepositoryStorage(config.db),
    jiraConnections: new JiraConnectionStorage(config.db, vault),
    taskBoard: new TaskBoardStorage(config.db),
    demoBoard: new DemoBoardStorage(config.db),
    taskBoardPrompts: new TaskBoardPromptStorage(config.db),
    taskBoardAnalytics: new TaskBoardAnalyticsStorage(config.db),
    threadAnalytics: new ThreadAnalyticsStorage(config.db),
    notifications: new NotificationStorage(config.db),
    alerts: new AlertStorage(config.db),
    channelAccounts: new ChannelAccountStorage(config.db),
    channels: new ChannelsStorage(config.db),
    credentials: new CredentialStorage(config.db, vault),
    channelWebhooks: new ChannelWebhookStorage(config.db),
    permissionRequests: new PermissionRequestStorage(config.db),
    organizationRoles: new OrganizationRoleStorage(config.db),
    orgFsEntries: new OrgFsEntryStorage(config.db),
    oauthPkceStates: new OAuthPkceStateStorage(config.db),
    codexSubscriptions: new CodexSubscriptionStorage(config.db, vault),
    claudeSubscriptions: new ClaudeSubscriptionStorage(config.db, vault),
    githubCopilotSubscriptions: new ClaudeSubscriptionStorage(
      config.db,
      vault,
      "github_copilot_subscriptions",
    ),
    orgSharedPlans: new OrgSharedPlanStorage(config.db),
    automations: createAutomationsStorage(config.db),
    triggerCallbackTokens: new KyselyTriggerCallbackTokenStorage(config.db),
    orgSsoConfig: new OrgSsoConfigStorage(config.db, vault),
    orgSsoSessions: new OrgSsoSessionStorage(config.db),
    organizationDomains: new OrganizationDomainStorage(config.db),
    organizationJoinRequests: new OrganizationJoinRequestStorage(config.db),
    organizationInviteLinks: new OrganizationInviteLinkStorage(config.db),
    kv: kvStorage,
    interests: new KyselyInterestsStorage(kvStorage),
    // Note: Organizations, teams, members, roles managed by Better Auth organization plugin
    // Note: Policies handled by Better Auth permissions directly
    // Note: API keys (tokens) managed by Better Auth API Key plugin
    // Note: Token revocation handled by Better Auth (deleteApiKey)
  };

  // Return factory function
  return async (
    req?: Request,
    options?: FactoryOptions,
  ): Promise<StudioContext> => {
    const timings = options?.timings ?? DEFAULT_TIMINGS;

    // Client pool scoped to this request — reuses connections within the same
    // request cycle (e.g., virtual MCP calling multiple tools on the same connection).
    // Must NOT be a singleton — per-request Studio token headers get baked into
    // the transport at creation time and would go stale across requests.
    // Nothing disposes it when the request ends (streamed responses outlive the
    // handler), so idle clients close themselves instead of staying connected.
    const clientPool = createClientPool({
      idleTimeoutMs: OUTBOUND_CLIENT_IDLE_TIMEOUT_MS,
    });
    // Authenticate request (OAuth session or API key)
    const authResult = req
      ? await config.observability.tracer.startActiveSpan(
          "studio.auth",
          async (span) => {
            try {
              const result = await authenticateRequest(
                req,
                config.auth,
                config.db,
                withStepTimes(timings, span),
                config.memberRoleCache,
              );
              span.setStatus({ code: SpanStatusCode.OK });
              return result;
            } catch (err) {
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: (err as Error).message,
              });
              span.recordException(err as Error);
              throw err;
            } finally {
              span.end();
            }
          },
        )
      : { user: undefined };

    // The signed JWT's connectionId is authoritative; x-caller-id is a client-set header, only a fallback.
    const connectionId = resolveCallerConnectionId(req, authResult.user);

    // Create bound auth client (encapsulates HTTP headers and auth context)
    const boundAuth = createBoundAuthClient({
      auth: config.auth,
      db: config.db,
      authMethod: authResult.method,
      headers: req?.headers ?? new Headers(),
      role: authResult.role,
      permissions: authResult.permissions,
      userId: authResult.user?.id, // For server-side API key operations
      apiKeyId: authResult.apiKeyId, // Enables scoped-key enforcement
      oauthToolScopes: authResult.oauthToolScopes,
      organizationId: authResult.organization?.id, // tenant role/permissions came from
    });

    // Build auth object for StudioContext
    const studioAuth: StudioContext["auth"] = {
      user: authResult.user,
      tokenOrganizationId: authResult.tokenOrganizationId,
      permissions: authResult.permissions,
      permissionsOrganizationId: authResult.permissions
        ? authResult.organization?.id
        : undefined,
      ...(authResult.method ? { method: authResult.method } : {}),
      ...(authResult.onBehalfOf ? { onBehalfOf: true } : {}),
      ...(authResult.impersonatedBy
        ? { impersonatedBy: authResult.impersonatedBy }
        : {}),
      ...(authResult.credentialExpiresAt
        ? { credentialExpiresAt: authResult.credentialExpiresAt }
        : {}),
      ...(authResult.oauthClientId
        ? { oauthClientId: authResult.oauthClientId }
        : {}),
      ...(authResult.boundThreadId
        ? { boundThreadId: authResult.boundThreadId }
        : {}),
    };

    if (authResult.apiKey) {
      studioAuth.apiKey = authResult.apiKey;
    }

    // Organization from Better Auth (OAuth session or API key metadata)
    const organization = authResult.organization;

    // Derive base URL from request or fallback to configured base URL
    const baseUrl = req
      ? (getSettings().baseUrl ?? `${new URL(req.url).origin}`)
      : getBaseUrl();

    // Create AccessControl instance with bound auth client
    const access = new AccessControl(
      studioAuth.user?.id,
      undefined, // toolName set later by defineTool
      boundAuth, // Bound auth client for permission checks
      authResult.role, // Role from session (for built-in role bypass)
      "self", // Default connectionId for management APIs (matches permission resource key)
      undefined, // getToolMeta set later by defineTool
      organization?.id, // Path-resolved/auth-resolved org for permission checks
    );

    const storage = {
      ...baseStorage,
      virtualMcps: createRequestCachedVirtualMcps(baseStorage.virtualMcps),
      threads: new OrgScopedThreadStorage(threadDb, organization?.id),
      asyncResearchJobs: new OrgScopedAsyncResearchJobStorage(
        asyncResearchJobDb,
        organization?.id,
      ),
    };

    const aiProviderFactory = new AIProviderFactory(
      storage.aiProviderKeys,
      config.modelListCache,
    );

    // Create org-scoped object storage. Use S3 when configured, otherwise fall
    // back to DevObjectStorage (local filesystem) so the OBJECT_STORAGE binding
    // still resolves on self-host setups without S3.
    const s3Service = getObjectStorageS3Service();
    const objectStorage = !organization
      ? null
      : s3Service
        ? createBoundObjectStorage(s3Service, organization.id)
        : new DevObjectStorage(organization.id, baseUrl);

    // Org filesystem: path/tree view over the org-prefixed keyspace. Needs both
    // object storage and an org scope.
    const orgFs =
      organization && objectStorage
        ? new OrgFs(objectStorage, storage.orgFsEntries, organization.id)
        : null;

    // Hoist inline data: media to object storage on connection/virtual-MCP
    // writes so base64 blobs never land on a row or get re-inlined into
    // COLLECTION_*_LIST results. Decorate here — not in the storage classes —
    // because those are singletons without objectStorage/org slug.
    decorateStorageWithAssetHoisting(storage, {
      objectStorage,
      baseUrl,
      orgSlug: organization?.slug,
    });

    const ctx: StudioContext = {
      timings,
      auth: studioAuth,
      connectionId,
      organization,
      storage,
      vault,
      authInstance: config.auth,
      boundAuth, // Pre-bound auth client for permission checks
      access,
      db: config.db,
      tracer: config.observability.tracer,
      meter: config.observability.meter,
      baseUrl,
      objectStorage,
      orgFs,
      metadata: {
        requestId: crypto.randomUUID(),
        timestamp: new Date(),
        wellKnownForwardableHeaders: Object.fromEntries(
          wellKnownForwardableHeaders
            .map((header) => [header, req?.headers.get(header) ?? null])
            .filter(([, value]) => value !== null),
        ),
        userAgent:
          (req ? readStudioHeader(req.headers, "client") : null) ||
          req?.headers.get("User-Agent") ||
          undefined,
        ipAddress:
          (req?.headers.get("CF-Connecting-IP") ||
            req?.headers.get("X-Forwarded-For")) ??
          undefined,
        properties: parsePropertiesHeader(
          req ? readStudioHeader(req.headers, "properties") : null,
        ),
        runMetadata: runMetadataFromApiKey(authResult.apiKey?.metadata),
      },
      aiProviders: aiProviderFactory,
      createMCPProxy: async (conn: string | ConnectionEntity) => {
        return await createMCPProxy(conn, ctx);
      },
      invalidateMemberRole: config.memberRoleCache
        ? (userId: string, organizationId: string) =>
            config.memberRoleCache!.invalidate(userId, organizationId)
        : undefined,
      getOrCreateClient: clientPool,
      pendingRevalidations: [],
    };

    return ctx;
  };
}

/**
 * Rebind every org-scoped facet of an existing StudioContext to `org`.
 *
 * A StudioContext is born from the session's active org — or from no org at
 * all (background contexts, unauthenticated requests). Any code path that
 * resolves the org AFTER creation (path-scoped routes via
 * resolve-org-from-path, durable-run rebuilds via automation-context) must
 * rebind ALL org-scoped state through this one helper. A hand-rolled subset
 * is how `ctx.orgFs` stayed null in background runs while `ctx.objectStorage`
 * worked (#3826) — add new org-scoped fields HERE, not at the call sites.
 *
 * Auth state (ctx.organization, ctx.access, ctx.boundAuth) is intentionally
 * not handled: the callers derive role/permissions differently (path
 * membership vs background membership) and set those themselves.
 */
export function rebindOrgScope(
  ctx: StudioContext,
  org: { id: string; slug: string | null },
): void {
  // Storage wrappers were constructed eagerly with the creation-time org (or
  // undefined); point them at the resolved org. Per-context instances — never
  // shared across requests — so the mutation is race-free.
  ctx.storage.threads.setOrganizationId(org.id);
  ctx.storage.asyncResearchJobs.setOrganizationId(org.id);
  // Object storage, and the org filesystem view over its keyspace.
  const s3Service = getObjectStorageS3Service();
  ctx.objectStorage = s3Service
    ? createBoundObjectStorage(s3Service, org.id)
    : new DevObjectStorage(org.id, ctx.baseUrl);
  ctx.orgFs = new OrgFs(ctx.objectStorage, ctx.storage.orgFsEntries, org.id);
  // Asset hoisters close over object storage and org slug; refresh the
  // wrappers so writes land in the resolved org's tenant scope.
  decorateStorageWithAssetHoisting(ctx.storage, {
    objectStorage: ctx.objectStorage,
    baseUrl: ctx.baseUrl,
    orgSlug: org.slug ?? undefined,
  });
}
