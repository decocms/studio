/**
 * Resolve environment variables into validated application settings.
 *
 * Pure function — no side effects, no process.env mutations.
 */

import { homedir } from "os";
import { z } from "zod";
import {
  CHANNEL_WORKER_SOURCES,
  type ChannelWorker,
  type ChannelWorkerSource,
  type DispatchRole,
  type Settings,
} from "./types";
import { parseMcpAppUrlOrigins } from "@decocms/shared/mcp-apps/app-url";
import { PLP_APP, PRODUCT_MATCH_APP } from "@decocms/shared/app-catalog";

const DISPATCH_ROLES = new Set<DispatchRole>(["all", "worker", "api"]);

/** Normalize `STUDIO_DISPATCH_ROLE`; anything unknown coerces to safe "all". */
function resolveDispatchRole(raw: string | undefined): DispatchRole {
  const role = (raw ?? "").trim();
  return DISPATCH_ROLES.has(role as DispatchRole)
    ? (role as DispatchRole)
    : "all";
}

const NODE_ENVS = new Set<Settings["nodeEnv"]>([
  "production",
  "development",
  "test",
]);

/**
 * Normalize `NODE_ENV`; anything unknown coerces to safe "development" rather
 * than silently flowing an unvalidated string into `nodeEnv === "production"`
 * checks that gate production-only behavior (e.g. sandbox `isProduction`).
 */
function resolveNodeEnv(raw: string | undefined): Settings["nodeEnv"] {
  const value = (raw ?? "").trim();
  return NODE_ENVS.has(value as Settings["nodeEnv"])
    ? (value as Settings["nodeEnv"])
    : "development";
}

// The shutdown drain only exists to outlast NLB ip-target deregistration of the
// frontdoor HTTP listener. "worker" pods aren't frontdoor targets (no
// `decocms.com/frontdoor` label), so draining just steals the grace budget
// DBOS.shutdown() needs to drain in-flight runs — skip it. `SHUTDOWN_DRAIN_MS`
// overrides either way.
export function resolveShutdownDrainMs(
  role: DispatchRole,
  forceExitMs: number,
  envOverride: string | undefined,
): number {
  const fallback = role === "worker" ? 0 : Math.floor(forceExitMs * 0.6);
  if (envOverride === undefined || envOverride === "") return fallback;
  // A malformed override must fall back to the computed default rather than
  // silently becoming 0 (NaN/negative both collapse to a 0ms sleep) — that
  // would skip the drain this function exists for and reintroduce the CF 520s
  // described above.
  const value = Number(envOverride);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function toBool(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

function toPositiveIntegerOrUndefined(
  name: string,
  value: string | undefined,
  max?: number,
): number | undefined {
  if (value === undefined || value === "") return undefined;

  const numberValue = Number(value);
  if (!Number.isSafeInteger(numberValue) || numberValue <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  if (max !== undefined && numberValue > max) {
    throw new Error(`${name} must be at most ${max}`);
  }
  return numberValue;
}

function toPositiveIntegerOrDefault(
  name: string,
  value: string | undefined,
  defaultValue: number,
  max?: number,
): number {
  return toPositiveIntegerOrUndefined(name, value, max) ?? defaultValue;
}

/** Like `toPositiveIntegerOrDefault`, but 0 is a valid value (e.g. a fee a
 *  self-hosted deployment wants to disable outright). */
/**
 * `price_abc=pro,price_def=ultra` → `{price_abc: 'pro', price_def: 'ultra'}`.
 *
 * Malformed entries are dropped with a warning rather than throwing: this map
 * decides what a payment BUYS, and a deployment must not fail to boot over one
 * bad pair — but it must also not silently grant the wrong tier, so anything
 * unparseable is left out and an unmapped price grants nothing.
 */
function parsePlanPriceIds(value: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const priceId = eq > 0 ? trimmed.slice(0, eq).trim() : "";
    const planId = eq > 0 ? trimmed.slice(eq + 1).trim() : "";
    if (!priceId || !planId) {
      console.warn(
        `STRIPE_PLAN_PRICE_IDS: ignoring unparseable entry "${trimmed}" — expected price_xxx=planId`,
      );
      continue;
    }
    map[priceId] = planId;
  }
  return map;
}

/**
 * `host=origin,host2=origin2` → `{host: 'origin', ...}`. Malformed entries are
 * dropped with a warning so one bad pair can't stop the process from booting.
 */
function parseHostOriginMap(value: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const host = eq > 0 ? trimmed.slice(0, eq).trim() : "";
    const origin = eq > 0 ? trimmed.slice(eq + 1).trim() : "";
    if (!host || !origin) {
      console.warn(
        `MCP_INTERNAL_HOST_MAP: ignoring unparseable entry "${trimmed}" — expected host=origin`,
      );
      continue;
    }
    map[host] = origin;
  }
  return map;
}

const WorkerUrlSchema = z.url({ protocol: /^https$/ });

/**
 * Each source's worker from CHANNELS_WORKER_<SOURCE>_URL and
 * CHANNELS_WORKER_<SOURCE>_TOKEN. A source with only one of the two, or a
 * URL that isn't https, is left off with a warning: an optional feature must
 * not stop the process from booting, and the other sources still work.
 */
function parseChannelWorkers(
  envVars: Record<string, string | undefined>,
): Partial<Record<ChannelWorkerSource, ChannelWorker>> {
  const workers: Partial<Record<ChannelWorkerSource, ChannelWorker>> = {};
  for (const source of CHANNEL_WORKER_SOURCES) {
    const prefix = `CHANNELS_WORKER_${source.toUpperCase()}`;
    const url = envVars[`${prefix}_URL`] || undefined;
    const token = envVars[`${prefix}_TOKEN`] || undefined;
    if (!url && !token) continue;
    if (!url || !token) {
      console.warn(
        `${prefix}: ignored, needs both ${prefix}_URL and ${prefix}_TOKEN`,
      );
      continue;
    }
    if (!WorkerUrlSchema.safeParse(url).success) {
      console.warn(`${prefix}_URL: ignored, expected an https URL`);
      continue;
    }
    workers[source] = { url, token };
  }
  return workers;
}

function toNonNegativeIntegerOrDefault(
  name: string,
  value: string | undefined,
  defaultValue: number,
  max?: number,
): number {
  if (value === undefined || value === "") return defaultValue;

  const numberValue = Number(value);
  if (!Number.isSafeInteger(numberValue) || numberValue < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  if (max !== undefined && numberValue > max) {
    throw new Error(`${name} must be at most ${max}`);
  }
  return numberValue;
}

/** Tri-state flag: unset/empty → `fallback`, otherwise parse as boolean. */
function toBoolWithDefault(
  value: string | undefined,
  fallback: boolean,
): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
}

/**
 * Whether S3 access should force path-style addressing. Unset/empty defaults
 * to path-style (needed by custom S3-compatible stores like MinIO/Ceph); real
 * AWS S3 (virtual-hosted-style) must set S3_FORCE_PATH_STYLE=false.
 */
function resolveS3ForcePathStyle(raw: string | undefined): boolean {
  return raw === undefined || raw === "" || raw === "true" || raw === "1";
}

/**
 * Resolve a "new name first, legacy alias second" env var pair. Uses `||`
 * (not `??`) so an env var explicitly set to "" — common when a deployment
 * template renders an unset value as an empty string rather than omitting the
 * key — falls through to the legacy alias instead of silently winning as "".
 */
function resolveAliasedEnv(
  value: string | undefined,
  legacyValue: string | undefined,
): string | undefined {
  return value || legacyValue;
}

export function resolveConfig(
  envVars: Record<string, string | undefined>,
): Settings {
  const dataDir =
    envVars.DATA_DIR || envVars.DECOCMS_HOME || `${homedir()}/deco`;
  const nodeEnv = resolveNodeEnv(envVars.NODE_ENV);

  const voiceProvider =
    envVars.VOICE_CONVERSATION_PROVIDER?.trim() || "elevenlabs";

  const settings: Settings = {
    // Core
    nodeEnv,
    // Capped at 65535: TCP ports don't exist above that, and an out-of-range
    // value would otherwise pass validation here and only fail confusingly
    // once the HTTP server tries to bind it.
    port: toPositiveIntegerOrDefault("PORT", envVars.PORT, 3000, 65535),
    baseUrl: envVars.BASE_URL,
    publicUrl: resolveAliasedEnv(
      envVars.STUDIO_PUBLIC_URL,
      envVars.MESH_PUBLIC_URL,
    ),
    dataDir,
    voiceConversationProvider:
      voiceProvider === "elevenlabs" || voiceProvider === "openai"
        ? voiceProvider
        : null,
    openaiLiveApiKey: envVars.OPENAI_LIVE_API_KEY,
    openaiLiveModel: envVars.OPENAI_LIVE_MODEL?.trim() || "gpt-live-1",
    openaiLiveVoice: envVars.OPENAI_LIVE_VOICE?.trim() || "marin",
    elevenlabsApiKey: envVars.ELEVENLABS_API_KEY,
    elevenlabsVoiceId: envVars.ELEVENLABS_VOICE_ID || "JBFqnCBsd6RMkjVDRZzb",
    elevenlabsVoiceModel: envVars.ELEVENLABS_VOICE_MODEL || "eleven_v4_turbo",
    elevenlabsConversationModel:
      envVars.ELEVENLABS_CONVERSATION_MODEL?.trim() || "gemini-2.5-flash",

    // Database
    databaseUrl:
      envVars.DATABASE_URL ||
      "postgresql://postgres:postgres@localhost:5432/postgres",
    databasePgSsl: toBool(envVars.DATABASE_PG_SSL),
    databasePoolMax: toPositiveIntegerOrDefault(
      "DATABASE_POOL_MAX",
      envVars.DATABASE_POOL_MAX,
      5,
    ),
    dbosPoolSize: toPositiveIntegerOrDefault(
      "DBOS_POOL_SIZE",
      envVars.DBOS_POOL_SIZE,
      5,
    ),

    // Auth & Secrets
    betterAuthSecret: envVars.BETTER_AUTH_SECRET || "",
    encryptionKey: envVars.ENCRYPTION_KEY || "",
    studioJwtSecret: resolveAliasedEnv(
      envVars.STUDIO_JWT_SECRET,
      envVars.MESH_JWT_SECRET,
    ),
    localMode: toBool(envVars.DECOCMS_LOCAL_MODE),
    disableRateLimit: toBool(envVars.DISABLE_RATE_LIMIT),
    jiraAllowLocalSiteUrl: toBool(envVars.JIRA_ALLOW_LOCAL_SITE_URL),
    codexUsageUrl:
      envVars.CODEX_USAGE_URL || "https://chatgpt.com/backend-api/wham/usage",
    claudeUsageUrl:
      envVars.CLAUDE_USAGE_URL || "https://api.anthropic.com/api/oauth/usage",
    jiraSettleSeconds: toPositiveIntegerOrDefault(
      "JIRA_SETTLE_SECONDS",
      envVars.JIRA_SETTLE_SECONDS,
      20,
      3600,
    ),
    studioProvisionSecretKey: envVars.STUDIO_PROVISION_SECRET_KEY,
    deploymentAdminEmails: (envVars.DEPLOYMENT_ADMIN_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    taskBoardAdminOrgIds: (envVars.STUDIO_ADMIN_ORG_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    feedbackOrgId: envVars.STUDIO_FEEDBACK_ORG_ID?.trim() || undefined,
    feedbackProjectId: envVars.STUDIO_FEEDBACK_PROJECT_ID?.trim() || undefined,
    deploymentAdminToken: envVars.DEPLOYMENT_ADMIN_TOKEN || undefined,

    // Observability
    clickhouseUrl: envVars.CLICKHOUSE_URL,
    clickhouseMaxMemoryUsage: toPositiveIntegerOrUndefined(
      "CLICKHOUSE_MAX_MEMORY_USAGE",
      envVars.CLICKHOUSE_MAX_MEMORY_USAGE,
    ),
    monitoringOtlpEndpoint: envVars.MONITORING_OTLP_ENDPOINT,
    otelServiceName: envVars.OTEL_SERVICE_NAME || "studio",

    // NATS connectivity
    natsUrls: (envVars.NATS_URL || "nats://localhost:4222")
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    natsCredsPath: envVars.NATS_CREDS,
    natsUser: envVars.NATS_USER || undefined,
    natsPassword: envVars.NATS_PASSWORD || undefined,

    // Config files
    configPath: envVars.CONFIG_PATH || "./config.json",

    // AI Gateway
    aiGatewayEnabled: toBool(envVars.DECO_AI_GATEWAY_ENABLED),
    aiGatewayUrl: envVars.DECO_AI_GATEWAY_URL || "https://ai-site.deco.site",
    aiGatewayAdminToken: envVars.DECO_AI_GATEWAY_ADMIN_TOKEN,
    stripeWebhookSecret: envVars.STRIPE_WEBHOOK_SECRET,
    stripeSecretKey: envVars.STRIPE_SECRET_KEY,
    stripeOrgPriceId: envVars.STRIPE_ORG_PRICE_ID,
    stripePlanPriceIds: parsePlanPriceIds(envVars.STRIPE_PLAN_PRICE_IDS),
    stripePortalConfigurationId: envVars.STRIPE_PORTAL_CONFIGURATION_ID,
    stripeTopupProductId: envVars.STRIPE_TOPUP_PRODUCT_ID,
    // Capped at 100: above that is a fat-fingered misconfig ("150" for "15")
    // that would silently more-than-double every top-up charge. 0 is valid —
    // a self-hosted deployment may want to waive the fee entirely.
    topupFeePercent: toNonNegativeIntegerOrDefault(
      "STUDIO_TOPUP_FEE_PERCENT",
      envVars.STUDIO_TOPUP_FEE_PERCENT,
      15,
      100,
    ),
    invoiceUpgradeNotifyEmail:
      envVars.STUDIO_INVOICE_UPGRADE_NOTIFY_EMAIL?.trim() || undefined,

    // Feature Flags
    enableDecoImport: toBool(envVars.ENABLE_DECO_IMPORT),
    oauthClientIdMetadataDocument: toBoolWithDefault(
      envVars.OAUTH_CLIENT_ID_METADATA_DOCUMENT,
      true,
    ),
    hostingControlPlaneGa: toBool(envVars.HOSTING_CONTROL_PLANE_GA),
    monitorGa: toBool(envVars.MONITOR_GA),
    mcpAppUrlOrigins: parseMcpAppUrlOrigins(envVars.MCP_APP_URL_ORIGINS),
    appConnectionOrigins: {
      [PLP_APP.id]: parseMcpAppUrlOrigins(envVars.PLP_APP_ORIGINS ?? ""),
      [PRODUCT_MATCH_APP.id]: parseMcpAppUrlOrigins(
        envVars.PRODUCT_MATCH_APP_ORIGINS ?? "",
      ),
    },
    plansEnabled: toBool(envVars.STUDIO_PLANS_ENABLED),
    // MCP caching is on by default in production, off in development. Set
    // MCP_CACHE_ENABLED=false to disable in prod, =true to enable in dev.
    mcpCacheEnabled: toBoolWithDefault(
      envVars.MCP_CACHE_ENABLED,
      nodeEnv !== "development",
    ),
    mcpInternalHostMap: parseHostOriginMap(envVars.MCP_INTERNAL_HOST_MAP),
    mcpAllowPrivateUrls: toBool(envVars.MCP_ALLOW_PRIVATE_URLS),
    orgFsPublicSetsJson: envVars.ORGFS_PUBLIC_SETS,
    orgFsMountsDisabled: toBool(envVars.DISABLE_ORGFS_MOUNTS),
    decopilotMaxConcurrentSubagents: toPositiveIntegerOrDefault(
      "DECOPILOT_MAX_CONCURRENT_SUBAGENTS",
      envVars.DECOPILOT_MAX_CONCURRENT_SUBAGENTS,
      4,
    ),
    decopilotMaxConcurrentHostedRuns: toPositiveIntegerOrDefault(
      "DECOPILOT_MAX_CONCURRENT_HOSTED_RUNS",
      envVars.DECOPILOT_MAX_CONCURRENT_HOSTED_RUNS,
      3,
    ),
    taskBoardReviewSweeperEnabled: toBoolWithDefault(
      envVars.TASK_BOARD_REVIEW_SWEEPER_ENABLED,
      true,
    ),
    boardTransitionSettleSeconds: toPositiveIntegerOrDefault(
      "BOARD_TRANSITION_SETTLE_SECONDS",
      envVars.BOARD_TRANSITION_SETTLE_SECONDS,
      20,
      3600,
    ),
    decofileCommitGapSeconds: toPositiveIntegerOrDefault(
      "DECOFILE_COMMIT_GAP_SECONDS",
      envVars.DECOFILE_COMMIT_GAP_SECONDS,
      5,
      60,
    ),
    sandboxMaxConcurrentHostedRuns: toPositiveIntegerOrDefault(
      "SANDBOX_MAX_CONCURRENT_HOSTED_RUNS",
      envVars.SANDBOX_MAX_CONCURRENT_HOSTED_RUNS,
      12,
    ),
    // Object Storage (S3-compatible)
    s3Endpoint: envVars.S3_ENDPOINT,
    s3Bucket: envVars.S3_BUCKET,
    s3Region: envVars.S3_REGION || "auto",
    s3AccessKeyId: envVars.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: envVars.S3_SECRET_ACCESS_KEY,
    s3ForcePathStyle: resolveS3ForcePathStyle(envVars.S3_FORCE_PATH_STYLE),

    // Monitoring object storage (OTLP-JSON over GCS). Raw env passthrough;
    // fallback to s3* is applied at the context-factory consumption point.
    monitoringS3Bucket: envVars.MONITORING_S3_BUCKET,
    monitoringS3Endpoint: envVars.MONITORING_S3_ENDPOINT,
    monitoringS3Region: envVars.MONITORING_S3_REGION,
    monitoringS3AccessKeyId: envVars.MONITORING_S3_ACCESS_KEY_ID,
    monitoringS3SecretAccessKey: envVars.MONITORING_S3_SECRET_ACCESS_KEY,
    monitoringS3Prefix: envVars.MONITORING_S3_PREFIX,
    duckdbExtensionDirectory:
      envVars.DUCKDB_EXTENSION_DIRECTORY || "/opt/duckdb/extensions",
    duckdbMemoryLimit: envVars.DUCKDB_MEMORY_LIMIT || undefined,
    duckdbThreads: toPositiveIntegerOrUndefined(
      "DUCKDB_THREADS",
      envVars.DUCKDB_THREADS,
    ),

    // Runtime flags
    // `||` (not `??`): an env var explicitly set to "" (a deployment template
    // rendering an unset POD_NAME as empty rather than omitting the key) must
    // fall through to a random id instead of every pod sharing "" as its
    // identity in logs/metrics — see resolveAliasedEnv above for the same trap.
    podName: envVars.POD_NAME || crypto.randomUUID(),
    dispatchRole: resolveDispatchRole(
      resolveAliasedEnv(
        envVars.STUDIO_DISPATCH_ROLE,
        envVars.MESH_DISPATCH_ROLE,
      ),
    ),
    agentSandboxEnabled: toBool(envVars.STUDIO_AGENT_SANDBOX_ENABLED),
    sandboxStickyHeadRefEnabled: toBool(envVars.SANDBOX_STICKY_HEAD_REF),
    taskBoardRerunReusesPrBranch: toBoolWithDefault(
      envVars.TASK_BOARD_RERUN_REUSES_PR_BRANCH,
      true,
    ),
    sandboxReleaseOnRunEndEnabled: toBool(envVars.SANDBOX_RELEASE_ON_RUN_END),
    sandboxPrewarmOnThreadCreateEnabled: toBool(
      envVars.SANDBOX_PREWARM_ON_THREAD_CREATE,
    ),
    sandboxPersistentHarnessEnabled: toBool(envVars.SANDBOX_PERSISTENT_HARNESS),
    sandboxRepoSnapshotsEnabled: toBoolWithDefault(
      envVars.STUDIO_SANDBOX_REPO_SNAPSHOTS,
      true,
    ),
    sandboxReleaseGraceMs: toPositiveIntegerOrDefault(
      "SANDBOX_RELEASE_GRACE_MS",
      envVars.SANDBOX_RELEASE_GRACE_MS,
      120_000,
    ),

    // External service credentials
    decoSupabaseUrl: envVars.DECO_SUPABASE_URL,
    decoSupabaseServiceKey: envVars.DECO_SUPABASE_SERVICE_KEY,
    controlplaneRestUrl: envVars.CONTROLPLANE_REST_URL,
    controlplaneServiceToken: envVars.CONTROLPLANE_SERVICE_TOKEN,
    analyticsDataUrl: envVars.ANALYTICS_URL,
    analyticsMasterToken: envVars.ANALYTICS_MASTER_TOKEN,
    clickhouseAnalyticsUrl: envVars.CLICKHOUSE_ANALYTICS_ADDRESS,
    clickhouseAnalyticsUsername:
      envVars.CLICKHOUSE_ANALYTICS_USERNAME || "admin_monitor",
    clickhouseAnalyticsPassword: envVars.CLICKHOUSE_ANALYTICS_PASSWORD,
    customerLakeUrl: envVars.CUSTOMER_LAKE_URL,
    customerLakeAdminUsername:
      envVars.CUSTOMER_LAKE_ADMIN_USERNAME || "customer_lake_user_admin",
    customerLakeAdminPassword: envVars.CUSTOMER_LAKE_ADMIN_PASSWORD,
    customerLakeTenantSecret: envVars.CUSTOMER_LAKE_TENANT_SECRET,
    orderMonitorIngestUrl: envVars.ORDER_MONITOR_INGEST_URL,
    timestralUrl: envVars.TIMESTRAL_URL,
    timestralToken: envVars.TIMESTRAL_TOKEN,
    oneDollarStatsApiKey: envVars.ONEDOLLAR_BACKEND_API_KEY,
    pageSpeedApiKey: envVars.PAGESPEED_API_KEY,
    // New name first, legacy Reports envs as fallback — one
    // setting, so prod migrates secrets whenever convenient without a
    // coordinated deploy. Drop the fallback once the CD envs are renamed.
    reportsInternalApiUrl: resolveAliasedEnv(
      envVars.REPORTS_INTERNAL_API_URL,
      envVars.COMMERCE_DISCOVERY_INTERNAL_API_URL,
    ),
    reportsInternalApiKey: resolveAliasedEnv(
      envVars.REPORTS_INTERNAL_API_KEY,
      envVars.COMMERCE_DISCOVERY_INTERNAL_API_KEY,
    ),
    planDiagnosisMcpUrl: envVars.PLAN_DIAGNOSIS_MCP_URL || undefined,
    wordpressSelfhostedMcpToken:
      envVars.WORDPRESS_SELFHOSTED_MCP_TOKEN || undefined,
    channelsSourceDatabaseUrl:
      envVars.CHANNELS_SOURCE_DATABASE_URL || undefined,
    channelsWorkers: parseChannelWorkers(envVars),
    planEngineMaxDailyStarts: toNonNegativeIntegerOrDefault(
      "PLAN_ENGINE_MAX_DAILY_STARTS",
      envVars.PLAN_ENGINE_MAX_DAILY_STARTS,
      10,
    ),

    // Managed asset storage (shared deco tenant bucket). Defaults match the
    // legacy admin platform so an existing deployment works without new env.
    s3TenantBucket: envVars.S3_TENANT_BUCKET || "new-deco-sites-assets",
    s3TenantRegion: envVars.S3_TENANT_REGION || "us-west-2",
    // No default: for real AWS the SDK derives the endpoint from region (so the
    // two can't drift). Set S3_TENANT_ENDPOINT only for a non-AWS S3 store.
    s3TenantEndpoint: envVars.S3_TENANT_ENDPOINT,
    s3TenantPublicUrlBase:
      envVars.S3_TENANT_PUBLIC_URL_BASE || "https://assets.decocms.com",
    awsS3TenantRoleArn: envVars.AWS_S3_TENANT_ROLE_ARN,
    awsS3TenantProvisionerAccessKeyId:
      envVars.AWS_S3_TENANT_PROVISIONER_ACCESS_KEY_ID,
    awsS3TenantProvisionerSecretAccessKey:
      envVars.AWS_S3_TENANT_PROVISIONER_SECRET_ACCESS_KEY,

    // Hosted Deco CMS (Blocks v8): the delivery bucket and site tokens.
    // Unset = the hosted features answer "not configured".
    deliveryR2AccountId: envVars.DELIVERY_R2_ACCOUNT_ID,
    deliveryR2AccessKeyId: envVars.DELIVERY_R2_ACCESS_KEY_ID,
    deliveryR2SecretAccessKey: envVars.DELIVERY_R2_SECRET_ACCESS_KEY,
    deliveryR2Bucket: envVars.DELIVERY_R2_BUCKET,
    // test-only: a local S3 store and the origin that serves it.
    deliveryR2Endpoint: envVars.DELIVERY_R2_ENDPOINT,
    deliveryPublicOrigin: envVars.DELIVERY_PUBLIC_ORIGIN,
    deliveryKeyPrefix: envVars.DELIVERY_KEY_PREFIX,
    siteTokenSigningKey: envVars.DECO_SITE_TOKEN_SIGNING_KEY,
    analyticsKeyPairsEnabled: toBool(envVars.DECO_ANALYTICS_KEY_PAIRS_ENABLED),
    cfDeliveryZoneId: envVars.CF_DELIVERY_ZONE_ID,
    cfPurgeApiToken: envVars.CF_PURGE_API_TOKEN,
  };

  if (Boolean(settings.natsUser) !== Boolean(settings.natsPassword)) {
    throw new Error("NATS_USER and NATS_PASSWORD must be set together");
  }
  if (settings.natsCredsPath && settings.natsUser) {
    throw new Error("Use either NATS_CREDS or NATS_USER/NATS_PASSWORD");
  }

  // A feature gate is only as trustworthy as this secret. `mintGatewayJwt`
  // falls back to BETTER_AUTH_SECRET, which has no reason to equal the
  // gateway's MESH_JWT_SECRET — and when it doesn't, every /entitlements call
  // 401s, the gate reads that as "no answer" and OPENS, so the paid product is
  // free for everyone with nothing in the request path saying so. It is the
  // single most likely misconfiguration of this feature. Refuse to boot: a
  // misconfigured gate must not start, and must certainly not start open.
  if (settings.plansEnabled && !settings.studioJwtSecret) {
    throw new Error(
      "STUDIO_PLANS_ENABLED requires an explicit gateway JWT secret. Set " +
        "STUDIO_JWT_SECRET (or its legacy alias MESH_JWT_SECRET) to the same " +
        "value as the gateway's MESH_JWT_SECRET. Refusing to fall back to " +
        "BETTER_AUTH_SECRET: that mismatch 401s every entitlements call, which " +
        "every feature gate reads as 'no answer' and fails OPEN.",
    );
  }

  // The provision key has the IDENTICAL consequence and had no check. Without
  // it the gateway cannot recognise mesh's server, so `/entitlements` falls
  // back to a per-user membership callback over a gateway-OAuth token most
  // users have never minted — that answers 401, the gate reads "no answer",
  // and every unlinked user owns every gated feature. Same failure, same
  // refusal.
  if (settings.plansEnabled && !settings.studioProvisionSecretKey) {
    throw new Error(
      "STUDIO_PLANS_ENABLED requires STUDIO_PROVISION_SECRET_KEY, set to the " +
        "same value as the gateway's STUDIO_PROVISION_KEY. Without it the " +
        "gateway cannot identify this server, falls back to a per-user " +
        "membership callback that 401s for any user who never completed the " +
        "gateway OAuth flow, and every feature gate then fails OPEN.",
    );
  }

  // Third door to the same room. `plansEnabled` and `aiGatewayEnabled` are
  // independent booleans and only the first had a guard, so plans-on +
  // gateway-off opened every gate on both halves: `planStateFor` returns null
  // before any network call, `isFeatureAllowed` reads a null features map as
  // true, and on the client the `deco` adapter is never registered so
  // `AI_PLAN_ENTITLEMENTS` throws and `useFeature` returns true for
  // everything. The chart ships `DECO_AI_GATEWAY_ENABLED: "false"` as an
  // active default, so flipping only the plans flag — which is what the chart
  // documents — reaches it.
  if (settings.plansEnabled && !settings.aiGatewayEnabled) {
    throw new Error(
      "STUDIO_PLANS_ENABLED requires DECO_AI_GATEWAY_ENABLED=true. Plans are " +
        "read from the gateway; with it disabled there is no adapter to ask, " +
        "so every feature gate fails OPEN on both server and client and the " +
        "paid product is free fleet-wide.",
    );
  }

  // Selling without being able to deliver. The Stripe webhook is the ONLY way
  // a paid tier is granted, and it places the tier through the gateway's admin
  // API — so a price map with no admin token takes money for an entitlement
  // that cannot land. `setGatewayOrgPlan` now throws rather than returning
  // quietly, which makes Stripe the retry queue; this stops the deployment
  // from getting that far.
  if (
    settings.plansEnabled &&
    Object.keys(settings.stripePlanPriceIds).length > 0 &&
    !settings.aiGatewayAdminToken
  ) {
    throw new Error(
      "STRIPE_PLAN_PRICE_IDS is set but DECO_AI_GATEWAY_ADMIN_TOKEN is not. " +
        "The Stripe webhook places the paid tier through the gateway's admin " +
        "API, so without the token a customer is charged and the entitlement " +
        "is never granted — and AI_PLAN_SET cannot repair it, it accepts only " +
        "'free'.",
    );
  }

  // Selling a ladder nobody can climb. Warn, not throw: a FIRST subscribe works
  // without this, so refusing to boot would take down a deployment whose
  // checkout is fine. Only the existing subscriber changing tier is broken, and
  // Stripe refuses that one loudly at the point of use rather than charging for
  // it — so this is a "you will get support tickets" warning, not a data risk.
  if (
    settings.plansEnabled &&
    Object.keys(settings.stripePlanPriceIds).length > 1 &&
    !settings.stripePortalConfigurationId
  ) {
    console.warn(
      "STRIPE_PLAN_PRICE_IDS maps more than one plan but " +
        "STRIPE_PORTAL_CONFIGURATION_ID is unset. An org that already has a " +
        "subscription cannot change tier: the account's default portal " +
        "configuration lists only the legacy plans, not the tiers, so Stripe " +
        "refuses the update flow. " +
        "First-time checkout is unaffected.",
    );
  }

  return settings;
}
