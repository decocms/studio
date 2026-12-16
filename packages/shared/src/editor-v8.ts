/**
 * The project's "Editor v8": with it on, agent runs in the project show a
 * connection tool called through the `decocms` CLI as that tool (so its MCP
 * App, e.g. the site editor, renders in chat), and the project's app views
 * pass its `org`/`site` to UI tools that declare them.
 *
 * It follows the "Blocks v8 site" switch (`metadata.blocksV8`,
 * `isBlocksV8Project`): one toggle for v8. The old `metadata.editorV8` key is
 * no longer read; it stays only until a cleanup migration removes it.
 * Anything with no project in hand reads it as off.
 */

import { isBlocksV8Project } from "./blocks-major";

/** The legacy project metadata key of the old "Editor v8" switch. */
export const EDITOR_V8_METADATA_KEY = "editorV8";

/** Whether the project has Editor v8: it is a Blocks v8 site. */
export function isEditorV8Project(
  metadata: object | null | undefined,
): boolean {
  return isBlocksV8Project(metadata);
}
