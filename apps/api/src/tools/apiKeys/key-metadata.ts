/**
 * Key metadata fields that narrow what a key may do. A key created by a key
 * carries its parent's, whatever the input says: without them the child would
 * be wider than the key that made it. A new narrowing field belongs here.
 *
 * - `channelsScope`: a channels share key's conversations.
 * - `threadGrant`: the thread a run's key is bound to (`threadIdFromApiKey`).
 *   Signed with its own expiry, so a copy binds the child the same way.
 */
export const INHERITED_KEY_METADATA_FIELDS = [
  "channelsScope",
  "threadGrant",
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
