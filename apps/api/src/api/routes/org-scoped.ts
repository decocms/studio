import { createFeedbackRoutes } from "./feedback";
import { Hono } from "hono";
import { createVoiceRoutes } from "./voice";
import type { VoiceSessions } from "@/voice/sessions";
import type { MiddlewareHandler } from "hono";
import type { NatsConnection } from "@nats-io/nats-core";
import type { AutomationEventDispatcher } from "@/automations/automation-event-dispatcher";
import type { CancelBroadcast } from "@/api/routes/decopilot/cancel-broadcast";
import type { RunRegistry } from "@/api/routes/decopilot/run-registry";
import type { StreamBuffer } from "@/api/routes/decopilot/stream-buffer";
import type { SSEEvent } from "@/event-bus";
import type { KVStorage } from "@/storage/kv";
import type { TriggerCallbackTokenStorage } from "@/storage/trigger-callback-tokens";
import { enforceOrgBlock } from "../middleware/enforce-org-block";
import { resolveOrgFromPath } from "../middleware/resolve-org-from-path";
import type { Env } from "../hono-env";

import { createAutomationWebhookRoutes } from "./automation-webhooks";
import { createBoardMcpRoutes } from "./board-mcp";
import { createDecoSitesOrgRoutes } from "./deco-sites";
import { createHostingRoutes } from "./hosting";
import { createMonitorRoutes } from "./monitor";
import { createOrderMonitorRoutes } from "./order-monitor";
import { createDevAssetsRoutes } from "./dev-assets";
import { createCredentialVaultRoutes } from "./credential-vault";
import { createDownstreamTokenRoutes } from "./downstream-token";
import { createSandboxSignInRoutes } from "./sandbox-sign-in";
import { createGitProviderRoutes } from "./git-providers";
import { createWordpressConnectRoutes } from "./wordpress-connect";
import { createFileUploadRoutes } from "./file-uploads";
import { createKVRoutes } from "./kv";
import { createOrgFsRoutes } from "./org-fs";
import { createOrgNoticeRoutes } from "./org-notice";
import { createOrgScopedWellKnownProtectedResourceRoutes } from "./oauth-proxy";
import { createSsoRoutes } from "./org-sso";
import { createProxyRoutes } from "./proxy";
import { createSelfRoutes } from "./self";
import { createThreadMcpRoutes, THREAD_MCP_PATHS } from "./thread-mcp";
import { createHomeNextActionsRoutes } from "./home-next-actions";
import { createReportsShareRoutes } from "./reports-share";
import { createInternalRepositoryRoutes } from "./internal-repositories";
import { createOrganizationNoticeServiceRoutes } from "./organization-notices-service";
import { createChannelAccountServiceRoutes } from "./channel-accounts-service";
import { createChannelEventsRoutes } from "./channels-events";
import { createChannelFilesRoutes } from "./channels-files";
import { createTaskBoardImportRoutes } from "./task-board-import";
import { createTaskBoardResolveRoutes } from "./task-board-resolve";
import { createObjectStorageRoutes } from "./object-storage";
import { createThreadOutputsRoutes } from "./thread-outputs";
import { createToolsRestRoutes } from "./tools-rest";
import { createTriggerCallbackRoutes } from "./trigger-callback";
import { createVirtualMcpRoutes } from "./virtual-mcp";
import { createSandboxRoutes } from "./sandbox-proxy";
import { createDecofileRoutes } from "./decofile";
import { createShortLinkCreateRoutes } from "./short-links";

interface OrgScopedDeps {
  voiceSessions: VoiceSessions;
  kvStorage: KVStorage;
  /**
   * Decopilot dispatch primitives — required by the preset-task `/start`
   * route, which kicks an agent run server-side and returns the taskId
   * for the FE to navigate to. The same trio is wired into
   * `createDecopilotRoutes` in app.ts; threading them through here lets
   * server-initiated runs share the JetStream pump + cancel reactor +
   * run registry the chat path uses.
   */
  runRegistry: RunRegistry;
  streamBuffer: StreamBuffer;
  sseHub: { emit(orgId: string, event: SSEEvent): void };
  cancelBroadcast: CancelBroadcast;
  tokenStorage: TriggerCallbackTokenStorage;
  automationEventDispatcher: AutomationEventDispatcher;
  /** Whether dev-only routes should be mounted (no S3 → DevObjectStorage). */
  mountDevAssets: boolean;
  /** mcpAuth middleware (defined in app.ts; must be applied under the new MCP prefixes). */
  mcpAuth: MiddlewareHandler<Env>;
  /**
   * OAuth-proxy handler (defined in app.ts). Mounted under
   * `/api/:org/oauth-proxy/:connectionId/*` and inherits cross-org enforcement
   * from `resolveOrgFromPath` (the handler additionally checks that the
   * connection's `organization_id` matches the resolved org).
   */
  oauthProxyHandler: MiddlewareHandler<Env>;
  /**
   * SSE events handler (defined in app.ts). Mounted at
   * `GET /api/:org/watch`.
   */
  watchHandler: MiddlewareHandler<Env>;
  /**
   * Better-Auth-served Protected Resource Metadata for the gateway-style MCP
   * URL family. Mounted at
   * `/api/:org/mcp/:gateway?/:connectionId/.well-known/oauth-protected-resource/*`.
   */
  betterAuthProtectedResourceHandler: MiddlewareHandler<Env>;
  /**
   * Shared NATS connection accessor (null until connected). Powers the org-fs
   * `/changes?wait=1` long-poll + post-write wake-up nudge.
   */
  getNatsConnection: () => NatsConnection | null;
}

export const createOrgScopedApi = (deps: OrgScopedDeps) => {
  const app = new Hono<Env>();

  // EVERY route in this sub-app gets org resolved from :org path param
  app.use("*", resolveOrgFromPath);
  // Blocked orgs (see core/org-notice-gate) lose their control-plane writes.
  app.use("*", enforceOrgBlock);

  app.route("/", createFeedbackRoutes());

  // --- Routes that don't need extra middleware ---
  app.route("/", createVoiceRoutes(deps.voiceSessions));
  app.route("/", createDownstreamTokenRoutes()); // /api/:org/connections/:connectionId/oauth-token
  app.route("/", createSandboxSignInRoutes()); // /api/:org/connections/:connectionId/sandbox-sign-in
  app.route("/", createGitProviderRoutes()); // /api/:org/git-providers/:type/connect
  app.route("/", createWordpressConnectRoutes()); // /api/:org/wordpress/{connect,callback}
  app.route("/", createCredentialVaultRoutes()); // /api/:org/vault/connections/:connectionId/access-token
  app.route("/", createTaskBoardImportRoutes()); // /api/:org/internal/task-board/import — service-token batch import
  app.route("/", createTaskBoardResolveRoutes()); // /api/:org/internal/task-board/resolve, service-token call for cards whose Deco Score check passes
  app.route("/", createReportsShareRoutes()); // /api/:org/internal/commerce-diagnostic/share-invite — service-token share invite
  app.route("/", createOrganizationNoticeServiceRoutes()); // /api/:org/internal/organization-notices
  app.route("/", createChannelAccountServiceRoutes()); // /api/:org/internal/channel-accounts
  app.route("/", createChannelEventsRoutes()); // /api/:org/channels/connections/:connectionId/{events,uploads} — a channel worker's own token; /api/channels/ingest (app.ts) needs no path
  app.route("/", createChannelFilesRoutes()); // /api/:org/channels/connections/:connectionId/files — a virtual connection's attachments and pictures
  app.route("/", createInternalRepositoryRoutes()); // /api/:org/internal/repositories/... — service-token repository reads
  app.route("/", createThreadOutputsRoutes()); // /api/:org/threads/:threadId/outputs
  app.route("/tools", createToolsRestRoutes()); // /api/:org/tools[/:toolName] — REST builtin-tool dispatch
  app.route("/", createObjectStorageRoutes()); // /api/:org/object-storage/*
  app.route("/", createKVRoutes({ kvStorage: deps.kvStorage }));
  app.route("/", createShortLinkCreateRoutes()); // /api/:org/short-links
  app.route("/", createFileUploadRoutes()); // /api/:org/file-configs/:id/upload
  app.route(
    "/fs",
    createOrgFsRoutes({ getConnection: deps.getNatsConnection }),
  ); // /api/:org/fs/:volume/...
  app.route("/sandbox", createSandboxRoutes()); // /api/:org/sandbox/:virtualMcpId/:branch/*
  app.route("/decofile", createDecofileRoutes()); // /api/:org/decofile/:virtualMcpId/:branch[/*] — sandbox-less Fast Preview CMS
  app.route("/", createHomeNextActionsRoutes());
  app.route("/", createOrgNoticeRoutes()); // /api/:org/notice — the org's pinned billing notice
  app.route("/deco-sites", createDecoSitesOrgRoutes()); // /api/:org/deco-sites
  app.route("/hosting", createHostingRoutes()); // /api/:org/hosting/:site/...
  app.route("/monitor", createMonitorRoutes()); // /api/:org/monitor/:site/cdn/data — native CDN analytics, direct ClickHouse
  app.route("/order-monitor", createOrderMonitorRoutes()); // /api/:org/order-monitor/stores[/:connectionId/{day,pushes}] — store order flow, customer lake
  app.route("/sso", createSsoRoutes()); // /api/:org/sso/* (renamed from /api/org-sso)
  app.route(
    "/",
    createTriggerCallbackRoutes({
      tokenStorage: deps.tokenStorage,
      automationEventDispatcher: deps.automationEventDispatcher,
    }),
  ); // /api/:org/trigger-callback
  app.route("/webhooks", createAutomationWebhookRoutes()); // /api/:org/webhooks/:triggerId[/:token]
  if (deps.mountDevAssets) {
    app.route("/dev-assets", createDevAssetsRoutes({ orgFromPath: true }));
  }

  // --- MCP routes need mcpAuth in addition to resolveOrgFromPath ---
  // Order matters (preserve from legacy): virtual-mcp → self → proxy
  app.use("/mcp/:connectionId?", deps.mcpAuth);
  // The single-segment matcher above does not cover the deeper UI-resource GET.
  app.use("/mcp/:connectionId/ui-resource", deps.mcpAuth);
  app.use("/mcp/gateway/:virtualMcpId?", deps.mcpAuth);
  app.use("/mcp/virtual-mcp/:virtualMcpId?", deps.mcpAuth);
  app.use("/mcp/self", deps.mcpAuth);
  app.use("/mcp/board/:projectIds", deps.mcpAuth);
  for (const path of THREAD_MCP_PATHS) {
    app.use(`${path}/:threadId`, deps.mcpAuth);
  }

  // OAuth Protected-Resource discovery for connection MCPs (resource-relative
  // shape). Expands to
  // `/api/:org/mcp/:connectionId/.well-known/oauth-protected-resource`, which
  // is what the proxy's WWW-Authenticate `resource_metadata` header points to.
  // The well-known *prefix* shape lives outside this sub-app — see app.ts.
  // Must mount BEFORE the catch-all proxy routes so the well-known suffix wins.
  app.route("/", createOrgScopedWellKnownProtectedResourceRoutes());

  // Better-Auth Protected Resource Metadata for the gateway-style URL family.
  // Mounted BEFORE the proxy routes for the same reason.
  app.get(
    "/mcp/:gateway?/:connectionId/.well-known/oauth-protected-resource/*",
    deps.betterAuthProtectedResourceHandler,
  );

  // Aggregate (Decopilot) MCP endpoint at `/api/:org/mcp` has no connectionId,
  // so its OAuth resource is Studio itself — the Better Auth MCP authorization
  // server (with Dynamic Client Registration). This lets external MCP clients
  // (e.g. Claude Desktop) register their own redirect_uri and log in against
  // Studio, instead of the connection `oauth-proxy` which only accepts Studio's
  // own origin. Mounted BEFORE the proxy catch-all so the well-known suffix is
  // not swallowed as a `:connectionId`.
  app.get(
    "/mcp/.well-known/oauth-protected-resource",
    deps.betterAuthProtectedResourceHandler,
  );

  // Before the proxy catch-all, whose `/mcp/:connectionId` would otherwise
  // swallow `thread` as a connection id.
  for (const path of THREAD_MCP_PATHS) {
    app.route(path, createThreadMcpRoutes());
  }
  app.route("/mcp/board", createBoardMcpRoutes()); // /api/:org/mcp/board[/:projectIds]
  app.route("/mcp", createVirtualMcpRoutes());
  app.route("/mcp/self", createSelfRoutes());
  app.route("/mcp", createProxyRoutes());

  // --- Inline routes migrated from app.ts (Task 15) ---
  // OAuth proxy under the org-scoped prefix; resolveOrgFromPath has run, so
  // the handler can enforce cross-org access (connection.organization_id
  // must match the resolved org).
  app.all("/oauth-proxy/:connectionId/*", deps.oauthProxyHandler);

  // SSE events: GET /watch streams.
  app.get("/watch", deps.watchHandler);

  return app;
};
