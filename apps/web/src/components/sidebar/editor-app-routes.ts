/**
 * Editor v8: the project sidebar's Apps rows that open the deco Editor MCP App
 * instead of Studio's native view.
 *
 * Gated on the `editor_v8` org flag AND the org having a connection to the
 * Editor MCP (found by its URL origin, never by id). Without either, every row
 * stays native — the flag-off sidebar is unchanged.
 */

import { DEFAULT_MCP_APP_URL_ORIGINS } from "@decocms/shared/mcp-apps/app-url";
import {
  editorConnectionOrigin,
  getEditorConnectionId,
} from "@decocms/shared/sdk";
import { formatPinnedViewTabId } from "@/layouts/main-panel-tabs/tab-id";

/** The Editor's app tool: it opens the project's v8 site. */
const EDITOR_APP_TOOL = "open_site_editor";

/**
 * Sidebar row → Editor section (`SECTIONS` in the editor's `web/editor.tsx`),
 * which the app reads from `hostContext.view`. Rows not listed stay native.
 * `content` is the Apps row that stands in for the Site Editor's Content tab
 * (the app hides its own tabs inside Studio); `monitor` and `settings` are the
 * project's destination rows (see {@link editorDestinationRoute}).
 */
export const EDITOR_VIEW_BY_SIDEBAR_ROW: Readonly<Record<string, string>> = {
  "site-editor": "editor",
  content: "content",
  calendar: "calendar",
  experiments: "experiments",
  blog: "blog",
  assets: "assets",
  releases: "releases",
  hosting: "hosting",
  monitor: "monitoring",
  settings: "settings",
};

/** The project destination rows (Monitor, Settings) the Editor covers. */
const EDITOR_DESTINATION_ROWS: ReadonlySet<string> = new Set([
  "monitor",
  "settings",
]);

interface ConnectionLike {
  id: string;
  connection_url?: string | null;
  connection_type?: string;
}

/**
 * The org's connection to the Editor MCP: an HTTP connection whose URL origin
 * is an allowed MCP App origin (`mcpAppUrlOrigins`, default
 * {@link DEFAULT_MCP_APP_URL_ORIGINS}) and whose path is the MCP endpoint.
 */
export function findEditorConnection(
  connections: readonly ConnectionLike[] | undefined,
  allowedOrigins: readonly string[] | undefined,
): string | null {
  const origins = allowedOrigins ?? DEFAULT_MCP_APP_URL_ORIGINS;
  for (const connection of connections ?? []) {
    if (connection.connection_type === "VIRTUAL") continue;
    if (!connection.connection_url) continue;
    let url: URL;
    try {
      url = new URL(connection.connection_url);
    } catch {
      continue;
    }
    if (!origins.includes(url.origin)) continue;
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return connection.id;
    }
  }
  return null;
}

/**
 * The well-known deco Editor connection id (`editor_<orgId>`), which the API
 * resolves only with `editor_v8` on — so call this only when the flag is on.
 * Null when the allowlist names no editor origin (the API serves none then).
 */
export function wellKnownEditorConnection(
  organizationId: string | null | undefined,
  allowedOrigins: readonly string[] | undefined,
): string | null {
  if (!organizationId) return null;
  return editorConnectionOrigin(allowedOrigins ?? DEFAULT_MCP_APP_URL_ORIGINS)
    ? getEditorConnectionId(organizationId)
    : null;
}

export interface EditorAppRoute {
  /** The app view's tab id (`app:<connection>:<tool>`). */
  panel: string;
  /** The Editor section, sent as the `view` search param. */
  view: string;
}

/** Where a sidebar row goes with editor v8, or null to keep it native. */
export function editorAppRoute(
  rowKey: string,
  editorV8: boolean,
  editorConnectionId: string | null | undefined,
): EditorAppRoute | null {
  if (!editorV8 || !editorConnectionId) return null;
  const view = EDITOR_VIEW_BY_SIDEBAR_ROW[rowKey];
  if (!view) return null;
  return {
    panel: formatPinnedViewTabId(editorConnectionId, EDITOR_APP_TOOL),
    view,
  };
}

/** Whether a rerouted row is the one on screen: same app tab and same view.
 *  No `view` is the Editor's default section, so the Site Editor row. */
export function isEditorAppRowActive(
  route: EditorAppRoute,
  activeTabId: string | undefined,
  activeView: unknown,
): boolean {
  return activeTabId === route.panel && (activeView ?? "editor") === route.view;
}

/**
 * Where a project's destination row (Monitor, Settings) goes with editor v8,
 * or null to keep its native page. Only a Blocks v8 site's project: any other
 * project's Monitor and Settings are not a site's, so they stay native.
 */
export function editorDestinationRoute(
  rowKey: string,
  editorConnectionId: string | null | undefined,
  blocksV8Site: boolean,
): EditorAppRoute | null {
  if (!blocksV8Site || !EDITOR_DESTINATION_ROWS.has(rowKey)) return null;
  return editorAppRoute(rowKey, true, editorConnectionId);
}
