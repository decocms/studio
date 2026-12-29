import type { McpHostProject } from "@/mcp-apps/use-app-bridge.ts";

/**
 * The project context a UI tool declares in its input schema, as arguments:
 * `org` and `site` are sent only when the schema names them, since most tools
 * drop or refuse a key they do not know.
 */
export function projectToolArgs(
  inputSchema: Record<string, unknown> | undefined,
  project: McpHostProject,
): Record<string, string> {
  const properties = inputSchema?.properties;
  if (
    typeof properties !== "object" ||
    properties === null ||
    Array.isArray(properties)
  ) {
    return {};
  }
  return {
    ...("org" in properties && { org: project.org }),
    ...("site" in properties && project.site && { site: project.site }),
  };
}

/** The project context an app view sends, only with editor v8; `site` only from an explicit `metadata.siteSlug`; `view` only from the sidebar's `?view=`; `draft` only once a coding session's draft is wired (`useCodingSessionDraft`). */
export function projectAppContext(
  editorV8: boolean,
  orgSlug: string,
  siteSlug: string | null | undefined,
  view?: string,
  draft?: string,
): McpHostProject | undefined {
  if (!editorV8) return undefined;
  return {
    org: orgSlug,
    ...(siteSlug && { site: siteSlug }),
    ...(view && { view }),
    ...(draft && { draft }),
  };
}
