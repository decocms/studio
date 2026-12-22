import { useCurrentProjectEditorV8 } from "@/hooks/use-editor-v8-project";
import { cn } from "@decocms/ui/lib/utils.ts";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMCPReadResource, useUiResourceHtml } from "@/sdk";
import type {
  McpUiDisplayMode,
  McpUiHostContext,
  McpUiMessageRequest,
  McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { injectCSP } from "@decocms/shared/mcp-apps/csp-injector";
import { permissionsToAllow } from "@decocms/shared/mcp-apps/permissions";
import {
  allowedMcpAppUrl,
  readMcpAppUrl,
} from "@decocms/shared/mcp-apps/app-url";
import type { McpUiResourceCsp } from "@decocms/shared/mcp-apps/types";
import { authClient } from "@/lib/auth-client";
import { type McpHostProject, useAppBridge } from "./use-app-bridge.ts";
import { acceptsEditorFlows } from "./editor-app-flows.ts";
import { track } from "../lib/posthog-client";
import { usePreferences } from "../hooks/use-preferences.ts";
import { usePublicConfigOptional } from "../hooks/use-public-config.ts";

// Module-level dedup so a given MCP app resource fires `mcp_app_opened` at
// most once per page session. Different resources still fire their own events.
const openedMcpApps = new Set<string>();

// ---------------------------------------------------------------------------
// useResourceHtml — client-side CSP injection for the JSON-RPC read path
// ---------------------------------------------------------------------------

type ReadResourceData = {
  contents?: Array<{
    text?: string;
    _meta?: { ui?: { csp?: McpUiResourceCsp; permissions?: unknown } };
  }>;
};

function useResourceHtml(
  data: ReadResourceData | undefined,
): { html: string; allow: string; appUrl: string | null } | null {
  const content = data?.contents?.[0];
  if (!content || !("text" in content) || !content.text) return null;
  const ui = content._meta?.ui;
  return {
    html: injectCSP(content.text, { resourceCsp: ui?.csp }),
    allow: permissionsToAllow(ui?.permissions),
    appUrl: readMcpAppUrl(content._meta),
  };
}

/**
 * The URL to load the app from instead of `srcdoc`: only with the current
 * project's "Editor v8" on (off with no project), and only when the resource's advertised `_meta["deco/appUrl"]`
 * has an origin in the deployment allowlist (`/api/config`
 * `mcpAppUrlOrigins`). Null otherwise, and the frame renders as before.
 */
function useAllowedAppUrl(appUrl: string | null | undefined): string | null {
  const editorV8 = useCurrentProjectEditorV8();
  const origins = usePublicConfigOptional()?.mcpAppUrlOrigins;
  if (!editorV8) return null;
  return allowedMcpAppUrl(appUrl, origins)?.url ?? null;
}

/**
 * The frame for an app loaded by URL. `allow-same-origin` is safe here: the
 * URL's origin is an allowlisted origin distinct from Studio's, so the app
 * gets its own origin (not ours), which its nested frames need to pass their
 * `frame-ancestors`. Exported for tests.
 */
export const URL_FRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads";

/**
 * The URL frame's `allow`: what the resource declared, plus `clipboard-write`.
 * The frame is cross-origin, so without it every `navigator.clipboard.writeText`
 * in the app (e.g. the Editor's "Copy" URL buttons) rejects. Safe to grant: the
 * origin is allowlisted, and the feature only writes on a user gesture.
 * Exported for tests.
 */
export function urlFrameAllow(allow: string): string {
  if (allow.includes("clipboard-write")) return allow;
  return allow ? `${allow}; clipboard-write` : "clipboard-write";
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface MCPAppRendererProps {
  resourceURI: string;
  orgId?: string;
  /** The project the app is opened in, surfaced as hostContext.project. */
  project?: McpHostProject;
  /**
   * When both `orgSlug` and `connectionId` are provided, the HTML is fetched
   * via the cacheable GET endpoint (browser HTTP-caches it, ETag-revalidated,
   * CSP injected server-side). Otherwise it falls back to the JSON-RPC
   * `resources/read` path via `client`.
   */
  orgSlug?: string;
  connectionId?: string;
  toolInfo?: McpUiHostContext["toolInfo"];
  toolInput?: Record<string, unknown>;
  toolResult?: CallToolResult;
  displayMode?: McpUiDisplayMode;
  minHeight?: number;
  maxHeight?: number;
  client: Client;
  onMessage?: (params: McpUiMessageRequest["params"]) => void;
  onUpdateModelContext?: (
    params: McpUiUpdateModelContextRequest["params"],
  ) => void;
  onTeardown?: () => void;
  onRequestDisplayMode?: (
    mode: McpUiDisplayMode,
  ) => McpUiDisplayMode | Promise<McpUiDisplayMode>;
  className?: string;
}

// ---------------------------------------------------------------------------
// Frame — shared presentation + app bridge (identical for both data paths)
// ---------------------------------------------------------------------------

function MCPAppFrame({
  html,
  appUrl,
  allow,
  uri,
  orgId,
  project,
  toolInfo,
  toolInput,
  toolResult,
  displayMode = "inline",
  minHeight = 150,
  maxHeight = 600,
  client,
  onMessage,
  onUpdateModelContext,
  onTeardown,
  onRequestDisplayMode,
  className,
}: Omit<MCPAppRendererProps, "resourceURI" | "orgSlug" | "connectionId"> & {
  html: string | null;
  /** The resource's advertised app URL (see {@link useAllowedAppUrl}). */
  appUrl?: string | null;
  /** iframe `allow` for the capabilities the resource declares. */
  allow: string;
  uri: string;
}) {
  // Fire mcp_app_opened once per (page session × resource URI) — render-time
  // dedupe via module Set.
  if (uri && !openedMcpApps.has(uri)) {
    openedMcpApps.add(uri);
    track("mcp_app_opened", {
      resource_uri: uri,
      display_mode: displayMode,
      tool_name: toolInfo?.tool?.name ?? null,
    });
  }

  // Feed Studio's UI language into the iframe's host context so the embedded
  // MCP app localizes to match Studio (not the raw browser locale). Reactive:
  // changing the language re-renders here, useAppBridge detects the new locale
  // and pushes a host-context-changed notification to the live iframe.
  const [preferences] = usePreferences();

  // Logged-in user → hostContext.user, so an app can attribute edits / cursors.
  const { data: session } = authClient.useSession();
  const sessionUser = session?.user;
  const user = sessionUser
    ? {
        id: sessionUser.id,
        name: sessionUser.name,
        email: sessionUser.email,
        avatarUrl: sessionUser.image ?? undefined,
      }
    : undefined;

  const srcUrl = useAllowedAppUrl(appUrl);

  const { height, isLoading, error, iframeRef } = useAppBridge({
    client,
    displayMode,
    minHeight,
    maxHeight,
    orgId,
    project,
    user,
    locale: preferences.language,
    toolInfo,
    toolInput,
    toolResult,
    // Only the Editor app loaded by URL: its transport is pinned to an
    // allowlisted origin, which a srcdoc frame's is not.
    acceptsEditorFlows: acceptsEditorFlows(srcUrl, toolInfo?.tool.name),
    onMessage,
    onUpdateModelContext,
    onTeardown,
    onRequestDisplayMode,
  });

  if (!html) return null;

  if (error) {
    return (
      <div
        className={cn(
          "flex items-center justify-center p-4 text-destructive bg-destructive/10 rounded-lg",
          className,
        )}
      >
        <span className="text-sm">{error}</span>
      </div>
    );
  }

  const toolName = toolInfo?.tool.name;

  return (
    <div
      className={cn("relative w-full overflow-hidden rounded-lg", className)}
      style={
        displayMode !== "fullscreen" ? { height: `${height}px` } : undefined
      }
    >
      {isLoading && (
        <div className="absolute inset-0 flex items-center justify-center bg-background z-10">
          <div className="flex items-center gap-2 text-muted-foreground">
            <Spinner className="size-4" />
            <span className="text-sm">Loading app...</span>
          </div>
        </div>
      )}
      {srcUrl ? (
        <iframe
          // A distinct key: switching between srcdoc and URL mounts a fresh
          // frame (and bridge), so the sandbox flags apply from its first load.
          key={`url:${srcUrl}`}
          ref={iframeRef}
          src={srcUrl}
          sandbox={URL_FRAME_SANDBOX}
          allow={urlFrameAllow(allow)}
          className={cn("w-full h-full border-0", isLoading && "invisible")}
          title={`MCP App: ${toolName ?? uri}`}
        />
      ) : (
        <iframe
          key="srcdoc"
          ref={iframeRef}
          srcDoc={html}
          // `allow-same-origin` is deliberately absent: this frame renders HTML
          // from a third-party MCP server via `srcDoc`, which inherits OUR origin.
          // With scripts enabled that would be a full sandbox escape — the app
          // bridge uses postMessage, which needs no same-origin.
          sandbox="allow-scripts allow-forms allow-popups allow-downloads"
          // Only what the resource declared in `_meta.ui.permissions` (e.g. the
          // mic for dictation); nothing when it declares none.
          allow={allow || undefined}
          className={cn("w-full h-full border-0", isLoading && "invisible")}
          title={`MCP App: ${toolName ?? uri}`}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Data paths
// ---------------------------------------------------------------------------

// Cacheable GET path: browser HTTP-caches the (server-CSP-injected) HTML.
function MCPAppRendererViaGet({
  resourceURI,
  orgSlug,
  connectionId,
  ...frameProps
}: MCPAppRendererProps & { orgSlug: string; connectionId: string }) {
  const html = useUiResourceHtml({
    orgSlug,
    connectionId,
    uri: resourceURI,
    staleTime: 30_000,
  });
  return (
    <MCPAppFrame
      html={html.data.html}
      appUrl={html.data.appUrl ?? null}
      allow={html.data.allow}
      uri={resourceURI}
      {...frameProps}
    />
  );
}

// JSON-RPC `resources/read` path (CSP injected client-side). Used wherever the
// caller can't supply orgSlug + connectionId.
function MCPAppRendererViaClient({
  resourceURI,
  ...frameProps
}: MCPAppRendererProps) {
  const { data } = useMCPReadResource({
    client: frameProps.client,
    uri: resourceURI,
    staleTime: 30_000,
  });
  const resource = useResourceHtml(data);
  return (
    <MCPAppFrame
      html={resource?.html ?? null}
      appUrl={resource?.appUrl ?? null}
      allow={resource?.allow ?? ""}
      uri={resourceURI}
      {...frameProps}
    />
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function MCPAppRenderer(props: MCPAppRendererProps) {
  if (props.orgSlug && props.connectionId) {
    return (
      <MCPAppRendererViaGet
        {...props}
        orgSlug={props.orgSlug}
        connectionId={props.connectionId}
      />
    );
  }
  return <MCPAppRendererViaClient {...props} />;
}
