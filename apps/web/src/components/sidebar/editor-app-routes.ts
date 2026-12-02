/**
 * Editor v8: the project sidebar's Apps rows that open the deco Editor MCP App
 * instead of Studio's native view.
 *
 * Gated on the `editor_v8` org flag AND the org having a connection to the
 * Editor MCP (found by its URL origin, never by id). Without either, every row
 * stays native — the flag-off sidebar is unchanged.
 */

import { DEFAULT_MCP_APP_URL_ORIGINS } from "@decocms/shared/mcp-apps/app-url";
import { formatPinnedViewTabId } from "@/layouts/main-panel-tabs/tab-id";

/** The Editor's app tool: it opens the project's v8 site. */
export const EDITOR_APP_TOOL = "open_site_editor";

/**
 * Sidebar row → Editor section (`SECTIONS` in the editor's `web/editor.tsx`),
 * which the app reads from `hostContext.view`. Hosting has no Editor section,
 * so it stays native.
 */
export const EDITOR_VIEW_BY_SIDEBAR_ROW: Readonly<Record<string, string>> = {
  "site-editor": "editor",
  calendar: "calendar",
  experiments: "experiments",
  assets: "assets",
  releases: "releases",
};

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
