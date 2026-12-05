/**
 * The project's "Editor v8" setting (`metadata.editorV8`, read by
 * `isEditorV8Project`). Flipped only with `editorV8` on
 * `COLLECTION_VIRTUAL_MCP_UPDATE` (project settings, Site), by a member who
 * may manage the organization (`org:manage`, i.e. may call
 * ORGANIZATION_SETTINGS_UPDATE) — the same members who could flip the org
 * flag it replaces. Every client metadata write of the key is refused.
 */

import {
  resolvePreviewServerUrl,
  sanitizeSiteUrl,
} from "@decocms/shared/deco-site-production-url";
import {
  EDITOR_V8_METADATA_KEY,
  EDITOR_V8_OWNED_METADATA_KEYS,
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

type EditorOwnedKey = (typeof EDITOR_V8_OWNED_METADATA_KEYS)[number];

function sameOwnedValue(
  key: EditorOwnedKey,
  existing: Record<string, unknown> | null | undefined,
  next: unknown,
): boolean {
  if (key === "fastPreviewInPlace") {
    return (next === true) === (existing?.[key] === true);
  }
  const url = (v: unknown) => sanitizeSiteUrl(typeof v === "string" ? v : null);
  if (url(next) === url(existing?.[key])) return true;
  // The settings form seeds `previewServerUrl` from the legacy
  // `productionUrl` (resolvePreviewServerUrl) and echoes it back on save.
  return (
    key === "previewServerUrl" &&
    url(next) ===
      resolvePreviewServerUrl(
        existing as Parameters<typeof resolvePreviewServerUrl>[0],
      )
  );
}

/**
 * With "Editor v8" on (stored, or turned on by this same call), deco Editor
 * owns the site settings in {@link EDITOR_V8_OWNED_METADATA_KEYS}: a client
 * metadata write that would change one is refused. Echoing the stored value
 * passes, so the settings form's whole-metadata saves keep working.
 */
export function refuseEditorOwnedMetadataWrite(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined,
  editorV8: boolean | undefined,
): void {
  if (!(editorV8 ?? isEditorV8Project(existing))) return;
  if (incoming === undefined) return;
  const changed = EDITOR_V8_OWNED_METADATA_KEYS.filter((key) =>
    incoming === null
      ? !sameOwnedValue(key, existing, undefined)
      : Object.hasOwn(incoming, key) &&
        !sameOwnedValue(key, existing, incoming[key]),
  );
  if (changed.length === 0) return;
  throw new ForbiddenError(
    `This project has "Editor v8" on, so deco Editor owns its site settings: ${changed.join(", ")} can't be changed in Studio. Change them in deco Editor (Settings, or the \`update_site_settings\` tool).`,
  );
}
