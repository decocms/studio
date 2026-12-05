/**
 * The project's "Editor v8" setting (`metadata.editorV8`): with it on, agent
 * runs in the project show a connection tool called through the `decocms`
 * CLI as that tool (so its MCP App, e.g. the site editor, renders in chat),
 * and the project's app views pass its `org`/`site` to UI tools that declare
 * them. Off by default; only a member who may manage the organization flips
 * it, with `editorV8` on `COLLECTION_VIRTUAL_MCP_UPDATE` (project settings,
 * Site). Anything with no project in hand reads it as off.
 */

/** The project metadata key that holds the setting. */
export const EDITOR_V8_METADATA_KEY = "editorV8";

/** Whether the project has "Editor v8" on. Only a strict `true` counts. */
export function isEditorV8Project(
  metadata: object | null | undefined,
): boolean {
  return (
    (metadata as Record<string, unknown> | null | undefined)?.[
      EDITOR_V8_METADATA_KEY
    ] === true
  );
}

/**
 * The site settings deco Editor keeps for an "Editor v8" project (its
 * `site_settings` tools): Studio shows them read-only and the update tool
 * refuses to change them, so Studio and the Editor never drift.
 */
export const EDITOR_V8_OWNED_METADATA_KEYS = [
  "previewServerUrl",
  "productionUrl",
  "fastPreviewInPlace",
] as const;

/**
 * Where a project's site settings are edited in deco Editor:
 * `<editor origin>/<org>/<site>/settings`, or the org's page when the project
 * has no site slug. Null without an Editor origin.
 */
export function editorSiteSettingsUrl(
  editorOrigin: string | null | undefined,
  orgSlug: string,
  siteSlug: string | null | undefined,
): string | null {
  if (!editorOrigin) return null;
  const org = encodeURIComponent(orgSlug);
  return siteSlug
    ? `${editorOrigin}/${org}/${encodeURIComponent(siteSlug)}/settings`
    : `${editorOrigin}/${org}`;
}
