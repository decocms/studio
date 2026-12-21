import { generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

const serverPort = process.env.PORT || "3000";
const appPort = process.env.VITE_PORT || "4000";
const apiOrigin = `http://localhost:${serverPort}`;
const appOrigin = process.env.BASE_URL || `http://localhost:${appPort}`;

// Reports setup mints a one-time client token by calling the
// commerce-skills internal upgrade API. We point the studio server at a local
// mock (reports-upgrade-mock.ts, started as a webServer below) so onboarding
// specs exercise the real setup path without hitting the production worker.
const commerceMockPort = process.env.COMMERCE_MOCK_PORT || "4100";
const commerceMockOrigin = `http://localhost:${commerceMockPort}`;
const commerceMockKey = "e2e-commerce-key";

// The sandbox-less decofile API talks to GitHub's Git Data API. We point the
// studio server at a local in-memory stub (github-stub-server.ts, started as a
// webServer below) via GITHUB_API_BASE_URL so decofile specs exercise the real
// read/patch/publish path without reaching api.github.com.
const githubStubPort = process.env.GITHUB_STUB_PORT || "4102";
const githubStubOrigin = `http://localhost:${githubStubPort}`;

// The Jira run trigger reads a board, an issue and an attachment from the
// tenant's Jira site. jira-run-trigger.spec.ts points an integration at a local
// stub (jira-stub-server.ts, started as a webServer below) instead of a real
// site; JIRA_ALLOW_LOCAL_SITE_URL lets the server accept that `siteUrl`, which
// it otherwise restricts to *.atlassian.net. JIRA_SETTLE_SECONDS shortens how
// long a card must stay in a status before its rule runs (a minute in prod).
const jiraStubPort = process.env.JIRA_STUB_PORT || "4103";

// e2e exercises production-like behavior; the MCP read/list cache is on in prod
// but defaults off under NODE_ENV=development (which the API `dev` script sets),
// so opt it back in here. Without this, cache-dependent specs (e.g. proxy
// roundtrip's no-re-handshake assertion) fail against the dev server.
//
// RUN_IDLE_TIMEOUT_MS shortens the unified-control-plane liveness window
// (production default: 10 minutes — see run-registry.ts) so
// decopilot-unified-control-plane.spec.ts's "executor dies mid-run" proof can
// observe the liveness terminal without a real 10-minute wait. Read ONCE at
// server boot (run-registry.ts module load), so this applies to the whole e2e
// run, not per-test. Chosen with headroom above every OTHER spec's
// held-open-turn windows in this suite (the widest being
// decopilot-thread-queue.spec.ts's `nextWorkItem(..., { timeoutMs: 35_000 })`
// waits for a queued turn to reach the fake daemon — the consume step's idle
// timer is already ticking during that wait, since dispatch marks the run
// in_progress and opens the live tail before the daemon ever receives
// anything) so no other spec's legitimately-slow-but-alive turn is
// misclassified as dead.
// deployment-admin@e2e.local + deployment-admin-2@e2e.local are reserved for
// deployment-admin.spec.ts only (consistent with the suite's unique-domain-per-
// run rule). The second admin exists so an admin-impersonating-an-admin test can
// reach the 409 re-impersonation guard — impersonating a NON-admin is rejected
// by requireDeploymentAdmin first, before that guard runs.
// Shared internal service bearer for the service-token routes (credential
// vault, task-board import, commerce-diagnostic share-invite). Kept in sync by
// hand with the literal in reports-share.spec.ts (no shared import:
// the config isn't a spec module).
// The hosted Deco CMS (Blocks v8) writes to the delivery bucket through the
// S3 API; delivery-stub-server.ts stands in for both that API and the public
// origin sites read (DELIVERY_PUBLIC_ORIGIN); the schema `deco schema push`
// sends is stored there too. The site-token signing key is minted per run.
const deliveryStubPort = process.env.DELIVERY_STUB_PORT || "4104";
const deliveryStubOrigin = `http://127.0.0.1:${deliveryStubPort}`;
const siteTokenSigningKey = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "der", type: "pkcs8" })
  .toString("base64");
const hostedEnv = `DELIVERY_R2_ENDPOINT=${deliveryStubOrigin} DELIVERY_R2_BUCKET=delivery DELIVERY_R2_ACCESS_KEY_ID=e2e DELIVERY_R2_SECRET_ACCESS_KEY=e2e DELIVERY_PUBLIC_ORIGIN=${deliveryStubOrigin} DECO_SITE_TOKEN_SIGNING_KEY=${siteTokenSigningKey}`;

const vaultServiceToken = "e2e-vault-service-token";
const organizationNoticesApiKey = "e2e-organization-notices-api-key";
const channelsServiceToken = "e2e-channels-service-token";

const subscriptionUsageStubPort =
  process.env.SUBSCRIPTION_USAGE_STUB_PORT || "4105";
const subscriptionUsageStubOrigin = `http://127.0.0.1:${subscriptionUsageStubPort}`;

const apiServerCommand = `bun run --cwd=../../packages/sandbox build && bun run migrate && bun run migrate:dbos && ${hostedEnv} CODEX_USAGE_URL=${subscriptionUsageStubOrigin}/codex CLAUDE_USAGE_URL=${subscriptionUsageStubOrigin}/claude MCP_CACHE_ENABLED=true GITHUB_WEBHOOK_SECRET=e2e-github-webhook-secret VAULT_SERVICE_TOKEN=${vaultServiceToken} ORGANIZATION_NOTICES_API_KEY=${organizationNoticesApiKey} CHANNELS_SERVICE_TOKEN=${channelsServiceToken} CHANNELS_SERVICE_URL=${appOrigin} REPORTS_INTERNAL_API_URL=${commerceMockOrigin} REPORTS_INTERNAL_API_KEY=${commerceMockKey} GITHUB_API_BASE_URL=${githubStubOrigin} GITHUB_GRAPHQL_URL=${githubStubOrigin}/graphql JIRA_ALLOW_LOCAL_SITE_URL=1 MCP_ALLOW_PRIVATE_URLS=1 JIRA_SETTLE_SECONDS=2 BOARD_TRANSITION_SETTLE_SECONDS=5 DECOFILE_COMMIT_GAP_SECONDS=1 BASE_URL=${appOrigin} PORT=${serverPort} VITE_PORT=${appPort} RUN_IDLE_TIMEOUT_MS=120000 DEPLOYMENT_ADMIN_EMAILS=deployment-admin@e2e.local,deployment-admin-2@e2e.local bun run dev`;
// CI serves the PRODUCTION build via `vite preview` (same Node proxy as dev —
// see apps/web/vite.config.ts): the suite's charter is production-like
// behavior, and the dev server's on-demand transform inflated browser-heavy
// specs (chat-input-draft's four tests alone cost 51-60s each against cold
// Vite). Local keeps the dev server for iteration speed.
// apps/web/dist is built by scripts/build-web.ts, which the test:e2e* scripts
// run before Playwright starts. Building inside this command put a cold build
// (100s+ on a CI runner) under the 120s webServer readiness timeout below.
// When the workflow restored dist from its input-hash cache it sets
// E2E_SKIP_WEB_BUILD=1 and the script skips the build; serving a stale dist
// is prevented by the cache key (exact-match only), not by anything here.
const webServerCommand = process.env.CI
  ? `BASE_URL=${appOrigin} PORT=${serverPort} VITE_PORT=${appPort} bun run preview`
  : `BASE_URL=${appOrigin} PORT=${serverPort} VITE_PORT=${appPort} bun run dev`;

export default defineConfig({
  testDir: "./tests",
  // Uses a separate server with a synthetic GitHub App. Enabling that app
  // here changes credential resolution for the CMS suite's legacy fixtures.
  testIgnore: [
    "**/github-connect.spec.ts",
    "**/create-site.spec.ts",
    "**/github-cli.spec.ts",
    "**/connect-repo-link.spec.ts",
  ],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // Whole-suite backstop: even if a single spec wedges (a dangling fetch /
  // long-poll loop keeping a worker alive), the ENTIRE run fails fast at 30 min
  // instead of hanging to the job ceiling. Recent green runs finish in ~15-20
  // min; per-spec/per-fetch timeouts are the first line of defence, this is the
  // last-resort ceiling.
  globalTimeout: 30 * 60 * 1000,
  retries: process.env.CI ? 2 : 0,
  // CI: cap at 4 to keep host CPU + the Postgres connection budget predictable
  // (each worker opens its own pg client alongside the app pool). Local: let
  // Playwright pick (half the CPU count). Every test mints its own user + org
  // with randomized slugs, so DB assertions stay tenant-scoped and parallel-safe.
  workers: process.env.CI ? 4 : undefined,
  // `list` on CI so the job log shows per-spec durations — that's how fat
  // specs get found (the html report isn't uploaded anywhere).
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }]]
    : [["html", { open: "never" }]],
  use: {
    baseURL: appOrigin,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: [
    {
      command: `SUBSCRIPTION_USAGE_STUB_PORT=${subscriptionUsageStubPort} bun run test:usage-provider`,
      url: `${subscriptionUsageStubOrigin}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      // Mock commerce-skills upgrade API. Started before the studio server so
      // REPORTS_SETUP can mint a token over HTTP without reaching
      // the production worker. Standalone process (no app imports).
      command: `COMMERCE_MOCK_PORT=${commerceMockPort} bun run fixtures/reports-upgrade-mock.ts`,
      url: `${commerceMockOrigin}/health`,
      reuseExistingServer: true,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // In-memory GitHub Git Data stub for the decofile API. Started before
      // the studio server so decofile reads/writes/publishes resolve over
      // HTTP without reaching api.github.com. Standalone process (no app
      // imports).
      command: `GITHUB_STUB_PORT=${githubStubPort} bun run fixtures/github-stub-server.ts`,
      url: `${githubStubOrigin}/health`,
      reuseExistingServer: true,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // Delivery bucket stand-in for the hosted Deco CMS specs.
      command: `DELIVERY_STUB_PORT=${deliveryStubPort} bun run fixtures/delivery-stub-server.ts`,
      url: `${deliveryStubOrigin}/health`,
      reuseExistingServer: true,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // Stand-in Jira for the run trigger. Started before the studio server so
      // an integration can point at it. Standalone process (no app imports).
      command: `JIRA_STUB_PORT=${jiraStubPort} bun run fixtures/jira-stub-server.ts`,
      url: `http://localhost:${jiraStubPort}/health`,
      reuseExistingServer: true,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: apiServerCommand,
      // The API and web apps are launched as separate processes. These cwd
      // entries are the suite's ONLY ties to app implementation, and both stay
      // behind process + HTTP boundaries so the black-box contract holds.
      cwd: "../../apps/api",
      url: `${apiOrigin}/api/config`,
      reuseExistingServer: true,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: webServerCommand,
      cwd: "../../apps/web",
      url: `${appOrigin}/api/config`,
      reuseExistingServer: true,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
