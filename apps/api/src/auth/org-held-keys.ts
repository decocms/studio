/**
 * API keys the organization holds, whoever made them. Any other key is its
 * owner's, and stops with their membership (`authenticateRequest`).
 */
import {
  SHARE_KEY_FEED_TOOL,
  SHARE_KEY_SEND_TOOL,
  SHARE_KEY_TOOLS,
} from "@/tools/channels/share-key-tools";
import type { Permission } from "../storage/types";

/** Marks the key of the organization's own connection (`seedOrgDb`). */
export const ORG_CONNECTION_KEY_PURPOSE = "default-org-connections";

/**
 * Whether a key outlives its owner's membership:
 *
 * - The key of the organization's own connection, which nobody is shown.
 * - A channel share key: other organizations use it, and whoever may share
 *   lists and revokes it. One that runs any other tool is a person's key,
 *   whatever its metadata says.
 */
export function isOrgHeldKey(key: {
  metadata?: Record<string, unknown> | null;
  permissions?: Permission | null;
}): boolean {
  if (key.metadata?.purpose === ORG_CONNECTION_KEY_PURPOSE) return true;
  if (key.metadata?.channelsScope === undefined || !key.permissions) {
    return false;
  }
  const shareTools = [
    ...SHARE_KEY_TOOLS,
    SHARE_KEY_FEED_TOOL,
    SHARE_KEY_SEND_TOOL,
  ];
  return Object.entries(key.permissions).every(
    ([resource, tools]) =>
      resource === "self" && tools.every((tool) => shareTools.includes(tool)),
  );
}

/** The metadata `isOrgHeldKey` goes by. Only Studio sets it. */
function orgMarks(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return {
    ...(metadata?.purpose === ORG_CONNECTION_KEY_PURPOSE
      ? { purpose: ORG_CONNECTION_KEY_PURPOSE }
      : {}),
    ...(metadata?.channelsScope !== undefined
      ? { channelsScope: metadata.channelsScope }
      : {}),
  };
}

/**
 * The metadata a caller may store on a key. A mark the stored key has stays
 * as it is (without its scope, a share key would read the whole
 * organization); one it doesn't have is refused.
 */
export function callerKeyMetadata(
  input: Record<string, unknown> | undefined,
  stored?: Record<string, unknown> | null,
): Record<string, unknown> {
  const kept = orgMarks(stored);
  const added = Object.keys(orgMarks(input)).filter((mark) => !(mark in kept));
  if (added.length > 0) {
    throw new Error(
      `Only Studio marks a key as the organization's: remove ${added.join(" and ")} from its metadata.`,
    );
  }
  return { ...input, ...kept };
}
