/**
 * The project's "Editor v8" setting (`metadata.editorV8`, read by
 * `isEditorV8Project`). Flipped only with `editorV8` on
 * `COLLECTION_VIRTUAL_MCP_UPDATE` (project settings, Site), by a member who
 * may manage the organization (`org:manage`, i.e. may call
 * ORGANIZATION_SETTINGS_UPDATE) — the same members who could flip the org
 * flag it replaces. Every client metadata write of the key is refused.
 */

import {
  EDITOR_V8_METADATA_KEY,
  isEditorV8Project,
} from "@decocms/shared/editor-v8";
import { ForbiddenError } from "../../core/access-control";
import type { StudioContext } from "../../core/studio-context";

/** Turning "Editor v8" on or off needs `org:manage`. */
export async function requireOrgManageForEditorV8Switch(
  ctx: StudioContext,
): Promise<void> {
  if (!(await ctx.access.can("ORGANIZATION_SETTINGS_UPDATE"))) {
    throw new ForbiddenError(
      'Only members who can manage the organization can turn "Editor v8" on or off',
    );
  }
}

/**
 * Refuses a client metadata write that would set or clear the setting. A
 * write that echoes the stored value passes; the key is then stripped like
 * the other server-managed ones.
 */
export function refuseEditorV8MetadataWrite(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined,
): void {
  if (!incoming || !Object.hasOwn(incoming, EDITOR_V8_METADATA_KEY)) return;
  if (isEditorV8Project(incoming) === isEditorV8Project(existing)) return;
  throw new ForbiddenError(
    `metadata.${EDITOR_V8_METADATA_KEY} is the "Editor v8" setting: set it with \`editorV8\` (project settings, Site), never through metadata`,
  );
}

/** The single-key metadata patch that turns it `on` or off, or null when it already is. */
export function editorV8SwitchPatch(
  existing: Record<string, unknown> | null | undefined,
  on: boolean,
): { set: Record<string, unknown>; unset: string[] } | null {
  if (isEditorV8Project(existing) === on) return null;
  return on
    ? { set: { [EDITOR_V8_METADATA_KEY]: true }, unset: [] }
    : { set: {}, unset: [EDITOR_V8_METADATA_KEY] };
}
