/**
 * Settings type definition for Studio.
 *
 * Resolved once from environment variables, frozen, and available
 * via getSettings() for the lifetime of the process.
 */

/** Pod dispatch role — selects which DBOS run queues a pod dequeues. */
export type DispatchRole = "all" | "worker" | "api";

/** The channel workers Studio can call, one per source of `action-binding.ts`. */
export const CHANNEL_WORKER_SOURCES = [
  "whatsapp",
  "discord",
  "slack",
  "gchat",
  "teams",
  "grain",
] as const;

export type ChannelWorkerSource = (typeof CHANNEL_WORKER_SOURCES)[number];

/** One channel worker: its https origin and the bearer it takes as admin. */
export interface ChannelWorker {
  url: string;
  token: string;
}

export interface Settings {
  // Core
  nodeEnv: "production" | "development" | "test";
  port: number;
  baseUrl: string | undefined;
  /** Externally reachable URL (STUDIO_PUBLIC_URL, legacy MESH_PUBLIC_URL alias)
   *  for URLs that a hosted sandbox daemon must call. Falls back to baseUrl
   *  when unset. */
  publicUrl: string | undefined;
  dataDir: string;

  // Voice
  // Invalid deployment defaults disable voice creation, not API startup.
  voiceConversationProvider: "elevenlabs" | "openai" | null;
  openaiLiveApiKey: string | undefined;
  openaiLiveModel: string;
  openaiLiveVoice: string;
  elevenlabsApiKey: string | undefined;
  elevenlabsVoiceId: string;
  elevenlabsVoiceModel: string;
  elevenlabsConversationModel: string;

  // Database
  databaseUrl: string;
  databasePgSsl: boolean;
  databasePoolMax: number;
  /** DBOS's own Postgres connection pool size (DBOS_POOL_SIZE), separate from
   *  `databasePoolMax` (the app's pool). SDK default is 10; capped lower by
   *  default so N replicas don't exhaust RDS slots. */
  dbosPoolSize: number;

  // Auth & Secrets
  betterAuthSecret: string;
  encryptionKey: string;
  studioJwtSecret: string | undefined;
  localMode: boolean;
  disableRateLimit: boolean;
  /** Admit `http://localhost:<port>` as a Jira site — a stand-in Jira for
   *  local development and e2e. See `normalizeSiteUrl`. */
  jiraAllowLocalSiteUrl: boolean;
  /** Trusted deployment overrides for subscription usage upstreams. */
  codexUsageUrl: string;
  claudeUsageUrl: string;
  /** How long a Jira card must stay in a status before a trigger fires on it
   *  (`JIRA_SETTLE_SECONDS`, default 20, as on the board). Shortened only by
   *  e2e. */
  jiraSettleSeconds: number;
  studioProvisionSecretKey: string | undefined; // Secret key to call the Deco AI Gateway API to provision keys
  /** Lowercased emails allowed onto the /admin instance dashboard (DEPLOYMENT_ADMIN_EMAILS, CSV). */
  deploymentAdminEmails: string[];
  /** Org ids whose members may read and act across every org's task board
   *  (STUDIO_ADMIN_ORG_IDS, CSV). Access control, not product gating.
   *
   *  Deliberately independent of `deploymentAdminEmails`: a deployment admin
   *  does NOT implicitly get cross-org kanban, and a member of an admin org
   *  does NOT get /api/_admin. Never union the two. */
  taskBoardAdminOrgIds: string[];
  feedbackOrgId: string | undefined;
  feedbackProjectId: string | undefined;
  /** Shared secret for server-to-server calls to /api/_admin (DEPLOYMENT_ADMIN_TOKEN),
   *  sent as `x-deployment-admin-token`. Read-only routes and member-add only —
   *  no impersonation. Unset = header ignored entirely. */
  deploymentAdminToken: string | undefined;

  // Observability
  // HTTP URL of the ClickHouse instance holding the OTel-native `otel_logs`
  // table. When set, the monitoring dashboard queries it (logs AND metrics are
  // derived from those rows) instead of the local NDJSON files via DuckDB.
  // Traces/metrics tables are not read.
  clickhouseUrl: string | undefined;
  // Per-query memory ceiling (bytes) sent as ClickHouse `max_memory_usage`.
  // The monitoring queries read the wide `LogAttributes` map, so the default
  // must be generous; tune down only on a memory-constrained ClickHouse.
  clickhouseMaxMemoryUsage: number | undefined;
  // Dedicated OTLP collector base URL for monitoring/audit logs. Falls back to
  // OTEL_EXPORTER_OTLP_ENDPOINT (shared with infra logs) when unset. The "/v1/logs"
  // signal path is appended automatically.
  monitoringOtlpEndpoint: string | undefined;
  otelServiceName: string;

  // NATS connectivity
  natsUrls: string[];
  /**
   * Optional NATS credentials file for the Studio process (`NATS_CREDS`).
   */
  natsCredsPath: string | undefined;
  natsUser: string | undefined;
  natsPassword: string | undefined;

  // Config files
  configPath: string;

  // AI Gateway
  aiGatewayEnabled: boolean;
  aiGatewayUrl: string;
  /** Bearer for the gateway's /api/admin/* (top-up credits). Absent → the
   *  top-up tool falls back to the gateway's own checkout. */
  aiGatewayAdminToken: string | undefined;

  // Stripe (per-org subscription + AI-credit top-ups). Absent → webhook
  // 503s, no checkout.
  stripeWebhookSecret: string | undefined;
  stripeSecretKey: string | undefined;
  /** The flat monthly org-subscription price (created in the Stripe
   *  dashboard); quantity is always 1. The fallback when a checkout names no
   *  plan, and the price a deployment with no tiers subscribes on. */
  stripeOrgPriceId: string | undefined;
  /**
   * Which gateway plan each subscription Price grants, parsed from
   * STRIPE_PLAN_PRICE_IDS (`price_abc=starter,price_def=business`).
   *
   * This is the join between money and entitlement, and without it a plan is
   * something a user simply asks for: `AI_PLAN_SET` takes no payment, so an
   * org admin could hand itself Business by clicking it. A price in this map is
   * the only thing that can grant a paid tier, and a subscription leaving
   * `active` takes it away again — see `planIdForStripe`.
   *
   * Empty → no plan is granted or revoked by Stripe, and paid tiers can only
   * be placed by an operator through the gateway's admin API.
   */
  stripePlanPriceIds: Record<string, string>;
  /**
   * The Customer Portal configuration used for a TIER CHANGE, and only that.
   *
   * Deliberately not the account default. The default configuration also backs
   * `ORGANIZATION_BILLING_PORTAL` — the full self-serve portal — so listing the
   * tier products there would let any customer switch plans freely, including a
   * legacy deco.cx subscriber on a much more expensive price dropping itself to
   * the cheapest new tier. A `flow_data` session is pinned to one price and
   * cannot wander, so the upgrade path gets its own configuration and the full
   * portal keeps offering no plan switching at all.
   *
   * Its `subscription_update` must list every purchasable plan's product, and
   * must set `billing_cycle_anchor=unchanged` — `reset` would move an upgraded
   * org off the 1st-of-month cycle that `firstOfNextMonthUnix` put it on, and
   * silently undo the alignment between billing and the allowance.
   *
   * Unset → Stripe uses the account default, whose product list holds only the
   * legacy deco.cx plans (Developer, Professional, Grow, Start, Landing, Grátis)
   * and none of the tiers, so a tier change is refused with Stripe's own message
   * rather than charging anything. That default is also why the tiers must not
   * simply be added to it: doing so would put them in the same switchable pool
   * as the legacy plans, in both directions.
   */
  stripePortalConfigurationId: string | undefined;
  /** The single catalog Product every top-up charge hangs off (created once in
   *  the Stripe dashboard). Top-up amounts are arbitrary, so the Price is
   *  ad-hoc per checkout — but it must point at THIS product, or Stripe's
   *  catalog fills with one throwaway product per purchase and revenue can't
   *  be aggregated. Unset → legacy per-purchase products. */
  stripeTopupProductId: string | undefined;
  /** Fee on AI-credit top-ups, percent (default 15 — gateway parity). */
  topupFeePercent: number;
  /** Who hears about every "Add to my invoice" plan change
   *  (STUDIO_INVOICE_UPGRADE_NOTIFY_EMAIL). Unset → no email; the gateway's
   *  pending list is still the record finance bills from. */
  invoiceUpgradeNotifyEmail: string | undefined;

  /**
   * Master switch for tiered plans (STUDIO_PLANS_ENABLED, default off). Off →
   * `getOrgPlanState` answers nothing, so every feature gate is open, no model
   * pin is honoured and no budget is enforced; the browser is told too (via
   * /api/config) so it stops asking. Separate from `aiGatewayEnabled` on
   * purpose: deco prod has a gateway and must keep behaving as it does today
   * until this is set.
   */
  plansEnabled: boolean;

  // Feature Flags
  enableDecoImport: boolean;
  /** Offer the OAuth client ID metadata document to MCP authorization
   *  servers (OAUTH_CLIENT_ID_METADATA_DOCUMENT, default on). Turn it off when
   *  those servers cannot reach BASE_URL. */
  oauthClientIdMetadataDocument: boolean;
  /** MCP read/list caching. On by default in production, off in development;
   *  MCP_CACHE_ENABLED explicitly overrides either default. */
  mcpCacheEnabled: boolean;
  /** Rewrite outbound MCP URLs to in-cluster addresses, keyed by public
   *  hostname (MCP_INTERNAL_HOST_MAP, `host=origin` CSV). Lets calls to an
   *  own-cluster MCP addressed by its `*.deco.site` host (e.g. the 700-tool
   *  VTEX MCP) stay internal instead of egressing through the public ingress.
   *  Empty = off. See mcp-clients/outbound/internalize-url.ts. */
  mcpInternalHostMap: Record<string, string>;
  /** Let connections reach private-network MCP servers (MCP_ALLOW_PRIVATE_URLS)
   *  — for local development, e2e and self-hosted networks. Off = blocked. */
  mcpAllowPrivateUrls: boolean;
  /** JSON array of public skill-set sources overlaid on the built-in
   *  defaults (see file-storage/public-sets.ts). */
  orgFsPublicSetsJson: string | undefined;
  /** Debug escape hatch: skip provisioning org-fs mounts into sandboxes
   *  (DISABLE_ORGFS_MOUNTS). org-fs is otherwise always mounted; this is
   *  for low-level mount debugging, not a supported org-fs-off mode. */
  orgFsMountsDisabled: boolean;
  /** Process-wide cap on concurrent `subtask` subagent streams per pod
   *  (DECOPILOT_MAX_CONCURRENT_SUBAGENTS). Excess calls queue and start as
   *  slots free — see `subagent-concurrency.ts`. */
  decopilotMaxConcurrentSubagents: number;
  /** Per-pod cap on concurrent in-process hosted agent-loop runs
   *  (DECOPILOT_MAX_CONCURRENT_HOSTED_RUNS). Applied as `workerConcurrency` on
   *  HOSTED_HARNESS_QUEUE, so DBOS enforces it BEFORE the dequeue and excess
   *  work stays ENQUEUED for another pod — see `queue-names.ts`. */
  decopilotMaxConcurrentHostedRuns: number;
  /** Kill switch for the boot-time task-board review sweeper
   *  (TASK_BOARD_REVIEW_SWEEPER_ENABLED, default on). It dispatches billable
   *  reviewer runs for every org on a timer, so it needs one way to stop it that
   *  doesn't require a code change — see `tools/task-board/review-sweeper.ts`. */
  taskBoardReviewSweeperEnabled: boolean;
  /** How long a card must stay in a column before a `board_column_transition`
   *  trigger runs on it (`BOARD_TRANSITION_SETTLE_SECONDS`, default 20).
   *  Shortened only by e2e. */
  boardTransitionSettleSeconds: number;
  /** Least time between two decofile autosave commits to one branch
   *  (`DECOFILE_COMMIT_GAP_SECONDS`, default 5). Shortened only by e2e. */
  decofileCommitGapSeconds: number;
  /** Same, for a run whose agent loop executes in its own SANDBOX pod
   *  (SANDBOX_MAX_CONCURRENT_HOSTED_RUNS) — `workerConcurrency` on
   *  HOSTED_HARNESS_SANDBOXED_QUEUE. Much higher than the in-process cap
   *  because this pod only proxies the stream. */
  sandboxMaxConcurrentHostedRuns: number;
  // Object Storage (S3-compatible)
  s3Endpoint: string | undefined;
  s3Bucket: string | undefined;
  s3Region: string;
  s3AccessKeyId: string | undefined;
  s3SecretAccessKey: string | undefined;
  s3ForcePathStyle: boolean;

  // Monitoring object storage (OTLP-JSON over GCS S3-compatible endpoint).
  // When monitoringS3Bucket is set and clickhouseUrl is not, the dashboard reads
  // OTLP-JSON log files from this bucket via embedded DuckDB + httpfs. Endpoint /
  // region / credentials fall back to the matching s3* value when unset.
  monitoringS3Bucket: string | undefined;
  monitoringS3Endpoint: string | undefined;
  monitoringS3Region: string | undefined;
  monitoringS3AccessKeyId: string | undefined;
  monitoringS3SecretAccessKey: string | undefined;
  monitoringS3Prefix: string | undefined;
  // Absolute path to the DuckDB extension directory baked into the image
  // (contains httpfs). Required for the GCS OTLP monitoring path.
  duckdbExtensionDirectory: string | undefined;
  // Optional memory tuning for the embedded DuckDB monitoring engine on
  // memory-constrained containers. memory_limit (e.g. "2GB") and thread count;
  // unset → DuckDB defaults (80% RAM / all CPUs). The engine always spills to a
  // temp dir and disables insertion-order preservation regardless.
  duckdbMemoryLimit: string | undefined;
  duckdbThreads: number | undefined;

  // Runtime
  podName: string;
  /** Which DBOS run queues this pod dequeues (pod dispatch-role split). */
  dispatchRole: DispatchRole;
  /** Whether hosted agent sandboxes are available (STUDIO_AGENT_SANDBOX_ENABLED). */
  agentSandboxEnabled: boolean;
  /** Sticky HEAD ref for thread-scoped sandboxes (SANDBOX_STICKY_HEAD_REF).
   *  Off by default — see `sandbox/head-ref.ts` for the boot-path change this
   *  gates and why it ships behind its own flag. */
  sandboxStickyHeadRefEnabled: boolean;
  /** A task re-run pushes to the existing pull request's branch instead of
   *  forking a new one (TASK_BOARD_RERUN_REUSES_PR_BRANCH). ON by default —
   *  forking is what makes a reviewer reject the fork as obsolete against
   *  `main`, so the loop never converges. Set the env var to `false` to get the
   *  old forking behavior back. See `enqueue-super-agent.ts`. */
  taskBoardRerunReusesPrBranch: boolean;
  /** Bring a `cloneOnly` sandbox's shutdown forward when its harness run
   *  finishes, instead of leaving it idle to the 15-min claim TTL
   *  (SANDBOX_RELEASE_ON_RUN_END). Own flag because it changes the dispatch hot
   *  path; off by default. */
  sandboxReleaseOnRunEndEnabled: boolean;
  /** Start a sandbox-only chat's sandbox when the chat is created, before its
   *  first message (SANDBOX_PREWARM_ON_THREAD_CREATE). Off by default: it
   *  provisions for chats that may never send. */
  sandboxPrewarmOnThreadCreateEnabled: boolean;
  /** Keep a chat's Claude Code process alive between its turns in the sandbox,
   *  so a follow-up skips the CLI start and MCP connect
   *  (SANDBOX_PERSISTENT_HARNESS). Off by default: it changes the dispatch hot
   *  path, and the process holds its model credential while it idles. */
  sandboxPersistentHarnessEnabled: boolean;
  /** Fork new Freestyle sandboxes from a snapshot of their repo, already
   *  cloned, installed and serving (STUDIO_SANDBOX_REPO_SNAPSHOTS). On by
   *  default for every org; "false" is the fleet-wide kill switch. */
  sandboxRepoSnapshotsEnabled: boolean;
  /** Grace before that release takes effect, in ms
   *  (SANDBOX_RELEASE_GRACE_MS, default 120000). Long enough that an immediate
   *  follow-up turn adopts the warm pod rather than paying a cold clone. */
  sandboxReleaseGraceMs: number;

  // External service credentials (optional)
  decoSupabaseUrl: string | undefined;
  decoSupabaseServiceKey: string | undefined;
  /** Deco control-plane REST base URL (e.g.
   *  https://control-plane.infra.deco.cx/api/v1). Read by the per-site Hosting
   *  tab's BFF proxy. Unset ⇒ the Hosting tab is hidden and the proxy 503s. */
  controlplaneRestUrl: string | undefined;
  /** Bearer service token for the control-plane REST API. Never leaves the
   *  server — the BFF proxy attaches it and returns only the proxied JSON. */
  controlplaneServiceToken: string | undefined;
  /** Deployment-wide GA switch for the control-plane views (Hosting · E2E ·
   *  Deco Analytics): true opens them to every org at once. Off by default,
   *  where each view shows only for deco.cx staff, local dev, or an org with
   *  that view's flag (`hosting_enabled` / `deco_analytics_enabled` /
   *  `e2e_enabled`). Exposed to the browser via /api/config. */
  hostingControlPlaneGa: boolean;
  /** Deployment-wide GA switch for the Monitor tab (env `MONITOR_GA`),
   *  independent of the control-plane trio: true opens Monitor to every org at
   *  once. Off by default, where it shows only for deco.cx staff, local dev, or
   *  an org with the `monitor_enabled` flag. Exposed via /api/config. */
  monitorGa: boolean;
  /** Origins an MCP App may be loaded from with iframe `src` (its resource's
   *  `_meta["deco/appUrl"]`) instead of `srcdoc`, behind the `editor_v8` org
   *  flag (env `MCP_APP_URL_ORIGINS`, comma separated; default
   *  https://editor.decocms.com; empty disables). Exposed via /api/config. */
  mcpAppUrlOrigins: string[];
  /** Per first-party app id (`@decocms/shared/app-catalog`), the origins whose
   *  connections get the caller's app token from the proxy. `plp` comes from
   *  env `PLP_APP_ORIGINS`, `product-match` from `PRODUCT_MATCH_APP_ORIGINS`
   *  (comma separated; default none). The editor is not
   *  here: only its built-in connection gets its token. */
  appConnectionOrigins: Readonly<Record<string, readonly string[]>>;
  /** Deco Analytics READ surface base URL (e.g.
   *  https://analytics.infra.deco.cx). Read by the per-site Analytics tab's BFF
   *  proxy to fetch the tenant-scoped `/data` views. This is the read half of
   *  Deco Analytics; registration still goes through the control-plane. Unset ⇒
   *  the data views 503 and the tab falls back to the Configuration section. */
  analyticsDataUrl: string | undefined;
  /** Master bearer token for the Analytics read surface. Never leaves the
   *  server — the BFF attaches it and passes `site=s<id>`; the warehouse's own
   *  row policies clamp to that tenant as a backstop. */
  analyticsMasterToken: string | undefined;
  /** Legacy deco.cx analytics warehouse (CDN + shared-infra usage facts) read
   *  by the Infra Billing settings page. A DIFFERENT ClickHouse from
   *  `clickhouseUrl`, which is Studio's own monitoring store. Unset = the
   *  feature reports no usage; see deco-legacy/clickhouse-analytics.ts. */
  clickhouseAnalyticsUrl: string | undefined;
  clickhouseAnalyticsUsername: string;
  clickhouseAnalyticsPassword: string | undefined;
  /** Customer data lake: ClickHouse `customer_lake` on the stats-lake cluster.
   *  Each org reads it as its own read-only user, created on first use through
   *  the admin account; see customer-lake/client.ts. Unset url, admin password
   *  or tenant secret = CUSTOMER_LAKE_QUERY reports the lake as unavailable. */
  customerLakeUrl: string | undefined;
  customerLakeAdminUsername: string;
  customerLakeAdminPassword: string | undefined;
  customerLakeTenantSecret: string | undefined;
  /** The order-ingest worker's `/mcp` URL. Connections with this URL are the
   *  stores the order monitor watches; unset = the monitor does nothing. See
   *  monitoring/dbos-order-monitor.ts. */
  orderMonitorIngestUrl: string | undefined;
  /** The Timestral forecasting service (`POST /forecast`) behind the Monitor's
   *  sales projection; bearer token optional. Unset url = the baseline
   *  projection for every store. See monitoring/order-forecast.ts. */
  timestralUrl: string | undefined;
  timestralToken: string | undefined;
  /** OneDollarStats backend key, the legacy platform's tracker: the Audience tab
   *  and A/B results of sites not on Deco Analytics. Unset = Deco Analytics only. */
  oneDollarStatsApiKey: string | undefined;
  /** Google API key with the PageSpeed Insights API enabled, for the scores in
   *  the Monitor's Performance tab. Unset = the tab shows no scores. */
  pageSpeedApiKey: string | undefined;
  /** Reports service internal API (the service historically named "Commerce
   *  Discovery" — REPORTS_INTERNAL_API_URL, with the legacy
   *  COMMERCE_DISCOVERY_INTERNAL_API_URL env still honored as fallback). */
  reportsInternalApiUrl: string | undefined;
  reportsInternalApiKey: string | undefined;
  /** The store-diagnosis engine's MCP endpoint (PLAN_DIAGNOSIS_MCP_URL), the
   *  `connection_url` of each org's plan-diagnosis connection. No default:
   *  unset = the PLAN_DIAGNOSIS_* tools report the service as unset. */
  planDiagnosisMcpUrl: string | undefined;
  /** The self-hosted WordPress MCP's AUTH_TOKEN
   *  (WORDPRESS_SELFHOSTED_MCP_TOKEN), the `connection_token` of the
   *  connections the connect-wp link creates. Unset = that link is off. */
  wordpressSelfhostedMcpToken: string | undefined;
  /** The channels hub's Postgres (CHANNELS_SOURCE_DATABASE_URL), read by the
   *  hub forwarder job. Unset = the job does nothing. */
  channelsSourceDatabaseUrl: string | undefined;
  /** Each channel worker by source, from CHANNELS_WORKER_<SOURCE>_URL and
   *  CHANNELS_WORKER_<SOURCE>_TOKEN (e.g. CHANNELS_WORKER_WHATSAPP_URL). A
   *  source is here only when both are set and the URL is https; the
   *  CHANNELS_ACTION_* tools refuse for any other. */
  channelsWorkers: Partial<Record<ChannelWorkerSource, ChannelWorker>>;
  /** How many store diagnoses an org may start in 24 h with the built-in
   *  engine (PLAN_ENGINE_MAX_DAILY_STARTS, default 10; 0 = none). Each page
   *  of a run counts. */
  planEngineMaxDailyStarts: number;

  // Managed asset storage (the shared deco tenant bucket). Used by `managed`
  // file configs: studio mints prefix-scoped STS credentials per site slug via
  // AssumeRole on `awsS3TenantRoleArn`, served through the CDN at
  // `s3TenantPublicUrlBase`. The provisioner key pair is OPTIONAL — when unset
  // the STS client uses the AWS default provider chain (the cluster's ambient
  // role). `awsS3TenantRoleArn` is required for the `managed` strategy to work.
  s3TenantBucket: string;
  s3TenantRegion: string;
  // Custom S3 endpoint — leave unset for real AWS (the SDK derives it from
  // region, keeping endpoint and region in sync); set only for an S3-compatible
  // tenant store (R2, MinIO, GCS).
  s3TenantEndpoint: string | undefined;
  s3TenantPublicUrlBase: string;
  awsS3TenantRoleArn: string | undefined;
  awsS3TenantProvisionerAccessKeyId: string | undefined;
  awsS3TenantProvisionerSecretAccessKey: string | undefined;

  // Hosted Deco CMS (Blocks v8). The R2 bucket behind delivery.decocms.com,
  // written through its S3 API; the endpoint derives from the account id.
  deliveryR2AccountId: string | undefined;
  deliveryR2AccessKeyId: string | undefined;
  deliveryR2SecretAccessKey: string | undefined;
  deliveryR2Bucket: string | undefined;
  /** test-only: overrides `https://<account>.r2.cloudflarestorage.com`. */
  deliveryR2Endpoint: string | undefined;
  /** test-only: overrides `https://delivery.decocms.com` in draft pointers. */
  deliveryPublicOrigin: string | undefined;
  /** test-only: a prefix for every delivery key (E2E writes under `spikes/e2e/`). */
  deliveryKeyPrefix: string | undefined;
  /** Ed25519 private key (base64 PKCS8) that signs site tokens. */
  siteTokenSigningKey: string | undefined;
  /**
   * Whether Studio signs a site's slug as its analytics id: in
   * `POST /api/cms/:site/key-pairs` and the `analytics` app's token. While
   * off, both answer 503 `key_pairs_disabled`, except the token of a site
   * registered by its domain, which carries that older id. Off until the OTel collector refuses browser keys (they share the
   * site tokens' signing key), and Deco Analytics has its map from slug to
   * older id loaded and complete, with each owner checked
   * and each unclaimed slug reserved (scripts/check-analytics-slug-owners.ts).
   */
  analyticsKeyPairsEnabled: boolean;
  /**
   * The Cloudflare zone serving the delivery bucket and a token with Zone →
   * Cache Purge on it: latest.json is purged after every write. Unset = the
   * purge is skipped with a warning (local/dev/tests).
   */
  cfDeliveryZoneId: string | undefined;
  cfPurgeApiToken: string | undefined;
}
