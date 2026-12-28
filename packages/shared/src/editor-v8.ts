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
