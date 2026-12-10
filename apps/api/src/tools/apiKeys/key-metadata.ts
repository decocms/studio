import { RUN_SCOPE_METADATA_FIELD } from "@/core/run-scope";

/**
 * Key metadata fields that narrow what a key may do. A key created by a key
 * carries its parent's, whatever the input says: without them the child would
 * be wider than the key that made it. A new narrowing field belongs here.
 */
export const INHERITED_KEY_METADATA_FIELDS = [
  "channelsScope",
  RUN_SCOPE_METADATA_FIELD,
] as const;

/** The narrowing fields `metadata` holds, to spread over a key's metadata. */
export function inheritedKeyMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  for (const field of INHERITED_KEY_METADATA_FIELDS) {
    if (metadata?.[field] !== undefined) inherited[field] = metadata[field];
  }
  return inherited;
}
