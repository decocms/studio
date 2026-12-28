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

/** A caller can't mark a key of their own as the organization's. */
export function refuseOrgConnectionPurpose(
  metadata: Record<string, unknown> | undefined,
): void {
  if (metadata?.purpose === ORG_CONNECTION_KEY_PURPOSE) {
    throw new Error(
      `The purpose "${ORG_CONNECTION_KEY_PURPOSE}" is reserved for the organization's own key.`,
    );
  }
}
