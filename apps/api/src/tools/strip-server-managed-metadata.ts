import { BLOCKS_V8_METADATA_KEY } from "@decocms/shared/blocks-major";
import { DECO_ANALYTICS_METADATA_KEY } from "@decocms/shared/deco-analytics";
import { EDITOR_V8_METADATA_KEY } from "@decocms/shared/editor-v8";

/**
 * Metadata keys only the server writes. A client write (the settings form,
 * an agent's tool call) can neither set nor clobber them.
 * - `sandboxMap`: the per-user sandbox handles.
 * - `blocksV8`: the "Blocks v8 site" switch, which an org admin flips with
 *   the update tool's `blocksV8` field (tools/virtual/blocks-v8-switch.ts).
 * - `editorV8`: the project's "Editor v8" setting, flipped with the update
 *   tool's `editorV8` field (tools/virtual/editor-v8-switch.ts).
 * - `decoAnalytics`: a site deco doesn't host's analytics registration; a
 *   client that could rewrite its id could read another site's traffic.
 * - `releases`: the drafts, before `project_drafts`. An old tab still sends it.
 */
const SERVER_MANAGED_KEYS = [
  "sandboxMap",
  BLOCKS_V8_METADATA_KEY,
  EDITOR_V8_METADATA_KEY,
  DECO_ANALYTICS_METADATA_KEY,
  "releases",
] as const;

type ServerManagedKey = (typeof SERVER_MANAGED_KEYS)[number];

export function stripServerManagedMetadata<T extends Record<string, unknown>>(
  metadata: T | null | undefined,
): Omit<T, ServerManagedKey> | null | undefined {
  if (!metadata) return metadata;
  const sanitized: Record<string, unknown> = { ...metadata };
  for (const key of SERVER_MANAGED_KEYS) delete sanitized[key];
  return sanitized as Omit<T, ServerManagedKey>;
}

/**
 * A client's metadata write over a project that already has metadata: the
 * client's keys replace the stored ones, except that the server-managed keys
 * are neither taken from the client nor lost with the replaced object.
 */
export function replaceClientMetadata(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (incoming === null) return metadataKeptOnClear(existing);
  const next: Record<string, unknown> = {
    ...stripServerManagedMetadata(incoming),
  };
  for (const key of SERVER_MANAGED_KEYS) {
    if (existing?.[key] !== undefined) next[key] = existing[key];
  }
  return next;
}

/**
 * What survives a client clearing the project's metadata (`metadata: null`):
 * the server-managed keys plus the immutable site slug. Null when there is
 * nothing to keep.
 */
export function metadataKeptOnClear(
  existing: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!existing) return null;
  const kept: Record<string, unknown> = {};
  for (const key of [...SERVER_MANAGED_KEYS, "siteSlug"]) {
    if (existing[key]) kept[key] = existing[key];
  }
  return Object.keys(kept).length > 0 ? kept : null;
}
