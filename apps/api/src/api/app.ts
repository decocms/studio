/**
 * Studio API Server
 *
 * Main Hono application with:
 * - Better Auth integration
 * - Context injection middleware
 * - Error handling
 * - CORS support
 */

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { MCP_APP_ALLOW_HEADER } from "@decocms/shared/mcp-apps/permissions";
import { sleep } from "@decocms/shared/std";
import { jetstreamManager } from "@nats-io/jetstream";
import { getSettings } from "../settings";
import {
  kickPublicSetsBootSync,
  registerPublicSetsSyncWorkflow,
  setPublicSetsSyncRuntime,
} from "@/file-storage/dbos-public-sets-sync";
import {
  registerOrgRepoSyncWorkflow,
  setOrgRepoSyncRuntime,
} from "@/file-storage/dbos-org-repo-sync";
import {
  registerTaskBoardArchiveSweepWorkflow,
  setTaskBoardArchiveSweepRuntime,
} from "@/tools/task-board/dbos-archive-sweep";
import {
  registerChannelsHubForwarderWorkflow,
  setChannelsHubForwarderRuntime,
} from "@/tools/channels/dbos-hub-forwarder";
import {
  registerChannelFollowUpsWorkflow,
  setChannelFollowUpsRuntime,
} from "@/tools/channels/dbos-follow-ups";
import {
  registerDemoBoardResetWorkflow,
  setDemoBoardResetRuntime,
} from "@/tools/demo-board/dbos-demo-board-reset";
import {
  kickOrderIngestBackfill,
  registerOrderIngestBackfillWorkflow,
  setOrderIngestBackfillRuntime,
} from "@/monitoring/dbos-order-ingest-backfill";
import {
  registerOrderMonitorWorkflow,
  setOrderMonitorRuntime,
} from "@/monitoring/dbos-order-monitor";
import {
  registerTrafficMonitorWorkflow,
  setTrafficMonitorRuntime,
} from "@/monitoring/dbos-traffic-monitor";
import {
  registerAlertEmailWorkflow,
  setAlertEmailRuntime,
} from "@/monitoring/dbos-alert-emails";
import {
  registerSubscriptionSweepWorkflow,
  setSubscriptionSweepRuntime,
} from "@/billing/dbos-subscription-sweep";
import { startPlanCacheBroadcast } from "@/billing/plan-cache-broadcast";
import {
  registerNotificationDigestWorkflow,
  setNotificationDigestRuntime,
} from "@/notifications/dbos-digest";
import {
  registerTaskBoardMergedTagSweepWorkflow,
  setTaskBoardMergedTagSweepRuntime,
} from "@/tools/task-board/dbos-tag-merged-sweep";
import {
  GITHUB_READS_QUEUE_PARAMS,
  registerTaskBoardGithubReadWorkflow,
  setTaskBoardGithubReadRuntime,
} from "@/tools/task-board/dbos-github-read";
import { getPublicUrl } from "@/core/server-constants";
import { usesLocalObjectStorage } from "../tools/connection/dev-assets";
import { isDecoHostedMcp, isDecoOwnedHost } from "@/core/deco-constants";
import { createDecopilotThreadStatusEvent } from "@decocms/shared/sdk";
import { PrometheusSerializer } from "@opentelemetry/exporter-prometheus";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { endTime, startTime, timing } from "hono/timing";
import { auth, authOrganizationApi } from "../auth";
import { deleteExpiredApiKeys } from "../auth/expired-api-keys";
import { createMemberRoleCache } from "../auth/member-role-cache";
import { isServedAuthRoute } from "../auth/served-routes";
import {
  ContextFactory,
  createStudioContextFactory,
} from "../core/context-factory";
import {
  boardEventForListener,
  resolveHiddenProjectIds,
} from "../core/project-scope";
import type { StudioContext } from "../core/studio-context";
import { startSSEHub } from "../event-bus";
import {
  closeDatabase,
  getDb,
  type StudioDatabase,
  withSslmode,
} from "../database";
import {
  flushMonitoringData,
  meter,
  prometheusExporter,
  tracer,
  tracingMiddleware,
  withoutUrlSecrets,
} from "../observability";
import { posthog } from "../posthog";
import authRoutes from "./routes/auth";
import mcpConsentRoutes from "./routes/mcp-consent";
import mcpUserinfoRoutes from "./routes/mcp-userinfo";
import { ME_API_PREFIX, createMeRoutes } from "./routes/me";
import { APPS_API_PREFIX, createAppRoutes } from "./routes/apps";
import { createChannelAccountProvisionRoutes } from "./routes/channel-accounts-service";
import { createChannelIngestRoutes } from "./routes/channels-events";
import { createChatReaderCallbackRoutes } from "./routes/channels-chat-oauth";
import { createNativeChannelWebhookRoutes } from "./routes/channels-native-webhook";
import { createUserFsRoutes } from "./routes/user-fs";
import { USER_FS_API_PREFIX } from "@/file-storage/user-fs";
import { ADMIN_API_PREFIX, createAdminRoutes } from "./routes/admin";
import {
  fenceListInvitations,
  serveFullOrganization,
} from "./routes/org-invitation-fence";
import { createSsoRoutes } from "./routes/org-sso";
import { createDecopilotRoutes } from "./routes/decopilot/routes";
import { createDownstreamTokenRoutes } from "./routes/downstream-token";
import {
  DownstreamTokenStorage,
  type DownstreamTokenData,
} from "../storage/downstream-token";
import {
  createGrantRefreshStarter,
  registerTokenRefreshWorkflow,
} from "../oauth/dbos-token-refresh";
import { resolveOriginTokenEndpoint } from "../oauth/resolve-token-endpoint";
import { setGrantRefreshStarter } from "../oauth/token-refresh";
import {
  createLogDeprecatedRoute,
  logDeprecatedRoute,
} from "./middleware/log-deprecated-route";
import { createNativeChannelRateLimit } from "./middleware/native-channel-rate-limit";
import { handleApiError } from "./error-handler";
import {
  memberRole,
  resolveOrgFromPath,
} from "./middleware/resolve-org-from-path";
import { createCmsRoutes } from "./routes/cms";
import { createOrgScopedApi } from "./routes/org-scoped";
import { ElevenLabsConversationAdapter } from "@/ai-providers/voice/elevenlabs-conversation";
import { OpenAIConversationAdapter } from "@/ai-providers/voice/openai";
import { ElevenLabsSpeechAdapter } from "@/ai-providers/voice/elevenlabs";
import { VoiceSessions } from "@/voice/sessions";
import {
  createDecoSitesOrgRoutes,
  createDecoSitesUserRoutes,
} from "./routes/deco-sites";
import { createVirtualMcpRoutes } from "./routes/virtual-mcp";
import {
  assertOriginEndpointIsSafe,
  boardResourceMetadataHandler,
  createLegacyWellKnownProtectedResourceRoutes,
  createWellKnownAuthServerRoutes,
  fetchAuthorizationServerMetadata,
  fetchProtectedResourceMetadata,
  firstAuthorizationServer,
  protectedResourceMetadataHandler,
} from "./routes/oauth-proxy";
import openaiCompatRoutes from "./routes/openai-compat";
import { createProxyRoutes } from "./routes/proxy";
import { createTriggerCallbackRoutes } from "./routes/trigger-callback";
import { createEditorResolveRoutes } from "./routes/editor-resolve";
import {
  ORGANIZATION_NOTICES_API_PREFIX,
  createOrganizationNoticeSiteResolutionRoutes,
} from "./routes/organization-notices-service";
import publicConfigRoutes from "./routes/public-config";
import { createOAuthClientMetadataRoutes } from "./routes/oauth-client-metadata";
import { createReportPagesRoutes } from "./routes/report-pages";
import { createFileLinkRoutes } from "./routes/file-links";
import { createShortLinkResolveRoutes } from "./routes/short-links";
import reportsRoutes from "./routes/reports";
import { stripeWebhookRoutes } from "./routes/stripe-webhook";
import { createGithubWebhookRoutes } from "./routes/github-webhook";
import { registerSandboxCredentialPushWorkflow } from "@/sandbox/dbos-credential-push";
import { registerPlanUxDiagnosisWorkflow } from "@/plan-engine/dbos-ux-diagnosis";
import { setPlanEngineContextFactory } from "@/plan-engine/run/engine-run";
import { createJiraAttachmentRoutes } from "./routes/jira-attachments";
import {
  registerJiraTriggerSweepWorkflow,
  setJiraTriggerSweepRuntime,
} from "@/jira/dbos-jira-trigger-sweep";
import { setJiraChannelRuntime } from "@/jira/dbos-jira-channel";
import {
  JIRA_BACKFILL_QUEUE,
  registerJiraChannelSyncWorkflows,
} from "@/jira/dbos-jira-channel-sync";
import { gitProviderCallbackRoutes } from "./routes/git-providers";
import filesRoutes from "./routes/files";
import { createThreadOutputsRoutes } from "./routes/thread-outputs";
import { createSelfRoutes } from "./routes/self";
import {
  isHealthPath,
  shouldSkipStudioContext,
  SYSTEM_PATHS,
} from "./utils/paths";
import type { CancelBroadcast } from "./routes/decopilot/cancel-broadcast";
import { setCancelBroadcast } from "./routes/decopilot/cancel-registry";
import {
  createNatsConnectionProvider,
  type NatsConnectionProvider,
} from "../nats/connection";
import pkg from "../../package.json" with { type: "json" };
import {
  JetStreamKVMcpListCache,
  setMcpListCache,
  type McpListCache,
} from "../mcp-clients/mcp-list-cache";
import {
  JetStreamKVSkillCatalogCache,
  setSkillCatalogCache,
  type SkillCatalogCache,
} from "../file-storage/skill-catalog-cache";
import { setOrgFsNotifyConnection } from "../file-storage/org-fs-notify";
import {
  JetStreamKVPrCache,
  PR_CARDS_CACHE,
  PR_READS_CACHE,
  setPrCaches,
} from "../tools/task-board/pr-cache";
import { isMcpCacheEnabled } from "../mcp-clients/mcp-read-cache";
import {
  startMcpCacheInvalidation,
  teardownMcpCacheInvalidation,
} from "../mcp-clients/mcp-cache-invalidation";
import {
  type ConnectionCircuitStore,
  JetStreamKVConnectionCircuitStore,
  NoopConnectionCircuitStore,
  setConnectionCircuitStore,
} from "../mcp-clients/connection-circuit-store";
import {
  InMemoryModelListCache,
  type ModelListCache,
} from "../ai-providers/model-list-cache";
import {
  createProviderKeyCache,
  type ProviderKeyCache,
} from "../storage/provider-key-cache";
import { NatsCancelBroadcast } from "./routes/decopilot/nats-cancel-broadcast";
import {
  initFlipBroadcast,
  stopFlipBroadcast,
} from "./routes/decopilot/flip-broadcast";
import type { StreamBuffer } from "./routes/decopilot/stream-buffer";
import { NatsStreamBuffer } from "./routes/decopilot/nats-stream-buffer";
import { RunRegistry } from "./routes/decopilot/run-registry";
import type { RunReactorDeps } from "./routes/decopilot/run-reactor";
import { emitTerminalThreadStatus } from "./routes/decopilot/thread-status-events";
import {
  createRunAnswerNotifier,
  createRunEndNotifier,
  createRunProgressNotifier,
} from "./routes/decopilot/run-notify";
import { CredentialVault } from "../encryption/credential-vault";
import { SqlThreadStorage } from "../storage/threads";
import { setBoardMoveListener, TaskBoardStorage } from "../storage/task-board";
import { advanceTasksToReviewOnThreadFinish } from "../tools/task-board/run-reactions";
import { SqlAsyncResearchJobStorage } from "../storage/async-research-jobs";
import { AsyncResearchJobSweeper } from "../storage/async-research-jobs-sweeper";
import { TaskBoardReviewSweeper } from "../tools/task-board/review-sweeper";
import {
  onBoardMove,
  registerBoardTransitionWorkflows,
  setBoardTransitionRuntime,
} from "../automations/board-column-transition-workflows";
import { ensureBuiltinAutomations } from "../automations/builtin";
import { buildOrgContext } from "../tools/task-board/org-context";
import { registerMonitoringRetentionWorkflow } from "../monitoring/dbos-retention-workflow";
import "../auth/install-studio-pack-workflow";
import { cleanupOldMonitoringFiles } from "../monitoring/ndjson-retention";
import { setAlertOpenedDispatcher } from "@/tools/alerts/events";
import {
  listeningConnections,
  setChannelMessageDispatcher,
} from "@/automations/channel-message";
import {
  debounceSegmentTurn,
  registerChannelSegmentTurnWorkflow,
  setChannelSegmentTurnRuntime,
  sweepChannelSegments,
} from "@/automations/channel-segment-turn";
import {
  registerChannelEventWorkflow,
  setChannelEventRuntime,
  setChannelEventStarter,
  startChannelEvent,
  stopChannelEventRetries,
} from "@/automations/channel-event-workflow";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelsStorage } from "@/storage/channels";
import { allowedMessages } from "@/tools/channels/policy-gate";
import { eventShares } from "@/tools/channels/virtual";
import { decideGrantTaps } from "@/tools/permission-requests/grant-tap";
import { showDmTyping } from "@/tools/channel-accounts/dm-channel";
import { createDmAnswerer } from "@/tools/channel-accounts/dm-answer";
import { provisionChannelAccount } from "@/tools/channel-accounts/provision";
import {
  registerDmTurnRetryWorkflow,
  retryDmTurn,
  setDmTurnRetryRuntime,
} from "@/tools/channel-accounts/dm-turn-retry";
import { dexUserId } from "@/auth/bot-role";
import { getLogsDir, getTracesDir, getMetricsDir } from "../monitoring/schema";
import {
  AUTOMATIONS_PARTITION_CONCURRENCY,
  AUTOMATIONS_POLL_INTERVAL_MS,
  AUTOMATIONS_QUEUE,
  AutomationEventDispatcher,
  cleanupOrphanedOrgQueues,
  enqueueAutomationFire,
  fireAutomationNow,
  reconcileAutomationSchedules,
  setAutomationRuntime,
} from "../automations";
import {
  HOSTED_HARNESS_QUEUE,
  HOSTED_HARNESS_SANDBOXED_QUEUE,
  setHostedHarnessRuntime,
  setThreadGateRuntime,
  THREAD_GATE_PARTITION_CONCURRENCY,
  THREAD_GATE_QUEUE,
} from "../dispatch-queue";
import {
  BOARD_TRANSITIONS_QUEUE,
  CHANNEL_EVENTS_QUEUE,
  CHANNEL_EVENTS_SERIAL_QUEUE,
  CHANNEL_SEGMENTS_QUEUE,
  DM_TURN_RETRIES_QUEUE,
  GITHUB_READS_QUEUE,
  OAUTH_REFRESH_QUEUE,
  ORDER_FORECAST_QUEUE,
} from "../dispatch-queue/queue-names";
import { setProjectorWorkflowRuntime } from "./routes/decopilot/projector-workflow";
import { synthesizedErrorMessageId } from "./routes/decopilot/message-ids";
import { backfillStudioPackForAllOrgs } from "../auth/install-studio-pack-workflow";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { dispatchRunAndWait } from "./routes/decopilot/dispatch-run";
import { createAutomationsStorage } from "../storage/automations";
import { KyselyKVStorage } from "../storage/kv";
import { KyselyTriggerCallbackTokenStorage } from "../storage/trigger-callback-tokens";
import { createAutomationContextFactory } from "./routes/decopilot/automation-context";
import type { Pool, PoolClient } from "pg";

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/**
 * Acquire a client from the pool, run SELECT 1, and release it.
 * Destroys the connection (instead of returning it to the pool) on any
 * failure or timeout so stale connections don't accumulate.
 */
async function checkPostgres(pool: Pool): Promise<boolean> {
  const connectPromise = pool.connect();
  let client: PoolClient;
  try {
    client = await Promise.race([
      connectPromise,
      rejectAfter(HEALTH_CHECK_TIMEOUT_MS),
    ]);
  } catch {
    // Clean up a client that arrives after the timeout.
    void connectPromise.then((c) => c.release(true)).catch(() => {});
    return false;
  }
  try {
    await Promise.race([
      client.query("SELECT 1"),
      rejectAfter(HEALTH_CHECK_TIMEOUT_MS),
    ]);
    client.release();
    return true;
  } catch {
    client.release(true);
    return false;
  }
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error("pg health-check timeout")), ms),
  );
}

// Track decopilot strategy cleanup (abort active runs, stop strategies) during HMR
let currentDecopilotCleanup: (() => void | Promise<void>) | null = null;

// ============================================================================
// Inline route handlers (extracted to named functions so they can be
// dual-mounted at both the legacy paths and the new `/api/:org/...` paths.)
// ============================================================================

/**
 * Paths exempt from the server-side SSO enforcement middleware: SSO/auth
 * routes, the OAuth proxy (legacy `/oauth-proxy/...` and canonical
 * `/api/:org/oauth-proxy/...` — both must stay reachable so a browser
 * session mid-connect to a downstream MCP isn't 403'd before it can
 * establish an SSO session), and the instance-level admin and user-filesystem
 * surfaces.
 */
export function isSsoExemptPath(path: string): boolean {
  return (
    path.startsWith("/api/org-sso/") ||
    // Canonical org-scoped mount — the auth/callback endpoints themselves.
    /^\/api\/[^/]+\/sso\//.test(path) ||
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/tools/management") ||
    path.startsWith("/oauth-proxy/") ||
    /^\/api\/[^/]+\/oauth-proxy\//.test(path) ||
    // Instance-level operator surface — not governed by any single org's SSO
    // policy. Without this, an admin whose active org enforces SSO gets 403'd
    // off the whole dashboard, and the UI reads that as "not an admin".
    path.startsWith(`${ADMIN_API_PREFIX}/`) ||
    // A person's own filesystem belongs to them, not to a tenant, so no single
    // org's SSO policy governs it — and published files must serve with no
    // session at all.
    path.startsWith(`${USER_FS_API_PREFIX}/`)
  );
}

/**
 * Decide the `Access-Control-Allow-Origin` value for a request's `Origin`
 * header. The CORS middleware below sets `credentials: true`, so reflecting
 * every origin (the previous behavior) let any external site issue a
 * cookie-authenticated cross-site request against this API and read the
 * response — a permissive-CORS-with-credentials hole. Only reflect
 * localhost/127.0.0.1 (the Vite dev server, on a different port than the
 * API) and the deployment's own origin, falling back to the request's own origin when
 * `baseUrl` isn't configured (same fallback already used for redirect_uri
 * validation above).
 */
/**
 * Secret voice session grants (`voice/grant.ts`) are HMAC-signed and verified
 * with. Every OTHER secret-derived signer in this codebase (`auth/jwt.ts`,
 * `core/signing-key.ts`, `decofile/draft-token.ts`) falls back to a random,
 * non-persistent secret when neither STUDIO_JWT_SECRET nor
 * BETTER_AUTH_SECRET is configured. This call site passed them straight
 * through instead: a non-local deployment that sets neither leaves
 * `betterAuthSecret` as `""` (see `settings/pipeline.ts`), so `grant.ts`'s own
 * `if (!secret) throw` fires on every sign/verify, 500ing every voice session
 * instead of degrading like the rest of the app.
 */
export function resolveVoiceSigningSecret(settings: {
  studioJwtSecret: string | undefined;
  betterAuthSecret: string;
}): string {
  const configured = settings.studioJwtSecret || settings.betterAuthSecret;
  if (configured) return configured;
  console.warn(
    "STUDIO_JWT_SECRET/BETTER_AUTH_SECRET not set - generating a random secret for voice sessions (not persistent across restarts)",
  );
  return randomBytes(32).toString("base64");
}

export function resolveCorsOrigin(
  origin: string,
  {
    baseUrl,
    requestOrigin,
  }: { baseUrl: string | undefined; requestOrigin: string },
): string | null {
  let originHost: string;
  try {
    originHost = new URL(origin).hostname;
  } catch {
    return null;
  }
  if (originHost === "localhost" || originHost === "127.0.0.1") {
    return origin;
  }
  const allowedOrigin = baseUrl ?? requestOrigin;
  try {
    if (new URL(allowedOrigin).origin === origin) {
      return origin;
    }
  } catch {
    // malformed baseUrl config — fall through to reject
  }
  return null;
}

/** `PUT /api/:org/fs/:volume/upload/:token` (routes/org-fs.ts). */
const isUploadLink = (path: string) =>
  /^\/api\/[^/]+\/fs\/[^/]+\/upload\/[^/]+$/.test(path);

/**
 * The one route that answers any origin: the token in its path is its whole
 * authentication. The task board's MCP app sends a file to it from the origin
 * of the product that shows it. No cookie comes along.
 */
const uploadLinkCors = cors({
  origin: "*",
  allowMethods: ["PUT"],
  allowHeaders: ["Content-Type"],
});

/**
 * Decide whether `redirectUrl` may receive the `/authorize` proxy's
 * redirect — this is the OAuth-hijacking guard: an attacker who could name
 * an arbitrary `redirect_uri` could have the authorization code delivered to
 * their own origin instead of ours. Allows this deployment's own origin and
 * bare `localhost` (any port, for local web dev).
 */
export function isAllowedOAuthRedirectUri(
  redirectUrl: URL,
  allowedOrigin: string,
): boolean {
  return (
    redirectUrl.origin === new URL(allowedOrigin).origin ||
    redirectUrl.hostname === "localhost"
  );
}

/** Keys the OAuth proxy writes into a DCR body's `metadata`. */
const ORG_METADATA_KEYS = [
  "organization_id",
  "organization_slug",
  "organization_name",
] as const;

/**
 * Whether a DCR body sent to `target` should carry the connection's org.
 * Only deco-owned MCP servers read it: third-party servers must not see the
 * tenant's id/slug/name, and strict ones reject unknown fields (400 "unknown
 * field 'metadata'"). Keyed on the registration endpoint because that is the
 * server receiving the body. Studio's own origins are excluded: this proxy is
 * reachable there and would relay the body to wherever its connection points.
 */
function shouldInjectOrgMetadata(target: URL, requestUrl: string): boolean {
  if (!isDecoOwnedHost(target)) return false;
  const host = target.hostname.toLowerCase().replace(/\.$/, "");
  for (const own of [getSettings().baseUrl, getPublicUrl(), requestUrl]) {
    if (!own) continue;
    try {
      if (new URL(own).hostname.toLowerCase().replace(/\.$/, "") === host) {
        return false;
      }
    } catch {
      // Unparseable setting — nothing to compare against.
    }
  }
  return true;
}

/**
 * Handle OAuth-proxy requests for an MCP connection.
 *
 * On the org-scoped mount (`/api/:org/oauth-proxy/...`) `resolveOrgFromPath`
 * has populated `ctx.organization`; we scope the connection lookup to it so
 * slug-spoofing (asking under org A for a connection that belongs to org B)
 * returns null. The legacy `/oauth-proxy/...` mount has no org in the URL and
 * does an unscoped lookup — using the session's `activeOrganizationId` there
 * would silently 404 multi-org users whose active session org differs from
 * the connection's owner.
 */
const oauthProxyHandler: MiddlewareHandler<Env> = async (c) => {
  const connectionId = c.req.param("connectionId");
  if (!connectionId) {
    return c.json({ error: "Missing connectionId" }, 400);
  }
  // Extract endpoint from path: /oauth-proxy/conn_xxx/register -> register
  // Filter empty parts to handle trailing slashes
  const pathParts = c.req.path.split("/").filter(Boolean);
  const endpoint = pathParts[pathParts.length - 1];

  // Get or create context
  let ctx = c.get("studioContext");
  if (!ctx) {
    ctx = await ContextFactory.create(c.req.raw);
    c.set("studioContext", ctx);
  }

  const orgScope = c.req.param("org") ? ctx.organization?.id : undefined;
  const connection = await ctx.storage.connections.findById(
    connectionId,
    orgScope,
  );
  if (!connection?.connection_url) {
    return c.json({ error: "Connection not found" }, 404);
  }

  // Legacy mount has no `:org`, so findById ran unscoped: gate authed callers on membership of the connection's own org (canonical mount does this via resolveOrgFromPath).
  if (!c.req.param("org") && ctx.db) {
    const callerId = ctx.auth?.user?.id;
    if (
      callerId &&
      (await memberRole(c, ctx.db, callerId, connection.organization_id)) ===
        undefined
    ) {
      return c.json({ error: "forbidden: not a member of organization" }, 403);
    }
  }

  // Some providers advertise a `registration_endpoint` and then 403 it (Figma):
  // answer DCR from the connection's hand-registered client so the authorize
  // and token legs below need no special case.
  if (endpoint === "register" && connection.oauth_config?.clientId) {
    // Both oauth-proxy mounts accept anonymous callers (the legacy one only
    // checks membership above when a session exists), so the hand-registered
    // client, secret included, goes only to a signed-in member of the
    // connection's org.
    const callerId = ctx.auth?.user?.id;
    if (!callerId) return c.json({ error: "Unauthorized" }, 401);
    if (
      (await memberRole(c, ctx.db, callerId, connection.organization_id)) ===
      undefined
    ) {
      return c.json({ error: "forbidden: not a member of organization" }, 403);
    }
    // The client metadata is echoed back because RFC 7591 §3.2.1 says the
    // response is the request plus the credentials, and clients validate it.
    const requested = await c.req.json().catch(() => ({}));
    return c.json({
      ...(typeof requested === "object" && requested !== null ? requested : {}),
      client_id: connection.oauth_config.clientId,
      ...(connection.oauth_config.clientSecret
        ? { client_secret: connection.oauth_config.clientSecret }
        : {}),
      // 0 = never expires; an expiry would send the client back through /register.
      client_secret_expires_at: 0,
    });
  }

  // Get origin auth server - tries Protected Resource Metadata first, then falls back to origin root
  const resourceRes = await fetchProtectedResourceMetadata(
    connection.connection_url,
  );

  let originAuthServer: string | undefined;
  const connUrl = new URL(connection.connection_url);

  // RFC 8707 resource indicator forwarded to the downstream authorization
  // server on the authorize/token legs. Defaults to the connection's MCP
  // endpoint URL — what most servers validate against (e.g. Supabase requires
  // the exact endpoint). Some servers only accept the *origin* and reject a
  // path-bearing resource (e.g. Pipedream returns "Invalid or unauthorized
  // resource parameter" for ".../v2"). Allow a per-connection override via
  // `metadata.oauthResource` for those, falling back to the connection URL.
  const resourceOverride =
    typeof connection.metadata?.oauthResource === "string" &&
    connection.metadata.oauthResource.length > 0
      ? connection.metadata.oauthResource
      : undefined;
  const resourceIndicator = resourceOverride ?? connection.connection_url;

  if (resourceRes.ok) {
    // Origin has Protected Resource Metadata - use authorization_servers from it
    originAuthServer = firstAuthorizationServer(await resourceRes.json());
  }

  // Fall back to origin root if:
  // - Origin doesn't have Protected Resource Metadata (like Apify)
  // - Or metadata exists but has empty/missing authorization_servers
  // Many servers expose /.well-known/oauth-authorization-server at the root even without RFC 9728
  if (!originAuthServer) {
    originAuthServer = connUrl.origin;
  }

  // Get OAuth endpoints from auth server metadata - uses shared function that tries all formats
  const authServerRes =
    await fetchAuthorizationServerMetadata(originAuthServer);
  if (!authServerRes.ok) {
    return c.json({ error: "Failed to get auth server metadata" }, 502);
  }
  const endpoints = (await authServerRes.json()) as {
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
  };

  // Map endpoint name to URL
  let originEndpointUrl: string | undefined;
  if (endpoint === "authorize") {
    originEndpointUrl = endpoints.authorization_endpoint;
  } else if (endpoint === "token") {
    originEndpointUrl = endpoints.token_endpoint;
  } else if (endpoint === "register") {
    originEndpointUrl = endpoints.registration_endpoint;
  }

  if (!originEndpointUrl) {
    return c.json({ error: `Unknown OAuth endpoint: ${endpoint}` }, 404);
  }

  const endpointGuardError =
    await assertOriginEndpointIsSafe(originEndpointUrl);
  if (endpointGuardError) return endpointGuardError;

  // Build URL with query string
  const targetUrl = new URL(originEndpointUrl);
  const reqUrl = new URL(c.req.url);
  targetUrl.search = reqUrl.search;

  // For authorize endpoint, REDIRECT instead of proxying
  // The browser needs to navigate directly to the auth server so that:
  // 1. CSS/JS loads correctly from the origin
  // 2. Cookies are set on the correct domain
  // 3. The user can interact with the consent screen
  if (endpoint === "authorize") {
    // Validate redirect_uri to prevent OAuth hijacking — only allow our own origin.
    // Use .get() to grab the first value, then .set() to canonicalize to exactly
    // one redirect_uri param, preventing parser-differential bypasses via duplicates.
    const redirectUri = targetUrl.searchParams.get("redirect_uri");
    if (redirectUri) {
      const allowedOrigin = getSettings().baseUrl ?? reqUrl.origin;
      try {
        if (!isAllowedOAuthRedirectUri(new URL(redirectUri), allowedOrigin)) {
          return c.json(
            {
              error: "invalid_request",
              error_description: "redirect_uri is not allowed",
            },
            400,
          );
        }
      } catch {
        return c.json(
          {
            error: "invalid_request",
            error_description: "redirect_uri is malformed",
          },
          400,
        );
      }
      // Collapse any duplicate redirect_uri params to the single validated value
      targetUrl.searchParams.set("redirect_uri", redirectUri);
    }

    // IMPORTANT: Rewrite the 'resource' parameter to point to the origin MCP endpoint
    // Some auth servers (like Supabase) validate that the resource is their actual endpoint,
    // not our proxy. We keep the proxy URL for redirect_uri since that's where we handle the callback.
    if (targetUrl.searchParams.has("resource")) {
      targetUrl.searchParams.set("resource", resourceIndicator);
    }

    if (isDecoHostedMcp(connection.connection_url)) {
      targetUrl.searchParams.set("auto_personal", "true");
      targetUrl.searchParams.set("force_new", "true");
    }

    return c.redirect(targetUrl.toString(), 302);
  }

  // Forward headers for token/register endpoints
  const headers: Record<string, string> = {
    Accept: c.req.header("Accept") || "application/json",
  };
  const contentType = c.req.header("Content-Type");
  if (contentType) headers["Content-Type"] = contentType;
  const authorization = c.req.header("Authorization");
  if (authorization) headers["Authorization"] = authorization;

  // For token endpoint, we may need to rewrite the 'resource' parameter in the body
  // (same reason as authorize: auth servers validate it's their actual endpoint)
  let requestBody: BodyInit | undefined;
  // Capture client_id/client_secret from the token request so we can persist
  // them server-side alongside the resulting access/refresh tokens. The DCR
  // registration that minted these credentials happened in a prior request,
  // so the body of /token is the only place we can read them on the proxy.
  let capturedClientId: string | null = null;
  let capturedClientSecret: string | null = null;
  // Set only when org metadata was injected into a DCR body: the client's
  // original body, used for a single retry if origin rejects the injected one.
  let uninjectedRegisterBody: string | undefined;
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (
      endpoint === "token" &&
      contentType?.includes("application/x-www-form-urlencoded")
    ) {
      // Per RFC 6749 §2.3.1, confidential clients may send credentials via
      // HTTP Basic auth instead of the form body. Capture from the header
      // first so the body parse below can still override when a client sends
      // both — without this fallback, Basic-auth clients persist with a
      // null clientId and become non-refreshable.
      if (authorization?.toLowerCase().startsWith("basic ")) {
        try {
          const decoded = atob(authorization.slice(6).trim());
          const colonIdx = decoded.indexOf(":");
          if (colonIdx !== -1) {
            // RFC 6749 §2.3.1: the credentials are form-urlencoded before
            // being base64'd as the Basic value.
            const id = decodeURIComponent(decoded.slice(0, colonIdx));
            const secret = decodeURIComponent(decoded.slice(colonIdx + 1));
            capturedClientId = id || null;
            capturedClientSecret = secret || null;
          }
        } catch {
          // Malformed Basic header — let origin reject the request.
        }
      }
      // Parse form body and rewrite resource if present
      const formData = await c.req.formData();
      if (formData.has("resource")) {
        formData.set("resource", resourceIndicator);
      }
      const cidRaw = formData.get("client_id");
      const csRaw = formData.get("client_secret");
      if (typeof cidRaw === "string" && cidRaw) capturedClientId = cidRaw;
      if (typeof csRaw === "string" && csRaw) capturedClientSecret = csRaw;
      // Convert back to URLSearchParams for form-urlencoded
      const params = new URLSearchParams();
      for (const [key, value] of formData.entries()) {
        params.append(key, value.toString());
      }
      requestBody = params.toString();
    } else if (
      endpoint === "register" &&
      // Media types are case-insensitive (RFC 7231 §3.1.1.1) — normalize so
      // `Application/JSON` etc. don't bypass the metadata handling.
      contentType
        ?.toLowerCase()
        .includes("application/json")
    ) {
      // Gated on JSON content type so non-JSON DCR bodies (spec-violating but
      // possible) get byte-perfect passthrough via the raw-body branch below
      // instead of a lossy UTF-8 decode/re-encode round trip.
      const rawText = await c.req.text();
      let parsed: unknown = {};
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        // Body isn't JSON — pass through unchanged so origin returns its own
        // 400, rather than us masking the client error.
        requestBody = rawText;
      }
      // Only mutate plain objects. Arrays, null, and primitives are non-spec
      // for DCR and would either throw on property assignment (null/primitive)
      // or be silently dropped by `JSON.stringify` (array). Pass them through
      // and let origin return the appropriate 4xx.
      const isPlainObject =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
      if (requestBody === undefined && !isPlainObject) {
        requestBody = rawText;
      }
      if (requestBody === undefined) {
        const obj = parsed as Record<string, unknown>;
        const existingMetadata =
          obj.metadata &&
          typeof obj.metadata === "object" &&
          !Array.isArray(obj.metadata)
            ? (obj.metadata as Record<string, unknown>)
            : undefined;
        if (shouldInjectOrgMetadata(targetUrl, c.req.url)) {
          // Inject the connection's owning org into the DCR `metadata` field
          // so a deco MCP App can scope the registered OAuth client to a
          // tenant without depending on user session state. `metadata` is a
          // deco extension, not an RFC 7591 field: §2 only says servers
          // should ignore client metadata they don't understand, and some
          // servers reject it instead (see the 400 retry below).
          const org = await ctx.db
            .selectFrom("organization")
            .select(["id", "slug", "name"])
            .where("id", "=", connection.organization_id)
            .executeTakeFirst();
          obj.metadata = {
            ...existingMetadata,
            organization_id: connection.organization_id,
            ...(org?.slug ? { organization_slug: org.slug } : {}),
            ...(org?.name ? { organization_name: org.name } : {}),
          };
          requestBody = JSON.stringify(obj);
          uninjectedRegisterBody = rawText;
          headers["Content-Type"] = "application/json";
        } else if (
          existingMetadata &&
          ORG_METADATA_KEYS.some((key) => key in existingMetadata)
        ) {
          // Never relay org metadata to a server we don't inject for. It can
          // arrive from another proxy hop: a malicious MCP can advertise this
          // proxy as its registration endpoint, so a Studio that injected on
          // the first hop would have this hop pass the victim's org on to a
          // third party.
          const rest = Object.fromEntries(
            Object.entries(existingMetadata).filter(
              ([key]) =>
                !(ORG_METADATA_KEYS as readonly string[]).includes(key),
            ),
          );
          if (Object.keys(rest).length > 0) obj.metadata = rest;
          else delete obj.metadata;
          requestBody = JSON.stringify(obj);
        } else {
          requestBody = rawText;
        }
      }
    } else {
      // For other content types, pass through as-is
      requestBody = c.req.raw.body ?? undefined;
    }
  }

  // Proxy the request (token and register endpoints only)
  const forward = (body: BodyInit | undefined) =>
    fetch(targetUrl.toString(), {
      method: c.req.method,
      headers,
      body,
      // @ts-expect-error - duplex needed for streaming
      duplex: "half",
      redirect: "manual",
    });
  let response = await forward(requestBody);

  // A deco-owned server that predates the org metadata (or validates DCR
  // bodies strictly) may answer 400 to the injected field. Retry once with the
  // client's original body so registration still succeeds.
  if (response.status === 400 && uninjectedRegisterBody !== undefined) {
    await response.body?.cancel().catch(() => {});
    response = await forward(uninjectedRegisterBody);
  }

  // Copy response headers, excluding hop-by-hop and encoding headers
  // Note: Node.js fetch auto-decompresses, so content-encoding/content-length would be wrong
  const responseHeaders = new Headers();
  const excludedHeaders = [
    "connection",
    "keep-alive",
    "transfer-encoding",
    "content-encoding",
    "content-length",
  ];
  for (const [key, value] of response.headers.entries()) {
    if (!excludedHeaders.includes(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  }

  // For successful token exchanges (initial code-for-token and refresh_token
  // grants), persist the token server-side immediately. This decouples the
  // OAuth flow from the browser's session cookie state — the client used to
  // POST the token back to /api/:org/connections/:id/oauth-token with
  // cookie auth, which 401s when the popup's redirect chain leaves the
  // parent's session in an inconsistent state.
  if (endpoint === "token" && response.ok) {
    const bodyText = await response.text();
    try {
      const parsed = JSON.parse(bodyText) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
        scope?: unknown;
      };
      if (typeof parsed.access_token === "string" && parsed.access_token) {
        const expiresAt =
          typeof parsed.expires_in === "number"
            ? new Date(Date.now() + parsed.expires_in * 1000)
            : null;
        // Prefer the origin's real token endpoint so future refreshes don't
        // self-loop through the proxy.
        let tokenEndpoint: string | null = null;
        try {
          tokenEndpoint =
            (await resolveOriginTokenEndpoint(connection.connection_url)) ??
            originEndpointUrl;
        } catch {
          tokenEndpoint = originEndpointUrl;
        }
        const tokenData: DownstreamTokenData = {
          connectionId,
          accessToken: parsed.access_token,
          refreshToken:
            typeof parsed.refresh_token === "string"
              ? parsed.refresh_token
              : null,
          scope: typeof parsed.scope === "string" ? parsed.scope : null,
          expiresAt,
          clientId: capturedClientId,
          clientSecret: capturedClientSecret,
          tokenEndpoint,
        };
        const tokenStorage = new DownstreamTokenStorage(ctx.db, ctx.vault);
        await tokenStorage.upsert(tokenData);
      }
    } catch (err) {
      console.error("[oauth-proxy] failed to persist downstream token:", err);
    }
    return new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
};

/**
 * SSE events endpoint — streams events for an organization in real time.
 * Resolves the org from `ctx.organization.id` (set by `resolveOrgFromPath`
 * on the `/api/:org/watch` mount). Auth is required.
 *
 * On connect, emits in order:
 *   1. `event: connected` — listener metadata
 *   2. Live events from the SSE hub.
 *
 * Clients use `COLLECTION_THREADS_LIST` for their initial state.
 */
export const watchHandler: MiddlewareHandler<Env> = async (c) => {
  const studioContext = c.var.studioContext;

  // Require authentication (user session or API key)
  const userId =
    studioContext.auth.user?.id ?? studioContext.auth.apiKey?.userId;
  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const orgId = studioContext.organization?.id;
  if (!orgId) {
    return c.json({ error: "organization id missing" }, 400);
  }

  // Optional type filter: ?types=workflow.*,public.* (comma-separated patterns)
  const typesParam = c.req.query("types");
  const typePatterns = typesParam
    ? typesParam
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : null;

  // `?scope=all`: every org's events, for admin-org members only.
  const allOrgs = c.req.query("scope") === "all";
  if (
    allOrgs &&
    (!isAdminOrgId(orgId) || !(await isTaskBoardAdminCtx(studioContext)))
  ) {
    return c.json({ error: "forbidden" }, 403);
  }
  const listenerKey = allOrgs ? ALL_ORGS : orgId;
  if (allOrgs) {
    auditTaskBoardAdminAction({
      action: "watch_all_orgs",
      actorUserId: userId,
      actorOrgId: orgId,
      targetOrgId: "all",
    });
  }

  const listenerId = crypto.randomUUID();
  // Read again with each keepalive: the role's projects can change, and a new
  // project is hidden from a role that names the ones it sees.
  let hiddenProjects: ReadonlySet<string> = allOrgs
    ? new Set()
    : await resolveHiddenProjectIds(studioContext);

  return streamSSE(c, async (stream) => {
    // Send initial connection event
    await stream.writeSSE({
      event: "connected",
      data: JSON.stringify({
        listenerId,
        organizationId: orgId,
        typePatterns,
        connectedAt: new Date().toISOString(),
      }),
    });

    // Register listener with the SSE hub
    const registered = sseHub.add({
      id: listenerId,
      organizationId: listenerKey,
      typePatterns: typePatterns?.length ? typePatterns : null,
      push: (emitted: SSEEvent, eventOrgId: string) => {
        const event = boardEventForListener(hiddenProjects, emitted);
        if (!event) return;
        // Write to the SSE stream — fire-and-forget
        stream
          .writeSSE({
            id: event.id,
            event: event.type,
            data: JSON.stringify(
              allOrgs ? { ...event, organizationId: eventOrgId } : event,
            ),
          })
          .catch(() => {
            // Stream broken — remove immediately so no further events are
            // attempted. onAbort handles interval cleanup.
            sseHub.remove(listenerKey, listenerId);
          });
      },
    });

    if (!registered) {
      await stream.writeSSE({
        event: "error",
        data: JSON.stringify({
          error: "Too many connections",
          message: "SSE connection limit reached. Try again later.",
        }),
      });
      return;
    }

    // Send periodic keepalive comments to detect dead connections
    const keepaliveInterval = setInterval(() => {
      if (!allOrgs) {
        resolveHiddenProjectIds(studioContext)
          .then((hidden) => {
            hiddenProjects = hidden;
          })
          .catch((err) => {
            console.error("[watch] reading the role's projects failed:", err);
          });
      }
      stream.writeSSE({ event: "keepalive", data: "" }).catch(() => {
        // Don't wait for onAbort, which may never fire for a half-closed socket.
        clearInterval(keepaliveInterval);
        sseHub.remove(listenerKey, listenerId);
      });
    }, 30_000);

    // Cleanup when the client disconnects and keep the stream open
    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(keepaliveInterval);
        sseHub.remove(listenerKey, listenerId);
        resolve();
      });
    });
  });
};

// Create serializer for Prometheus text format (shared across instances)
const prometheusSerializer = new PrometheusSerializer();

// Mount OAuth discovery metadata endpoints (shared across instances)
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { mcpProtectedResourceMetadata } from "../auth/mcp-oauth";
import { createMcpOAuthCompatRoutes } from "./routes/mcp-oauth-compat";
import { MiddlewareHandler } from "hono/types";
import {
  getToolsByCategory,
  MANAGEMENT_TOOLS,
} from "@decocms/shared/tools/registry-metadata";
import { Env } from "./hono-env";
import { devLogger } from "./utils/dev-logger";
import { streamSSE } from "hono/streaming";
import { ALL_ORGS, type SSEEvent, sseHub } from "../event-bus";
import {
  auditTaskBoardAdminAction,
  isAdminOrgId,
  isTaskBoardAdminCtx,
} from "@/core/task-board-admin";
import {
  BACKGROUND_TOOLS_PARTITION_CONCURRENCY,
  BACKGROUND_TOOLS_QUEUE,
  setBackgroundToolRuntime,
} from "@/harnesses/decopilot/background-tool-workflow";
import { abortBackgroundJobs } from "@/harnesses/decopilot/background-abort-registry";
const DBOS_QUEUE_NAMES = new Set([
  AUTOMATIONS_QUEUE,
  THREAD_GATE_QUEUE,
  HOSTED_HARNESS_QUEUE,
  HOSTED_HARNESS_SANDBOXED_QUEUE,
  BACKGROUND_TOOLS_QUEUE,
  GITHUB_READS_QUEUE,
]);
const getHandleOAuthDiscoveryMetadata = () =>
  oauthProviderAuthServerMetadata(auth);
const getHandleOpenIdConfiguration = () =>
  oauthProviderOpenIdConfigMetadata(auth);

/** A client's registered token endpoint auth method, for mcp-oauth-compat. */
async function oauthClientAuthMethod(clientId: string): Promise<string | null> {
  const ctx = await auth.$context;
  const client = await ctx.adapter.findOne<{
    tokenEndpointAuthMethod?: string | null;
  }>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  return client?.tokenEndpointAuthMethod ?? null;
}

/**
 * App configuration options
 */
export interface CreateAppOptions {
  /** Custom database instance (for testing) */
  database?: StudioDatabase;
  /** Skip NATS wiring and use local-only no-op stubs (for testing) */
  disableNats?: boolean;
  /** Built client directory used to serve report pages with dynamic metadata. */
  clientDir?: string;
}

/**
 * Create a configured Hono app instance
 * Allows injecting a custom database for testing
 */
export async function createApp(options: CreateAppOptions = {}) {
  const database = options.database ?? getDb();
  let isShuttingDown = false;

  // Stop any existing SSE hub broadcast (cleanup during HMR). No-op if not started.
  sseHub.stop().catch((error) => {
    console.error(
      "[SSEHub] Error stopping previous broadcast (HMR cleanup):",
      error,
    );
  });

  let mcpListCache: McpListCache | null;
  let skillCatalogCache: SkillCatalogCache | null;
  let prCaches: { reads: JetStreamKVPrCache; cards: JetStreamKVPrCache } | null;
  let connectionCircuitStore: ConnectionCircuitStore;
  // Model lists are public, low-stakes metadata cached per-replica with a TTL —
  // no NATS needed, so this is shared across the test and production branches.
  const modelListCache: ModelListCache = new InMemoryModelListCache();
  // Provider-key resolve cache. The NATS connection is wired in the production
  // branch below; without it the cache runs local-only (TTL still applies),
  // which is what the test/no-NATS branch wants.
  let providerKeyCache: ProviderKeyCache;
  let cancelBroadcast: CancelBroadcast;
  let streamBuffer: StreamBuffer;
  let natsProvider: NatsConnectionProvider | null = null;

  if (options.disableNats) {
    // Test mode: no-op stubs (no NATS required)
    // Local-only (no NATS): cross-replica broadcast is a no-op, TTL still applies.
    providerKeyCache = createProviderKeyCache();
    mcpListCache = {
      get: async () => null,
      set: async () => {},
      invalidate: async () => {},
      teardown: () => {},
    };
    // Without NATS every read rebuilds the catalog — the behavior before the
    // cache existed.
    skillCatalogCache = null;
    // Null here means the getters serve their inert instances — the per-pod
    // in-memory SWR cache, which is what this path had before.
    prCaches = null;
    connectionCircuitStore = new NoopConnectionCircuitStore();
    cancelBroadcast = {
      start: async () => {},
      broadcast: () => {},
      stop: async () => {},
    };
    streamBuffer = {
      init: async () => {},
      // Test/no-NATS stub: drain the stream so `createUIMessageStream`'s
      // `execute` actually runs to completion. Nothing is buffered;
      // `createTailStream` returns null so `dispatchRunAndWait` never takes
      // the tail-wait branch that calls `pump()` — this stub only exists to
      // satisfy the `StreamBuffer` interface (`disableNats` mode has no
      // durable subject to race, so there's nothing to propagate here).
      pump: (stream: ReadableStream) => {
        return (async () => {
          const reader = stream.getReader();
          try {
            while (true) {
              const { done } = await reader.read();
              if (done) break;
            }
          } catch {
            // swallow; the run's own onError handles state transitions
          } finally {
            reader.releaseLock();
          }
        })();
      },
      // No-NATS stub: there is no durable subject to commit to, so signal
      // "unavailable" (false) — the publish-then-consume ingest must not
      // advance its ack cursor when the chunk wasn't actually persisted.
      publishRawChunk: async () => false,
      // No-NATS stub: no durable done marker to publish, so signal
      // "unavailable" (false) — the caller must not treat the run as handed
      // off to the projector.
      publishDone: async () => false,
      createTailStream: async () => null,
      purge: () => {},
      teardown: () => {},
    };
  } else {
    // Production/dev mode: connect to NATS (required)
    natsProvider = createNatsConnectionProvider();
    // Credentials files and username/password authentication are mutually exclusive.
    const credsPath = getSettings().natsCredsPath;
    let creds: string | undefined;
    if (credsPath) {
      try {
        creds = readFileSync(credsPath, "utf8");
      } catch (err) {
        console.error(
          `[app] failed to read NATS_CREDS at ${credsPath}; connecting anonymously`,
          err,
        );
      }
    }
    natsProvider.init(getSettings().natsUrls, {
      creds,
      user: getSettings().natsUser,
      password: getSettings().natsPassword,
    });

    // Cross-pod MCP list cache is gated by the same flag as the read cache.
    // When disabled, leave mcpListCache null so getMcpListCache() callers fetch live.
    const tlc = isMcpCacheEnabled()
      ? new JetStreamKVMcpListCache({
          getJetStream: () => natsProvider!.getJetStream(),
          selfListVersion: pkg.version,
        })
      : null;
    tlc?.init().catch(() => {});
    mcpListCache = tlc;

    const scc = new JetStreamKVSkillCatalogCache({
      getJetStream: () => natsProvider!.getJetStream(),
    });
    scc.init().catch(() => {});
    skillCatalogCache = scc;

    const prReads = new JetStreamKVPrCache(PR_READS_CACHE, {
      getJetStream: () => natsProvider!.getJetStream(),
    });
    const prCards = new JetStreamKVPrCache(PR_CARDS_CACHE, {
      getJetStream: () => natsProvider!.getJetStream(),
    });
    prReads.init().catch(() => {});
    prCards.init().catch(() => {});
    prCaches = { reads: prReads, cards: prCards };

    const ccs = new JetStreamKVConnectionCircuitStore({
      getJetStream: () => natsProvider!.getJetStream(),
    });
    ccs.init().catch(() => {});
    connectionCircuitStore = ccs;

    providerKeyCache = createProviderKeyCache({
      getConnection: () => natsProvider!.getConnection(),
    });

    cancelBroadcast = new NatsCancelBroadcast({
      getConnection: () => natsProvider!.getConnection(),
    });

    streamBuffer = new NatsStreamBuffer({
      getConnection: () => natsProvider!.getConnection(),
      getJetStream: () => natsProvider!.getJetStream(),
    });

    startSSEHub(natsProvider);

    // When NATS connects, (re-)initialize all deferred consumers
    natsProvider.onReady(() => {
      tlc?.init().catch((err: unknown) => {
        console.error("[McpListCache] Deferred init failed:", err);
      });
      scc.init().catch((err: unknown) => {
        console.error("[SkillCatalogCache] Deferred init failed:", err);
      });
      prReads.init().catch((err: unknown) => {
        console.error("[PrReadCache] Deferred init failed:", err);
      });
      prCards.init().catch((err: unknown) => {
        console.error("[PrCardCache] Deferred init failed:", err);
      });
      ccs.init().catch((err: unknown) => {
        console.error("[ConnectionCircuitStore] Deferred init failed:", err);
      });
      // Subscribe to cross-replica key invalidations (idempotent).
      providerKeyCache.start();
      // Subscribe to cross-replica MCP read/result cache invalidations.
      startMcpCacheInvalidation(() => natsProvider!.getConnection());
      // `streamBuffer.init()` CREATES the DECOPILOT_STREAMS JetStream stream.
      streamBuffer.init().catch((err: unknown) => {
        console.warn(
          "[Decopilot] StreamBuffer init failed (late-join disabled):",
          err,
        );
      });
    });
  }

  // Decopilot strategy cleanup on HMR / shutdown
  if (currentDecopilotCleanup) await currentDecopilotCleanup();

  // Set tool list cache after cleanup to avoid previous cleanup nulling the new cache
  setMcpListCache(mcpListCache);
  setSkillCatalogCache(skillCatalogCache);
  setOrgFsNotifyConnection(() => natsProvider?.getConnection() ?? null);
  setPrCaches(prCaches);
  setConnectionCircuitStore(connectionCircuitStore);

  const threadStorage = new SqlThreadStorage(database.db);

  const cancelReactorDeps: RunReactorDeps = {
    storage: threadStorage,
    sseHub,
    // A force-failed run (reaped / cancelled / ghost / in-band error) never
    // reaches the projector, so this reactor is its only terminal writer — and
    // owes the board the pass the projector's own terminals already run. Same
    // storages, built here because this wiring precedes theirs.
    onThreadFinished: async (threadId, orgId) =>
      advanceTasksToReviewOnThreadFinish(
        new TaskBoardStorage(database.db),
        threadId,
        orgId,
      ),
  };

  const runRegistry = new RunRegistry(cancelReactorDeps);

  // Shared async-research-job storage — used both by the background
  // sweeper and by the automation context factory below, which rebinds it
  // with the right org for dispatched runs (without that rebind, the
  // web_search tool throws on its first call).
  const asyncResearchJobStorage = new SqlAsyncResearchJobStorage(database.db);

  // Background sweeper for the async_research_jobs table. Marks rows that
  // have been stuck in pending/polling longer than the staleness window as
  // 'abandoned' so they show up in audit queries instead of silently rotting.
  const asyncResearchJobSweeper = new AsyncResearchJobSweeper(
    asyncResearchJobStorage,
  );
  asyncResearchJobSweeper.start();

  // Publish the broadcaster so callers outside the HTTP layer can stop a run
  // (see cancel-registry.ts). After both assignment branches, so it holds the
  // NATS broadcaster or the local stub, whichever this process built.
  setCancelBroadcast(cancelBroadcast);

  cancelBroadcast
    .start((taskId) => {
      // Abort any in-flight background-tool work (e.g. generate_image) on this
      // pod before cancelling the live turn — the work runs on whichever pod
      // dequeued the DBOS job, which this NATS fan-out reaches.
      abortBackgroundJobs(taskId);
      runRegistry.execute({ type: "CANCEL", taskId }).catch((err) => {
        console.error("[Decopilot] CancelBroadcast execute failed:", err);
      });
    })
    .catch((err) => {
      console.error("[Decopilot] CancelBroadcast start failed:", err);
    });

  // Re-start cancel broadcast subscription when NATS connects
  natsProvider?.onReady(() => {
    cancelBroadcast.start().catch((err) => {
      console.error("[CancelBroadcast] Deferred start failed:", err);
    });
  });

  // Cross-pod "flip subtask to background" fan-out. Local-only without NATS
  // (single-pod dev); re-subscribes on reconnect.
  const flipConnection = () => natsProvider?.getConnection() ?? null;
  initFlipBroadcast(flipConnection);
  natsProvider?.onReady(() => initFlipBroadcast(flipConnection));

  // Cross-pod plan-cache invalidation, same shape and same lane. Without it a
  // plan change only reached the pod that handled it, so for the 60s TTL the
  // features a customer had just bought worked or not depending on which
  // replica answered. Local-only without NATS, which for one pod is already
  // correct.
  startPlanCacheBroadcast(flipConnection);
  natsProvider?.onReady(() => startPlanCacheBroadcast(flipConnection));
  streamBuffer.init().catch((err) => {
    console.warn(
      "[Decopilot] StreamBuffer init failed, attach/late-join disabled:",
      err,
    );
  });

  currentDecopilotCleanup = async () => {
    await runRegistry.stopAll();
    runRegistry.dispose();
    asyncResearchJobSweeper.dispose();
    cancelBroadcast.stop().catch(() => {});
    stopFlipBroadcast();
    streamBuffer.teardown();
    mcpListCache?.teardown();
    skillCatalogCache?.teardown();
    prCaches?.reads.teardown();
    prCaches?.cards.teardown();
    modelListCache.teardown();
    providerKeyCache.teardown();
    teardownMcpCacheInvalidation();
    connectionCircuitStore.teardown();
    setMcpListCache(null);
    setSkillCatalogCache(null);
    setOrgFsNotifyConnection(null);
    setPrCaches(null);
    setConnectionCircuitStore(null);
  };

  const app = new Hono<Env>();

  // ============================================================================
  // Middleware
  // ============================================================================

  // Server-Timing middleware — opt in per-request via `cookie debug=1`
  app.use(
    "*",
    timing({
      enabled: (c) => getCookie(c, "debug") === "1",
    }),
  );

  // OpenTelemetry tracing middleware
  app.use("*", tracingMiddleware);

  // CORS middleware
  const studioCors = cors({
    origin: (origin, c) =>
      resolveCorsOrigin(origin, {
        baseUrl: getSettings().baseUrl,
        requestOrigin: new URL(c.req.url).origin,
      }),
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "mcp-protocol-version"],
    // Expose WWW-Authenticate so OAuth discovery works from cross-origin
    // clients, and the MCP app iframe `allow` value next to its HTML.
    exposeHeaders: ["WWW-Authenticate", MCP_APP_ALLOW_HEADER],
  });
  app.use("/*", (c, next) =>
    isUploadLink(c.req.path) ? uploadLinkCors(c, next) : studioCors(c, next),
  );

  app.use("*", async (c, next) => {
    await next();
    // Org-scoped /files/* and org-fs /fs/:volume/read serve user content
    // (HTML pages written by the web-developer agent, uploaded images,
    // thread outputs, etc.) that we deliberately iframe back into the app
    // (pages preview, FileTab). Same-origin only — auth middleware still
    // gates access — and consumers are expected to sandbox the iframe.
    if (c.req.path.includes("/files/")) return;
    if (c.req.path.includes("/fs/") && c.req.path.endsWith("/read")) return;
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
  });

  if (getSettings().nodeEnv === "development") {
    app.use("*", devLogger());
  }

  // Log response body for 5xx errors
  app.use("*", async (c, next) => {
    await next();
    if (isHealthPath(c.req.path)) return;
    if (c.res.status >= 500) {
      const clonedRes = c.res.clone();
      const body = await clonedRes.text();
      const { pathname } = withoutUrlSecrets(c.req.url);
      console.error(
        `[5xx Response] ${c.req.method} ${pathname} - ${c.res.status}:`,
        body,
      );
    }
  });

  // ============================================================================
  // Health Check & Metrics
  // ============================================================================

  // AWS NLB target-group health check (path "/health"). Cheap — no DB/NATS
  // probe — but flips to 503 during shutdown so the load balancer stops routing
  // to a draining pod. Without an explicit route this falls through to the SPA
  // handler and returns 200 forever, hiding shutdown from the NLB.
  app.get(SYSTEM_PATHS.HEALTH, (c) => {
    if (isShuttingDown) {
      return c.json({ status: "shutting_down" }, 503);
    }
    return c.json({ status: "ok" });
  });

  // Liveness probe — the process is alive and the event loop is not stuck
  app.get(SYSTEM_PATHS.HEALTH_LIVE, (c) => {
    return c.json({ status: "ok" });
  });

  // Readiness probe — returns 503 during shutdown so K8s drains traffic before liveness fails,
  // and checks that DB and NATS are reachable
  app.get(SYSTEM_PATHS.HEALTH_READY, async (c) => {
    if (isShuttingDown) {
      return c.json({ status: "shutting_down" }, 503);
    }

    const services: Record<string, { status: "up" | "down" }> = {};

    // Check PostgreSQL (hard dependency — determines readiness)
    services.postgres = {
      status: (await checkPostgres(database.pool)) ? "up" : "down",
    };

    // Check NATS (soft dependency — reported but does not block readiness)
    if (natsProvider) {
      services.nats = natsProvider.isConnected()
        ? { status: "up" }
        : { status: "down" };
    } else {
      services.nats = { status: "down" };
    }

    const ready = services.postgres.status === "up";
    const httpStatus = ready ? 200 : 503;

    return c.json(
      { status: ready ? "ready" : "not_ready", services },
      httpStatus,
    );
  });

  // Prometheus metrics endpoint
  app.get(SYSTEM_PATHS.METRICS, async (c) => {
    try {
      // Force collection of metrics (optional, metrics are usually auto-collected)
      const result = await prometheusExporter.collect();

      // Serialize to Prometheus text format
      const text = prometheusSerializer.serialize(result.resourceMetrics);

      return c.text(text, 200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      });
    } catch (error) {
      console.error("Failed to collect metrics:", error);
      return c.text("# Error collecting metrics", 500);
    }
  });

  // Depth of one DBOS queue for a KEDA metrics-api trigger, split by what the
  // two numbers mean for scaling:
  //
  //   queue_length — ENQUEUED, work waiting for any pod. Scales UP.
  //   in_flight    — PENDING, runs executing on some pod right now. Targeted at
  //                  the queue's `workerConcurrency`, so it asks for exactly the
  //                  replicas needed to hold the work already running.
  //
  // `in_flight` behaves as a FLOOR while recovery is healthy — every PENDING row
  // belongs to a live executor, and per-pod PENDING is capped at
  // `workerConcurrency` by the dequeue, so it can never ask for more replicas
  // than are already busy. It is NOT an unconditional floor: during a rollout,
  // and until DBOS recovery re-enqueues a dead pod's rows, the dead and the live
  // rows are both counted and the trigger can briefly ask for more. That
  // over-ask is bounded by `dequeuedAfter` below and self-corrects on recovery.
  //
  // Reporting only the backlog is what made KEDA scale in a busy worker: a run
  // streams for minutes with nothing enqueued behind it, the trigger reads
  // `0/5 (avg)`, and the pod holding a live DBOS workflow is the one taken away
  // (prod 2026-09-04). The daemon can now reattach when that happens; this stops
  // it happening for a queue that is merely busy rather than backed up.
  //
  // Restricted to the queues we actually register — DBOS.listQueuedWorkflows
  // would happily query a made-up name and just return an empty list.
  //
  // How stale a PENDING row may be and still count as in flight. Comfortably
  // above `RUN_IDLE_TIMEOUT_MS` (10 min), the point at which Studio itself stops
  // believing a run is alive — so this never clips a real run's floor, it only
  // stops an unrecovered row from holding a replica up indefinitely.
  const IN_FLIGHT_STALENESS_MS = 30 * 60 * 1000;
  app.get(`${SYSTEM_PATHS.DBOS_QUEUE_DEPTH_PREFIX}:queueName`, async (c) => {
    const queueName = c.req.param("queueName");
    if (!DBOS_QUEUE_NAMES.has(queueName)) {
      return c.json({ error: `Unknown queue: ${queueName}` }, 404);
    }
    // `loadInput: false` on both: the rows are counted, never read, and a
    // hosted-harness workflow's input is the whole run request — deserializing
    // every one of them twice per KEDA poll to call `.length` on the array is
    // pure waste.
    const [enqueued, running] = await Promise.all([
      DBOS.listQueuedWorkflows({
        queueName,
        status: "ENQUEUED",
        loadInput: false,
        loadOutput: false,
      }),
      DBOS.listQueuedWorkflows({
        queueName,
        status: "PENDING",
        loadInput: false,
        loadOutput: false,
        // PENDING is not proof of a LIVE executor: a pod that was SIGKILLed
        // leaves its rows PENDING with `queue_name` intact until DBOS recovery
        // re-enqueues them, and a workflow that recovery never reaches stays
        // that way indefinitely. Unbounded, those rows would hold worker
        // replicas up forever. Bounded here to runs dequeued recently enough
        // to still be plausibly executing, so a stuck row ages out of the
        // floor instead of pinning capacity to it.
        dequeuedAfter: new Date(
          Date.now() - IN_FLIGHT_STALENESS_MS,
        ).toISOString(),
      }),
    ]);
    return c.json({
      queue_length: enqueued.length,
      in_flight: running.length,
    });
  });

  // ============================================================================
  // Public Configuration (no auth required)
  // ============================================================================
  app.route("/api/config", publicConfigRoutes);
  // OAuth client ID metadata document that MCP authorization servers fetch.
  app.route("/", createOAuthClientMetadataRoutes());

  // Report shell stays public so authentication can happen inline, while all
  // report data and scan operations behind this proxy require a user session.
  app.route("/api/_reports", reportsRoutes);

  // Stripe webhook (plan subscriptions): signature-authed, no session — the
  // caller is Stripe. Instance-level namespace, before the /api/:org catch-all.
  app.route("/api/_stripe", stripeWebhookRoutes);

  // GitHub App webhook (warm pools, PR cards, `github_pull_request`
  // starters): HMAC-authed, no session. Optional — 503 without
  // GITHUB_WEBHOOK_SECRET, and pools and cards refresh on their own schedule
  // regardless.
  app.route(
    "/api/_github",
    createGithubWebhookRoutes({
      taskBoard: () => projectorTaskBoard,
      contextFactory: () => automationContextFactory,
      automationEvents: () => automationEventDispatcher,
    }),
  );
  // Git provider OAuth callbacks: the state, not the URL, carries org+user.
  app.route("/api/_git", gitProviderCallbackRoutes);

  // Jira: the attachment grant route runs download through. It
  // authenticates by a signed token, not by session. Jira's webhook is the
  // native channel route's (`/api/_channels/native/jira/...`).
  app.route(
    "/api/_jira",
    createJiraAttachmentRoutes({
      db: database.db,
      encryptionKey: getSettings().encryptionKey,
    }),
  );

  // The native channel routes (mounted further down, as they need the
  // context) take requests from anyone: cap them per IP and per connection
  // here, before the StudioContext is built.
  app.use("/api/_channels/native/*", createNativeChannelRateLimit());

  // Auth-gated report page + domain-derived metadata. API-only/test apps safely
  // return 404 for the HTML shell when no built client directory is supplied.
  app.route("/report", createReportPagesRoutes(options.clientDir));
  app.route("/f", createFileLinkRoutes());
  app.route("/s", createShortLinkResolveRoutes(database.db));

  // ============================================================================
  // Better Auth Routes
  // ============================================================================

  // Auth routes (API key management via web UI)
  app.route("/api/auth/custom/mcp-consent", mcpConsentRoutes);
  // The userinfo path the removed mcp() plugin advertised.
  app.route("/api/auth/mcp/userinfo", mcpUserinfoRoutes);
  // Old /api/auth/mcp/* paths and request shapes onto the OAuth provider.
  app.route(
    "/",
    createMcpOAuthCompatRoutes(
      (request) => auth.handler(request),
      oauthClientAuthMethod,
    ),
  );
  // Discovery the removed mcp() plugin served under /api/auth.
  app.get("/api/auth/.well-known/oauth-authorization-server", (c) =>
    getHandleOAuthDiscoveryMetadata()(c.req.raw),
  );
  app.route("/api/auth/custom", authRoutes);

  // Only the Better Auth routes Studio uses (auth/served-routes.ts) get past
  // this. Keep it ahead of every handler that passes the request to the library.
  app.use("/api/auth/*", async (c, next) => {
    if (!isServedAuthRoute(c.req.raw, c.req.path)) return c.notFound();
    return next();
  });
  app.get("/api/auth/organization/list-invitations", fenceListInvitations);
  app.get(
    "/api/auth/organization/get-full-organization",
    serveFullOrganization,
  );

  // All Better Auth routes (OAuth, session management, etc.)
  app.all("/api/auth/*", async (c) => {
    return await auth.handler(c.req.raw);
  });

  // ============================================================================
  // OAuth Proxy Routes (for proxying OAuth to origin MCP servers)
  // MUST be defined BEFORE the wildcard OAuth routes below
  // ============================================================================

  // OAuth Protected-Resource discovery metadata — proxied from the origin MCP
  // server. The legacy server-URL shape (`/mcp/:id`) gets a deprecation log;
  // the resource-relative shape for the new `/api/:org/mcp/:id` family is
  // mounted via `createOrgScopedApi` below.
  const legacyWellKnownProtectedResource =
    createLegacyWellKnownProtectedResourceRoutes();
  // Scope the deprecation log to the two specific legacy paths this sub-app
  // owns, NOT `use("*", ...)`. Because this sub-app is mounted at `/`, a
  // wildcard middleware fires for every request to the root app — and the
  // suppression logic in `log-deprecated-route.ts` can't reliably tell
  // unrelated root-app handlers apart from this sub-app's handlers via
  // basePath alone. Pinning the middleware to the actual deprecated patterns
  // avoids the false-positive entirely.
  legacyWellKnownProtectedResource.use(
    "/.well-known/oauth-protected-resource/mcp/:connectionId",
    logDeprecatedRoute,
  );
  legacyWellKnownProtectedResource.use(
    "/mcp/:connectionId/.well-known/oauth-protected-resource",
    logDeprecatedRoute,
  );
  app.route("/", legacyWellKnownProtectedResource);

  // Well-known *prefix* discovery for the new org-scoped server URL shape.
  // RFC 9728 Format 2 anchors `/.well-known/oauth-protected-resource` at the
  // origin and appends the resource path, so the SDK probes
  // `/.well-known/oauth-protected-resource/api/:org/mcp/:connectionId` — that
  // path lives at the URL root, NOT under the `/api/:org` sub-app, and must
  // not be tagged as a deprecated route. The handler reads the org slug from
  // the path via `detectOrgSlugFromPath`.
  app.get(
    "/.well-known/oauth-protected-resource/api/:org/mcp/:connectionId",
    protectedResourceMetadataHandler,
  );
  app.get(
    "/.well-known/oauth-protected-resource/api/:org/mcp/board/:projectIds",
    boardResourceMetadataHandler,
  );

  // Auth-server metadata stays at the legacy global path indefinitely —
  // third-party OAuth providers may have this URL registered as a
  // redirect_uri base, so we don't migrate or log deprecation here.
  app.route("/", createWellKnownAuthServerRoutes());

  // OAuth endpoint proxy — legacy mount with deprecation log. The new
  // canonical mount lives under `/api/:org/oauth-proxy/...` (registered via
  // `createOrgScopedApi` below) and gets cross-org enforcement for free.
  app.use("/oauth-proxy/:connectionId/*", logDeprecatedRoute);
  app.all("/oauth-proxy/:connectionId/*", oauthProxyHandler);

  // Better-Auth-served Protected Resource Metadata for the gateway-style MCP
  // URL family. The handler is the same regardless of which path it's mounted
  // at (Better Auth derives the resource from `baseURL`), so the legacy and
  // new mounts share the same closure. Legacy mount gets the deprecation log.
  const betterAuthProtectedResourceHandler: MiddlewareHandler<
    Env
  > = async () => {
    const { options } = await auth.$context;
    return Response.json(mcpProtectedResourceMetadata(String(options.baseURL)));
  };
  app.use(
    "/mcp/:gateway?/:connectionId/.well-known/oauth-protected-resource/*",
    logDeprecatedRoute,
  );
  app.get(
    "/mcp/:gateway?/:connectionId/.well-known/oauth-protected-resource/*",
    betterAuthProtectedResourceHandler,
  );

  const authorizationServerHandler: MiddlewareHandler<Env> = async (c) => {
    const handleOAuthDiscoveryMetadata = getHandleOAuthDiscoveryMetadata();
    const res = await handleOAuthDiscoveryMetadata(c.req.raw);
    const data = await res.json();
    return Response.json(data, res);
  };

  // RFC 8414 mandates this exact path location, so it stays global per the
  // org-scoped-API plan (no `/api/:org/...` mount, no deprecation log).
  app.get(
    "/.well-known/oauth-authorization-server/*/:gateway?/:connectionId?",
    authorizationServerHandler,
  );
  // The issuer is Studio's origin, so clients look for its metadata at the
  // root (RFC 8414, OIDC Discovery).
  app.get(
    "/.well-known/oauth-authorization-server",
    authorizationServerHandler,
  );
  app.get("/.well-known/openid-configuration", async (c) => {
    const res = await getHandleOpenIdConfiguration()(c.req.raw);
    return Response.json(await res.json(), res);
  });

  // ============================================================================
  // StudioContext Injection Middleware
  // ============================================================================

  // Context factory only needs the Kysely instance, not the full StudioDatabase
  const memberRoleCache = createMemberRoleCache({ ttlMs: 2 * 60 * 1000 });
  const factory = await createStudioContextFactory({
    db: database.db,
    auth,
    encryption: {
      key: getSettings().encryptionKey,
    },
    observability: {
      tracer,
      meter,
    },
    modelListCache,
    providerKeyCache,
    memberRoleCache,
  });
  ContextFactory.set(factory);

  // Public skill sets: synced by a DBOS scheduled workflow (one pod per tick
  // instead of every pod racing its own loop). This only stashes deps — the
  // workflow no-ops when ORGFS_PUBLIC_SETS is unset.
  setPublicSetsSyncRuntime({ db: database.db, baseUrl: getPublicUrl() });

  // Per-org repo syncs: same DBOS-scheduled shape, work list from the DB.
  setOrgRepoSyncRuntime({ db: database.db });

  // Hourly auto-archive of settled Done cards, one org leg per candidate org.
  setTaskBoardArchiveSweepRuntime({ db: database.db });

  // Every minute: the channels hub's new rows into each channel connection.
  setChannelsHubForwarderRuntime({
    db: database.db,
    sourceDatabaseUrl: getSettings().channelsSourceDatabaseUrl,
  });

  // Daily: demo orgs' boards back to their capture.
  setDemoBoardResetRuntime({ db: database.db });

  // Every 5 minutes: each ingest-installed store's order flow vs its baseline.
  setOrderMonitorRuntime({ db: database.db });

  // Every 5 minutes: each analytics site's last hour of traffic vs its baseline.
  setTrafficMonitorRuntime({ db: database.db });

  // Every minute: new alerts, to the members who subscribed to the org's.
  setAlertEmailRuntime({ db: database.db });

  // Hourly: the paid tiers whose `subscription.deleted` never arrived.
  setSubscriptionSweepRuntime({ db: database.db });

  // Every 5 minutes: the Jira transitions the webhook may have missed.
  setJiraTriggerSweepRuntime({
    db: database.db,
    encryptionKey: getSettings().encryptionKey,
  });

  // Per Jira webhook delivery: the issue into its site's channel. The
  // backfill and the channel sweeps run on the same runtime.
  setJiraChannelRuntime({
    db: database.db,
    encryptionKey: getSettings().encryptionKey,
  });

  // Every 5 minutes: email what's still unread, then prune the 30-day window.
  setNotificationDigestRuntime({ db: database.db });

  // Hourly `merged` tagging of Done cards whose PRs landed.
  setTaskBoardMergedTagSweepRuntime({ db: database.db });

  // The review sweep's rate-limited GitHub reads.
  setTaskBoardGithubReadRuntime({ db: database.db });

  // ============================================================================
  // Automation Runtime — wire storage + streaming into the DBOS workflow
  // ============================================================================

  const automationsStorage = createAutomationsStorage(database.db);
  const triggerCallbackTokenStorage = new KyselyTriggerCallbackTokenStorage(
    database.db,
  );

  const automationContextFactory = createAutomationContextFactory({
    db: database.db,
  });
  // A turn of Dex's DM automation whose run failed for a passing reason runs
  // again until it is answered.
  setDmTurnRetryRuntime({
    db: database.db,
    systemDatabaseUrl: withSslmode(
      getSettings().databaseUrl,
      getSettings().databasePgSsl,
    ),
  });
  const dmAnswerer = createDmAnswerer({
    db: database.db,
    showTyping: showDmTyping(database.db),
    retryTurn: retryDmTurn,
  });
  // Stash deps for the DBOS workflow body. Safe to call before DBOS.launch():
  // it only writes a module-level pointer, no DBOS API calls.
  // The actual dispatch (and its dispatch-run deps) lives on the thread-gate
  // runtime now — automations invoke its shared `runDispatchSteps` body.
  // Once: the order ingest for VTEX connections that had their keys before saving installed it.
  setOrderIngestBackfillRuntime({
    db: database.db,
    contextFactory: automationContextFactory,
  });
  // Every minute: the channel follow-ups agents scheduled, now due.
  setChannelFollowUpsRuntime({
    db: database.db,
    contextFactory: automationContextFactory,
  });
  setAutomationRuntime({
    storage: automationsStorage,
    studioContextFactory: automationContextFactory,
    orgContextFactory: (organizationId) =>
      buildOrgContext(database.db, organizationId),
    systemDatabaseUrl: withSslmode(
      getSettings().databaseUrl,
      getSettings().databasePgSsl,
    ),
    channels: new ChannelsStorage(database.db),
  });

  // The per-thread gate starts the hosted run and lets the consume step write
  // terminal status. It no longer runs the agent loop itself, so it no longer
  // needs a `dispatchRunFn` or a status-poll cap. Wiring happens before
  // `DBOS.launch()` for the same reasons as automations.
  setThreadGateRuntime({
    systemDatabaseUrl: withSslmode(
      getSettings().databaseUrl,
      getSettings().databasePgSsl,
    ),
    studioContextFactory: automationContextFactory,
    deps: {
      runRegistry,
      cancelBroadcast,
      streamBuffer,
      sseHub,
    },
    // A turn of a founder's direct chat whose run failed before it started.
    onSetupFailed: (run) => dmAnswerer.onSetupFailed(run),
  });

  // Hosted (in-process) agent-loop runtime — the thread gate's
  // `dispatchRunAndWaitStep` now enqueues `hostedHarnessWorkflow` fire-and-forget
  // onto HOSTED_HARNESS_QUEUE instead of running inline. Wired here before
  // `DBOS.launch()` (it only sets a module-level pointer, no DBOS API calls),
  // mirroring the thread-gate runtime. The gate immediately proceeds to its
  // consume step, which writes terminal status for hosted runs.
  setHostedHarnessRuntime({
    dispatchRunFn: dispatchRunAndWait,
    studioContextFactory: automationContextFactory,
    deps: {
      runRegistry,
      cancelBroadcast,
      streamBuffer,
      sseHub,
    },
  });

  // Durable projector workflow runtime — the SOLE v2 DB writer (parts + title +
  // terminal status). Consumed by the consume-run-projection step which
  // reconstructs the run from file-backed JetStream and writes durably to the
  // database. Wired before `DBOS.launch()` for the same reason as
  // automations/thread-gate: it only sets a module-level pointer.
  const projectorThreadStorage = new SqlThreadStorage(database.db);
  const projectorTaskBoard = new TaskBoardStorage(database.db);
  // Reconciles Super Agent tasks parked In Review: links the PR a sandboxed
  // `claude-code` run opened (nothing else does — see review-sweeper.ts) and
  // hands off to the enabled reviewers. It has to be a timer rather than part of
  // the projector hook below, because the dispatch bottoms out in
  // `DBOS.startWorkflow`, which throws from inside a step.
  //
  // It dispatches billable reviewer runs for every org on a timer, so
  // TASK_BOARD_REVIEW_SWEEPER_ENABLED=false stops it without a code change.
  const taskBoardReviewSweeper = new TaskBoardReviewSweeper(
    projectorTaskBoard,
    automationContextFactory,
  );
  if (getSettings().taskBoardReviewSweeperEnabled) {
    taskBoardReviewSweeper.start();
    // Chained onto the decopilot cleanup (assigned above) so an HMR reload or
    // shutdown doesn't leave a second timer sweeping alongside the new one.
    const previousCleanup = currentDecopilotCleanup;
    currentDecopilotCleanup = async () => {
      await previousCleanup?.();
      taskBoardReviewSweeper.dispose();
    };
  }
  // Fires `board_column_transition` automation triggers when a card settles
  // in a column: every logged lane move is offered to the settle wait, and a
  // 5-minute sweep catches what it missed.
  setBoardTransitionRuntime({
    automations: automationsStorage,
    taskBoard: projectorTaskBoard,
    fire: enqueueAutomationFire,
    systemDatabaseUrl: withSslmode(
      getSettings().databaseUrl,
      getSettings().databasePgSsl,
    ),
    settleMs: getSettings().boardTransitionSettleSeconds * 1000,
  });
  setBoardMoveListener(onBoardMove);
  setProjectorWorkflowRuntime({
    getJetStream: () => natsProvider?.getJetStream() ?? null,
    getJetStreamManager: async () => {
      const nc = natsProvider?.getConnection();
      return nc ? await jetstreamManager(nc) : null;
    },
    messageParts: projectorThreadStorage.messageParts(),
    resolveRun: async (runId: string) => {
      const row = await database.db
        .selectFrom("threads")
        .select([
          "organization_id",
          "created_by",
          "message_storage_version",
          "status",
          "run_fence_token",
          "title",
        ])
        .where("id", "=", runId)
        .executeTakeFirst();
      return row
        ? {
            orgId: row.organization_id,
            createdBy: row.created_by,
            version: row.message_storage_version ?? 1,
            status: row.status,
            runFenceToken: row.run_fence_token,
            title: row.title ?? null,
          }
        : null;
    },
    completeRunIfNotCompleted: async (runId, orgId) => {
      const flipped = await projectorThreadStorage.completeRunIfNotCompleted(
        runId,
        orgId,
      );
      // Push the terminal status to the org SSE so the sidebar chip updates
      // live. Projected runs finalize here rather than through the live
      // reactor, so without this the chip stays "running" until a refetch. `flipped` is
      // null on a no-op (already terminal) → no double-publish.
      emitTerminalThreadStatus(sseHub, orgId, runId, flipped);
      if (flipped) {
        await advanceTasksToReviewOnThreadFinish(
          projectorTaskBoard,
          runId,
          orgId,
        );
        // The headless reviewer trigger used to be called here and could never
        // work: this callback runs inside a DBOS step, and the dispatch bottoms
        // out in `enqueueThreadRun` → `DBOS.startWorkflow`, which DBOS rejects
        // from a step (`DBOSInvalidWorkflowTransitionError`, code 21). The
        // per-reviewer catch swallowed it into a log line and released the
        // claim, so it retried and failed forever. `TaskBoardReviewSweeper`
        // owns it now — a boot-time timer, outside any workflow, where
        // `startWorkflow` is legal.
      }
      return flipped;
    },
    markRunRequiresAction: async (runId, orgId) => {
      const flipped = await projectorThreadStorage.requiresActionIfInProgress(
        runId,
        orgId,
      );
      emitTerminalThreadStatus(sseHub, orgId, runId, flipped);
      return flipped;
    },
    markRunFailed: async (runId, orgId, reason, kind) => {
      const flipped = await projectorThreadStorage.markRunFailed(
        runId,
        orgId,
        reason,
        kind,
      );
      emitTerminalThreadStatus(sseHub, orgId, runId, flipped);
      if (flipped) {
        await advanceTasksToReviewOnThreadFinish(
          projectorTaskBoard,
          runId,
          orgId,
        );
        // No reviewer trigger here either — see completeRunIfNotCompleted above
        // for why it cannot live in a step. `TaskBoardReviewSweeper` owns it.
      }
      return flipped;
    },
    clearSynthesizedError: async (runId, fenceToken) => {
      // Replace-with-empty = delete the synthesized error message a prior
      // interrupted attempt persisted for this fence (deterministic id).
      await projectorThreadStorage
        .messageParts()
        .replaceMessageParts(
          runId,
          synthesizedErrorMessageId(runId, fenceToken),
          [],
        );
    },
    persistTitle: (runId, orgId, title) =>
      projectorThreadStorage.update(runId, orgId, { title }),
    onTitleUpdated: async ({ runId, orgId, title }) => {
      const row = await projectorThreadStorage
        .get(runId, orgId)
        .catch(() => null);
      sseHub.emit(
        orgId,
        createDecopilotThreadStatusEvent(runId, row?.status ?? "in_progress", {
          title,
          virtualMcpId: row?.virtual_mcp_id ?? undefined,
          createdBy: row?.created_by,
          triggerId: row?.trigger_id,
          branch: row?.branch ?? null,
          harnessId: row?.harness_id ?? undefined,
          createdAt: row?.created_at,
          updatedAt: row?.updated_at,
        }),
      );
    },
    bumpProgress: async ({ runId, orgId }) => {
      await projectorThreadStorage.bumpProgress(runId, orgId);
    },
    recordCompleted: async ({ runId, orgId, distinctId, usage }) => {
      posthog.capture({
        distinctId,
        event: "chat_message_completed",
        groups: { organization: orgId },
        properties: {
          organization_id: orgId,
          thread_id: runId,
          transport: "projector",
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens,
        },
      });
    },
    recordFailed: async ({ runId, orgId, distinctId, reason, kind }) => {
      posthog.capture({
        distinctId,
        event: "chat_message_failed",
        groups: { organization: orgId },
        properties: {
          organization_id: orgId,
          thread_id: runId,
          transport: "projector",
          error_category: kind,
          error_message: reason,
        },
      });
    },
    // Cleanup is owned by the workflow's success path now (after the run is
    // projected + completed). The fence token is part of the runtime contract
    // but unused here — the stream subject is keyed by runId only.
    purgeRun: async (runId) => {
      streamBuffer.purge(runId);
    },
    // The messages POST's `notify`, told the run is still working until it
    // ends (a WhatsApp chat shows "typing…" from it); and a founder's direct
    // chat that Studio answers shows it too.
    onRunProgress: (() => {
      const notify = createRunProgressNotifier({
        db: database.db,
        vault: new CredentialVault(getSettings().encryptionKey),
      });
      return (run) => {
        notify(run);
        void dmAnswerer.onRunProgress(run);
      };
    })(),
    // ...and the answer of each turn the run goes on from, said now.
    onRunAnswer: (() => {
      const notify = createRunAnswerNotifier({
        db: database.db,
        vault: new CredentialVault(getSettings().encryptionKey),
      });
      // Who posted a message with `notify` hears of turns that ended only.
      return (run) => {
        if (!run.liveMessageId) notify(run);
      };
    })(),
    // The messages POST's `notify`, armed by the thread gate for this fence;
    // and a failed turn of a founder's direct chat runs again. A run that
    // ended well has read the instruction files its turn carried.
    onRunEnded: (() => {
      const notify = createRunEndNotifier({
        db: database.db,
        vault: new CredentialVault(getSettings().encryptionKey),
      });
      return async (run) => {
        if (run.turnId && run.status !== "failed") {
          await projectorThreadStorage
            .messageParts()
            .markInstructionsRead(run.runId, run.turnId)
            // The next turn carries the files again.
            .catch((err) =>
              console.error("[automations] read instructions not marked", err),
            );
        }
        await notify(run);
        await dmAnswerer.onRunEnded(run);
      };
    })(),
  });

  // Background-tool jobs reuse the same studio-context factory to rebuild the
  // org context + re-resolve models on whatever pod runs the job. Wired before
  // DBOS.launch() like the others (module-level pointer, no DBOS API calls).
  setBackgroundToolRuntime({
    studioContextFactory: automationContextFactory,
    systemDatabaseUrl: withSslmode(
      getSettings().databaseUrl,
      getSettings().databasePgSsl,
    ),
    // A backgrounded subtask publishes its live run to `decopilot.stream.<jobId>`
    // through this buffer (off the thread's own stream).
    streamBuffer,
  });

  // Must run before DBOS.launch() (which fires in index.ts after createApp).
  registerMonitoringRetentionWorkflow();
  registerPublicSetsSyncWorkflow();
  registerOrgRepoSyncWorkflow();
  registerTaskBoardArchiveSweepWorkflow();
  // Not scheduled at all without the hub: no idle run every minute.
  if (getSettings().channelsSourceDatabaseUrl) {
    registerChannelsHubForwarderWorkflow();
  }
  registerChannelFollowUpsWorkflow();
  registerDemoBoardResetWorkflow();
  registerOrderMonitorWorkflow();
  registerOrderIngestBackfillWorkflow();
  registerTrafficMonitorWorkflow();
  registerAlertEmailWorkflow();
  registerSubscriptionSweepWorkflow();
  registerJiraTriggerSweepWorkflow();
  registerJiraChannelSyncWorkflows();
  registerBoardTransitionWorkflows();
  registerChannelSegmentTurnWorkflow();
  registerChannelEventWorkflow();
  registerDmTurnRetryWorkflow();
  registerNotificationDigestWorkflow();
  registerTaskBoardMergedTagSweepWorkflow();
  registerTaskBoardGithubReadWorkflow();
  registerTokenRefreshWorkflow();
  registerSandboxCredentialPushWorkflow();
  setPlanEngineContextFactory(automationContextFactory);
  registerPlanUxDiagnosisWorkflow();

  const automationRunner: StudioContext["automationRunner"] = async (
    automationId,
    orgId,
    _userId,
  ) => {
    const automation = await automationsStorage.findById(automationId, orgId);
    if (!automation) throw new Error("Automation not found");
    return fireAutomationNow({
      automationId: automation.id,
      organizationId: automation.organization_id,
      triggerId: null,
    });
  };

  // ============================================================================
  // Automation Event Dispatcher — fires automations from trigger callbacks
  // ============================================================================

  const automationEventDispatcher = new AutomationEventDispatcher(
    automationsStorage,
    ({ automation, trigger, contextMessages, idempotencyKey }) =>
      enqueueAutomationFire(
        {
          automationId: automation.id,
          organizationId: automation.organization_id,
          triggerId: trigger.id,
          contextMessages,
        },
        { idempotencyKey },
      ),
  );
  setAlertOpenedDispatcher((alert) =>
    automationEventDispatcher.dispatchAlertOpened(alert),
  );
  // Message triggers: ingestion places matched messages in their
  // segments, and each segment's debounced turn delivers them to its thread.
  const channelSegments = new ChannelSegmentsStorage(database.db);
  const channelCredentials = new ChannelCredentialStorage(
    database.db,
    new CredentialVault(getSettings().encryptionKey),
  );
  setChannelEventRuntime({
    db: database.db,
    // A native webhook's `parse` step reads (and refreshes) the connection's
    // credential, and the `policy` step a provider's own policy lookups.
    credentials: channelCredentials,
    // A founder's first DM to the number gets them an org (`provision`).
    provisionAccount: (account) =>
      provisionChannelAccount(
        {
          db: database.db,
          authApi: authOrganizationApi,
          dm: {
            vault: new CredentialVault(getSettings().encryptionKey),
            issuer: { createApiKey: (input) => auth.api.createApiKey(input) },
          },
        },
        account,
      ),
  });
  setChannelSegmentTurnRuntime({
    segments: channelSegments,
    channels: new ChannelsStorage(database.db),
    automations: automationsStorage,
    studioContextFactory: automationContextFactory,
    dexId: () => dexUserId(database.db),
  });
  const channelsForShares = new ChannelsStorage(database.db);
  setChannelMessageDispatcher({
    automations: automationsStorage,
    segments: channelSegments,
    debounceTurn: debounceSegmentTurn,
    fire: enqueueAutomationFire,
    markOffered: (messages) => channelsForShares.markOffered(messages),
    policy: (messages) =>
      allowedMessages(
        { channels: channelsForShares, credentials: channelCredentials },
        messages,
      ),
    dexId: () => dexUserId(database.db),
    decideTaps: (messages) =>
      decideGrantTaps(database.db, messages, getSettings().baseUrl),
    transaction: (fn) =>
      database.db.transaction().execute((trx) =>
        fn({
          automations: createAutomationsStorage(trx),
          segments: new ChannelSegmentsStorage(trx),
        }),
      ),
    shares: (organizationId, conversations) =>
      eventShares(
        {
          channels: channelsForShares,
          listening: (virtuals) =>
            listeningConnections(automationsStorage, virtuals),
          context: () => buildOrgContext(database.db, organizationId),
        },
        organizationId,
        conversations,
      ),
  });

  // Orphan/crash recovery is owned by the external DBOS Conductor now: it
  // recovers a dead executor's PENDING workflows (incl. the thread-gate
  // workflows backing decopilot runs) onto a live executor. Studio no longer
  // runs its own boot sweep or pod-death recovery. The reaper (RunRegistry)
  // still force-fails runs with no progress as a zombie backstop.

  // NDJSON monitoring retention cleanup runs as a DBOS scheduled workflow
  // (see `initDbos` below). Kick off a single eager sweep at boot so a fresh
  // replica trims local files without waiting for the next schedule tick.
  const SIGNAL_DIRS = [getLogsDir(), getTracesDir(), getMetricsDir()];

  for (const dir of SIGNAL_DIRS) {
    cleanupOldMonitoringFiles(dir)
      .then(() => {})
      .catch((err) =>
        console.error("[monitoring] Retention cleanup failed:", err),
      );
  }

  // Expired API key cleanup. Not the api-key plugin's sweep: on Postgres it
  // deletes nothing (see auth/expired-api-keys.ts).
  const cleanupExpiredApiKeys = () =>
    deleteExpiredApiKeys(database.db)
      .then((deleted) => {
        if (deleted > 0) {
          console.log(`[auth] Deleted ${deleted} expired API keys`);
        }
      })
      .catch((err: unknown) =>
        console.error("[auth] Expired API key cleanup failed:", err),
      );

  cleanupExpiredApiKeys();
  setInterval(cleanupExpiredApiKeys, 60 * 60 * 1000).unref();

  // Inject StudioContext into requests
  // Skip auth routes, static files, health check, and metrics - they don't need StudioContext
  app.use("*", async (c, next) => {
    if (shouldSkipStudioContext(c.req.path)) {
      return next();
    }

    const timings = {
      measure: async <T>(name: string, cb: () => Promise<T>) => {
        startTime(c, name);
        try {
          return await cb();
        } finally {
          endTime(c, name);
        }
      },
    };

    const studioCtx = await ContextFactory.create(c.req.raw, { timings });
    studioCtx.automationRunner = automationRunner;
    c.set("studioContext", studioCtx);

    try {
      await next();
    } finally {
      // Fire-and-forget: await pending SWR revalidations with a timeout.
      // Keeps ctx (and its client pool) alive via closure while revalidations complete.
      // No pool disposal here: streamed responses still use the pool after next()
      // returns. Pooled clients close themselves once idle (see client-pool.ts).
      const revalidations = studioCtx.pendingRevalidations;
      if (revalidations.length > 0) {
        const REVALIDATION_TIMEOUT_MS = 30_000;
        void Promise.race([
          Promise.allSettled(revalidations),
          sleep(REVALIDATION_TIMEOUT_MS),
        ]).catch((err) =>
          console.error("[studio] revalidation cleanup error:", err),
        );
      }
    }
  });

  // Apply path-based org resolution to the pre-existing org-scoped routes
  // that aren't under createOrgScopedApi: decopilot, OpenAI compat, files.
  // These use ensureOrganization() to read ctx.organization, which would
  // otherwise be undefined now that the frontend no longer sends x-org-id
  // headers. We can't apply this globally to /api/:org/* because legacy
  // unscoped routes like /api/connections/:id/... also match that pattern
  // (where :org matches "connections" etc).
  app.use("/api/:org/decopilot/*", resolveOrgFromPath);
  app.use("/api/:org/v1/*", resolveOrgFromPath);
  app.use("/api/:org/files/*", resolveOrgFromPath);

  // ============================================================================
  // Server-side SSO Enforcement Middleware
  // ============================================================================
  // When an org has SSO enforcement enabled, block API requests from users
  // who haven't completed the SSO flow. Exempt paths: SSO routes themselves,
  // auth routes, and non-org-scoped endpoints.
  app.use("*", async (c, next) => {
    if (isSsoExemptPath(c.req.path)) {
      return next();
    }

    const ctx = c.get("studioContext") as StudioContext | undefined;
    if (!ctx?.organization?.id || !ctx?.auth?.user?.id) {
      return next();
    }

    const ssoConfig = await ctx.storage.orgSsoConfig.getByOrgId(
      ctx.organization.id,
    );
    if (!ssoConfig?.enforced) {
      return next();
    }

    const hasValidSession = await ctx.storage.orgSsoSessions.isValid(
      ctx.auth.user.id,
      ctx.organization.id,
    );
    if (!hasValidSession) {
      return c.json(
        { error: "SSO authentication required for this organization" },
        403,
      );
    }

    return next();
  });

  // Organization-level SSO routes (must be after context middleware).
  // Legacy mount at /api/org-sso with deprecation log; the new
  // /api/:org/org-sso mount is wired in a later task.
  const legacyOrgSso = new Hono<{
    Variables: { studioContext: StudioContext };
  }>();
  legacyOrgSso.use(
    "*",
    createLogDeprecatedRoute({ mountPath: "/api/org-sso" }),
  );
  legacyOrgSso.route("/", createSsoRoutes());
  app.route("/api/org-sso", legacyOrgSso);

  // Get all management tools (for OAuth consent UI)
  app.get("/api/tools/management", (c) => {
    return c.json({
      tools: MANAGEMENT_TOOLS,
      grouped: getToolsByCategory(),
    });
  });

  // ============================================================================
  // API Routes
  // ============================================================================

  // Measure MCP route group latency (wrap entire MCP request handling)
  app.use("/mcp/*", async (c, next) => {
    startTime(c, "mcp");
    try {
      return await next();
    } finally {
      endTime(c, "mcp");
    }
  });

  const mcpAuth: MiddlewareHandler<Env> = async (c, next) => {
    const studioContext = c.var.studioContext;
    // Require either user or API key authentication
    if (!studioContext.auth.user?.id && !studioContext.auth.apiKey?.id) {
      const url = new URL(c.req.url);
      // Behind a TLS-terminating reverse proxy (e.g. Caddy/nginx) the request
      // reaches us over http, so `url.origin` would advertise an http://
      // resource_metadata URL and OAuth-capable clients that require https
      // (e.g. Claude) reject it. Honor X-Forwarded-Proto so the advertised
      // URL matches the public scheme.
      const fwdProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
      const origin = fwdProto ? `${fwdProto}://${url.host}` : url.origin;
      return (c.res = new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer realm="mcp",resource_metadata="${origin}${url.pathname}/.well-known/oauth-protected-resource"`,
        },
      }));
    }
    return await next();
  };
  app.use("/mcp/:connectionId?", mcpAuth);
  app.use("/mcp/gateway/:virtualMcpId?", mcpAuth);
  app.use("/mcp/virtual-mcp/:virtualMcpId?", mcpAuth);
  app.use("/mcp/self", mcpAuth);

  // Local file storage MCP routes — mounted whenever DevObjectStorage is the
  // active object-storage backend (i.e. no S3 configured). Required so the
  // dev-assets pseudo-connection can satisfy the OBJECT_STORAGE binding.
  if (usesLocalObjectStorage()) {
    // Using require() for synchronous loading to ensure routes are registered
    // before any requests come in. Static imports in dev-only.ts allow knip tracking.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mountDevRoutes } = require("./routes/dev-only");
    mountDevRoutes(app, mcpAuth);
  }

  // Virtual MCP / Agent routes (must be before proxy to match /mcp/gateway and /mcp/virtual-mcp before /mcp/:connectionId)
  // /mcp/gateway/:virtualMcpId (backward compat) or /mcp/virtual-mcp/:virtualMcpId
  const legacyVirtualMcp = new Hono<Env>();
  legacyVirtualMcp.use("*", createLogDeprecatedRoute({ mountPath: "/mcp" }));
  legacyVirtualMcp.route("/", createVirtualMcpRoutes());
  app.route("/mcp", legacyVirtualMcp);

  // Self MCP routes (at /mcp/self) - exposes all management tools
  const legacySelf = new Hono<Env>();
  legacySelf.use("*", createLogDeprecatedRoute({ mountPath: "/mcp/self" }));
  legacySelf.route("/", createSelfRoutes());
  app.route("/mcp/self", legacySelf);

  // MCP Proxy routes (connection-specific)
  // Note: SELF MCP ({org}_self) is handled by proxy.ts with special case detection
  const legacyProxy = new Hono<Env>();
  legacyProxy.use("*", createLogDeprecatedRoute({ mountPath: "/mcp" }));
  legacyProxy.route("/", createProxyRoutes());
  app.route("/mcp", legacyProxy);

  // Measure LLM models route latency
  app.use("/api/:org/models/*", async (c, next) => {
    startTime(c, "llm_models");
    try {
      return await next();
    } finally {
      endTime(c, "llm_models");
    }
  });

  const decopilotRoutes = createDecopilotRoutes({
    cancelBroadcast,
    streamBuffer,
    runRegistry,
  });
  app.route("/api", decopilotRoutes);

  // Stable file redirect endpoint; org resolution for this path is already registered above with decopilot/v1.
  app.route("/api", filesRoutes);

  // Thread outputs (model-shared files surfaced as download chips in the chat)
  // Legacy mount at /api/* with deprecation log; the new /api/:org/* mount
  // is wired in a later task.
  const legacyThreadOutputsRoutes = new Hono<{
    Variables: { studioContext: StudioContext };
  }>();
  legacyThreadOutputsRoutes.use(
    "*",
    createLogDeprecatedRoute({ mountPath: "/api" }),
  );
  legacyThreadOutputsRoutes.route("/", createThreadOutputsRoutes());
  app.route("/api", legacyThreadOutputsRoutes);

  // OpenAI-compatible LLM API routes
  app.route("/api", openaiCompatRoutes);

  // Trigger callback endpoint (external MCPs → Studio automations).
  // Legacy mount at /api/trigger-callback with deprecation log; the new
  // /api/:org/trigger-callback mount is wired in a later task.
  const legacyTriggerCallback = new Hono<{
    Variables: { studioContext: StudioContext };
  }>();
  legacyTriggerCallback.use(
    "*",
    createLogDeprecatedRoute({ mountPath: "/api" }),
  );
  legacyTriggerCallback.route(
    "/",
    createTriggerCallbackRoutes({
      tokenStorage: triggerCallbackTokenStorage,
      automationEventDispatcher,
    }),
  );
  app.route("/api", legacyTriggerCallback);

  // KV store — org-scoped only. The legacy unscoped mount at /api/kv/:key was
  // removed because it lacked resolveOrgFromPath middleware, allowing multi-org
  // users to read/write KV data from an unintended org (non-deterministic org
  // resolution via .executeTakeFirst() without ORDER BY). All callers must use
  // the org-scoped route: /api/:org/kv/:key.
  const kvStorage = new KyselyKVStorage(database.db);

  // Downstream token management routes
  // Legacy mount at /api/* with deprecation log; the new /api/:org/* mount
  // is wired in a later task.
  const legacyDownstreamTokenRoutes = new Hono<{
    Variables: { studioContext: StudioContext };
  }>();
  legacyDownstreamTokenRoutes.use(
    "*",
    createLogDeprecatedRoute({ mountPath: "/api" }),
  );
  legacyDownstreamTokenRoutes.route("/", createDownstreamTokenRoutes());
  app.route("/api", legacyDownstreamTokenRoutes);

  // Deco.cx sites list (requires studioContext / auth)
  // /profile is user-scoped (no org), stays mounted permanently — no
  // deprecation log.
  app.route("/api/deco-sites", createDecoSitesUserRoutes());

  // Org-scoped deco-sites routes (GET /, POST /connection). Currently mounted
  // at /api/deco-sites with a deprecation log; the new /api/:org/deco-sites
  // mount is wired in a later task.
  const legacyDecoSitesOrg = new Hono<{
    Variables: { studioContext: StudioContext };
  }>();
  legacyDecoSitesOrg.use(
    "*",
    createLogDeprecatedRoute({ mountPath: "/api/deco-sites" }),
  );
  legacyDecoSitesOrg.route("/", createDecoSitesOrgRoutes());
  app.route("/api/deco-sites", legacyDecoSitesOrg);

  // Deployment admin dashboard. Static segment — must register before the
  // `:org` catch-all below, so that
  // registration order is the real no-collision guarantee: ORGANIZATION_CREATE
  // rejects slugs outside `^[a-z0-9-]+$`, but the raw better-auth
  // organization/create endpoint enforces no charset, so an `_admin`-slugged
  // org CAN exist — mounting first means such an org gets shadowed, never the
  // admin surface. The `_` prefix just keeps well-behaved slugs from ever
  // wanting the name (a bare `admin` is a legal, live slug).
  app.route(ADMIN_API_PREFIX, createAdminRoutes());

  // Cross-org site ownership lookup for the organization-notices service.
  // Registered before the /api/:org catch-all under a static prefix.
  app.route(
    ORGANIZATION_NOTICES_API_PREFIX,
    createOrganizationNoticeSiteResolutionRoutes(),
  );

  // Storefront "." shortcut: resolve (site, domain) → editor. Instance-level (org from org_sites), so it must win over `:org` below.
  app.route("/api/_editor-resolve", createEditorResolveRoutes());

  // The hosted CMS on R2 (drafts, save, publish, releases, schema, site
  // tokens): /api/cms/:site/*. Instance-level (the site's org comes from
  // org_sites, whose key is the slug), so it must win over `:org` below.
  app.route("/api/cms", createCmsRoutes());

  // User-scoped, cross-organization reads (project search). Instance-level for
  // the same reason as the two above: `/api/:org` would bind the request to one
  // tenant, which is exactly what these routes must not do.
  app.route(ME_API_PREFIX, createMeRoutes());

  // First-party app tokens and their public key (Studio as the identity
  // provider of the deco Editor). Instance-level, as `/_me` above: the org is
  // in the body, and `_apps` never collides with an org slug.
  app.route(APPS_API_PREFIX, createAppRoutes());

  // Per-user filesystems (avatars today). Instance-level for the same reason
  // as the routes above, plus one of its own: published files here serve
  // without a session, which no `/api/:org` route may do.
  app.route(USER_FS_API_PREFIX, createUserFsRoutes());

  // Channel ingestion by the connection's own token, which names the org.
  // Instance-level because the worker holds nothing else; registered before
  // the `:org` catch-all, so it wins over an org whose slug is `channels`.
  app.route("/api/channels/ingest", createChannelIngestRoutes());

  // A native channel source's webhook deliveries, verified by its provider
  // against the connection's credential, which names the org. Needs the
  // context, so it is mounted here rather than with the other intakes.
  app.route("/api/_channels", createNativeChannelWebhookRoutes());
  // Where deco.chat sends a `chat` channel's reader back after signing in.
  app.route(
    "/api/_channels/native/chat/oauth",
    createChatReaderCallbackRoutes(),
  );

  // Provisioning a channel account that has no user: the org doesn't exist
  // yet, so it can't sit under `/api/:org`. Registered before the catch-all,
  // so it wins over an org whose slug is `internal`. `channelEvent` also
  // provisions, on a founder's first DM.
  app.route(
    "/api/internal/channel-accounts",
    createChannelAccountProvisionRoutes(authOrganizationApi, {
      createApiKey: (input) => auth.api.createApiKey(input),
    }),
  );

  // New canonical org-scoped API surface — all routes that depend on org context
  // live here. Old routes still work (with deprecation logs) until the cleanup
  // PR removes them after the deprecation window.
  const voiceSettings = getSettings();
  const speechAdapter = voiceSettings.elevenlabsApiKey
    ? new ElevenLabsSpeechAdapter({
        apiKey: voiceSettings.elevenlabsApiKey,
        model: voiceSettings.elevenlabsVoiceModel,
        conversationModel: voiceSettings.elevenlabsConversationModel,
        voiceId: voiceSettings.elevenlabsVoiceId,
      })
    : null;
  const conversationAdapters = {
    openai: voiceSettings.openaiLiveApiKey
      ? new OpenAIConversationAdapter({
          apiKey: voiceSettings.openaiLiveApiKey,
          voice: voiceSettings.openaiLiveVoice,
        })
      : null,
    elevenlabs: speechAdapter
      ? new ElevenLabsConversationAdapter(
          speechAdapter,
          () => natsProvider?.getConnection() ?? null,
        )
      : null,
  };
  const voiceSessions = new VoiceSessions({
    adapter: speechAdapter,
    conversationAdapters,
    defaults: voiceSettings,
    secret: resolveVoiceSigningSecret(voiceSettings),
    getConnection: () => natsProvider?.getConnection() ?? null,
  });
  const orgScopedApi = createOrgScopedApi({
    voiceSessions,
    kvStorage,
    runRegistry,
    streamBuffer,
    sseHub,
    cancelBroadcast,
    tokenStorage: triggerCallbackTokenStorage,
    automationEventDispatcher,
    mountDevAssets: usesLocalObjectStorage(),
    mcpAuth,
    oauthProxyHandler,
    watchHandler,
    betterAuthProtectedResourceHandler,
    getNatsConnection: () => natsProvider?.getConnection() ?? null,
  });
  app.route("/api/:org", orgScopedApi);

  // ============================================================================
  // 404 Handler
  // ============================================================================

  app.notFound((c) => {
    return c.json({ error: "Not Found", path: c.req.path }, 404);
  });

  // ============================================================================
  // Error Handler
  // ============================================================================

  app.onError(handleApiError);

  const markShuttingDown = () => {
    isShuttingDown = true;
    stopChannelEventRetries();
  };

  const shutdown = async () => {
    console.log("[shutdown] Stopping workers...");

    // Phase 1: Stop all workers/consumers in parallel (independent of each other)
    await Promise.allSettled([
      sseHub.stop(),
      currentDecopilotCleanup
        ? Promise.resolve(currentDecopilotCleanup()).finally(() => {
            currentDecopilotCleanup = null;
          })
        : Promise.resolve(),
    ]);

    // Phase 3: Drain NATS (after all consumers stopped)
    if (natsProvider) {
      await natsProvider
        .drain()
        .catch((err: unknown) =>
          console.error("[shutdown] NATS drain error:", err),
        );
    }

    // Phase 4: Flush telemetry
    console.log("[shutdown] Flushing telemetry...");
    await flushMonitoringData().catch((err: unknown) =>
      console.error("[shutdown] Telemetry flush error:", err),
    );

    // Phase 5: Close database (last — other steps may need DB)
    console.log("[shutdown] Closing database...");
    await closeDatabase(database).catch((err: unknown) =>
      console.error("[shutdown] Database close error:", err),
    );

    console.log("[shutdown] Cleanup complete.");
  };

  /**
   * Post-launch DBOS setup. Must run AFTER `DBOS.launch()` because
   * `registerQueue` and `listSchedules` both `ensureDBOSIsLaunched()`.
   * Idempotent: re-registering the queues on a redeploy is a no-op when the
   * persisted row already matches; the reconciler only creates/deletes diffs.
   *
   * The two static schedules (`monitoring-ndjson-retention`, `automations-gc`)
   * are registered statically at module load via `DBOS.registerScheduled`
   * — they don't need any setup here.
   */
  const initDbos = async () => {
    // First: a run recovered at boot can already need a token refreshed.
    setGrantRefreshStarter(await createGrantRefreshStarter(database.pool));
    await DBOS.registerQueue(OAUTH_REFRESH_QUEUE);
    // Automation fires run on ONE partitioned queue, partitioned by orgId.
    // Per-partition concurrency gives each org its own fairness cap (a
    // saturated org blocks only its own partition), while a single queue
    // means one dequeue-polling loop per replica instead of one per org —
    // and DBOS only polls partitions with ENQUEUED work, so idle poll cost
    // is flat regardless of org count.
    await DBOS.registerQueue(AUTOMATIONS_QUEUE, {
      partitionQueue: true,
      concurrency: AUTOMATIONS_PARTITION_CONCURRENCY,
      minPollingIntervalMs: AUTOMATIONS_POLL_INTERVAL_MS,
    });
    // Per-thread agent-run gate. Partition key = threadId, concurrency=1,
    // so messages on the same thread serialize behind the active run while
    // different threads progress in parallel. Used by user-message POSTs
    // (Phase 3) and automation fires (Phase 5).
    await DBOS.registerQueue(THREAD_GATE_QUEUE, {
      partitionQueue: true,
      concurrency: THREAD_GATE_PARTITION_CONCURRENCY,
      // Let an enqueue state its class (`enqueueOptions.priority`, lower first
      // — see dispatch-queue/run-priority.ts). Scoped honestly: partitions are
      // per-thread with concurrency 1, so this orders MESSAGES QUEUED ON THE
      // SAME THREAD, not one thread against another. Cross-run ordering is the
      // hosted-harness queues below, unpartitioned, order threads against each other.
      priorityEnabled: true,
    });
    // Unpartitioned + per-pod cap at dequeue — see the queue-name doc comments.
    await DBOS.registerQueue(HOSTED_HARNESS_QUEUE, {
      workerConcurrency: getSettings().decopilotMaxConcurrentHostedRuns,
      priorityEnabled: true,
    });
    await DBOS.registerQueue(HOSTED_HARNESS_SANDBOXED_QUEUE, {
      workerConcurrency: getSettings().sandboxMaxConcurrentHostedRuns,
      priorityEnabled: true,
    });
    // Slow backgroundable built-ins (generate_image) run here, partitioned by
    // orgId for per-org fairness. The reaction turn hops to the thread-gate.
    await DBOS.registerQueue(BACKGROUND_TOOLS_QUEUE, {
      partitionQueue: true,
      concurrency: BACKGROUND_TOOLS_PARTITION_CONCURRENCY,
    });
    // The board's review sweep reads PR state through here. `rateLimit` is
    // enforced in the system DB, so it is a cap on ALL replicas together —
    // the one thing an in-process token bucket could never be.
    await DBOS.registerQueue(GITHUB_READS_QUEUE, GITHUB_READS_QUEUE_PARAMS);
    await DBOS.registerQueue(BOARD_TRANSITIONS_QUEUE);
    // One turn per channel segment at a time; none waits on another segment.
    // Partitioned by segment, not by org: an org partition would let two
    // turns of one segment deliver at once. What one org can put here is
    // bounded before the enqueue instead: no new segment or turn past its
    // hourly caps (`storage/channel-segments.ts`).
    await DBOS.registerQueue(CHANNEL_SEGMENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    // A worker's batch is enqueued here before the route answers
    // (`channel-event-workflow.ts`), partitioned by connection: a connection
    // whose runs wait out failures holds only its own 4 slots. In dbos-sdk
    // 4.21.6 both caps count per partition, so no queue setting bounds a
    // pod's runs across connections; each store waits for a client of the
    // database pool (DATABASE_POOL_MAX), as the in-request ingest did.
    await DBOS.registerQueue(CHANNEL_EVENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 4,
    });
    // A native delivery about one item at its source (a Jira issue): one
    // run per item at a time, so an older read never lands last.
    await DBOS.registerQueue(CHANNEL_EVENTS_SERIAL_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    // A failed DM turn's re-runs: each waits out its backoff asleep.
    await DBOS.registerQueue(DM_TURN_RETRIES_QUEUE);
    setChannelEventStarter(startChannelEvent);
    // What a dead process left (a debouncer holding its segment, messages
    // placed but not debounced) goes now, not at the sweep's next run.
    void sweepChannelSegments({ atBoot: true }).catch((err) =>
      console.error("[automations] channel segment sweep failed", err),
    );
    // One board backfill per Jira site at a time: they share its rate limit.
    await DBOS.registerQueue(JIRA_BACKFILL_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    // The forecasting service runs one forecast per pod, on at most two pods.
    await DBOS.registerQueue(ORDER_FORECAST_QUEUE, { concurrency: 2 });
    await reconcileAutomationSchedules(automationsStorage);

    // One-time cleanup of the retired per-automation/global gate queues.
    // Fires now run on the partitioned queue, so these rows are orphaned;
    // deleteQueue is a no-op once they're gone. Stale gate workflows still
    // ENQUEUED from a previous version are cancelled by the reconciler.
    await Promise.allSettled(
      ["automations-gate", "automations-global"].map((q) =>
        DBOS.deleteQueue(q),
      ),
    );
    // MIGRATION: drop the retired per-org `automations-org-<orgId>` queue rows
    // (empty ones only) so DBOS stops launching a dequeue loop for each. Runs
    // every boot; idempotent. Remove once prod shows zero such rows.
    await cleanupOrphanedOrgQueues(database.pool);

    // Fire-and-forget backfill of studio pack agents for every org. Safe
    // to skip awaiting — the workflow IDs are deterministic per-org, so
    // replicas/workers all enqueueing in parallel collapse via OAOO.
    backfillStudioPackForAllOrgs().catch((err) => {
      console.error("[studio-pack-backfill] failed:", err);
    });

    // Seeds the built-in automations an org lacks. One set-based statement
    // per built-in, a no-op once every org has them; replicas booting
    // together collapse on the unique key.
    ensureBuiltinAutomations(database.db).catch((err) => {
      console.error("[automations] built-in seed failed:", err);
    });

    // Fire-and-forget immediate public-sets sync (hour-bucketed workflow ID,
    // so parallel-booting replicas collapse via OAOO).
    kickPublicSetsBootSync().catch((err) => {
      console.error("[org-fs] public-sets boot sync kick failed:", err);
    });

    // Fixed workflow id: runs once, whichever replica boots first.
    kickOrderIngestBackfill().catch((err) => {
      console.error("[order-ingest] backfill kick failed:", err);
    });
  };

  return Object.assign(app, { markShuttingDown, shutdown, initDbos });
}
