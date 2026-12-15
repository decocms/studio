/**
 * A run key's conversation scope: the channel conversations a run may read
 * and, with `canSend`, post to. Stored in the key's metadata as a signed
 * grant bound to the organization and the key's expiry, because
 * `API_KEY_CREATE` spreads caller-supplied metadata into a key: a value
 * Studio did not sign narrows to nothing, never to what it names.
 */

import { z } from "zod";
import { mintSignedGrant, readSignedGrant } from "@/core/signed-grant";
import type { ChannelRunReadScope } from "@/storage/channels";

/** The key metadata field the signed scope is stored under. */
export const RUN_SCOPE_METADATA_FIELD = "runScope";

/** One conversation: connection ids never hold `:` (`conversationEpicKey`). */
const ConversationEntry = z
  .string()
  .max(1024)
  .regex(/^[^:]+:.+$/s);

const RunScopeGrantSchema = z.object({
  conversations: z.array(ConversationEntry).max(200),
  labelValueIds: z.array(z.string().min(1).max(100)).max(50),
  canSend: z.boolean(),
  organizationId: z.string().min(1),
  expiresAt: z.number(),
});

export interface RunScopeInput {
  conversations?: { connectionId: string; conversationId: string }[];
  labelValueIds?: string[];
  canSend: boolean;
}

export type RunScope = ChannelRunReadScope & { canSend: boolean };

const NOTHING: RunScope = {
  kind: "run",
  conversations: [],
  labelValueIds: [],
  canSend: false,
};

/** The signed value `RUN_SCOPE_METADATA_FIELD` holds. */
export function mintRunScopeGrant(
  scope: RunScopeInput,
  organizationId: string,
  expiresAt: number,
): string {
  return mintSignedGrant({
    conversations: (scope.conversations ?? []).map(
      (c) => `${c.connectionId}:${c.conversationId}`,
    ),
    labelValueIds: scope.labelValueIds ?? [],
    canSend: scope.canSend,
    organizationId,
    expiresAt,
  });
}

/**
 * The run scope a key's metadata carries, or null when it carries none. One
 * that is unsigned, forged, expired, malformed or another organization's
 * reads nothing and sends nothing.
 */
export function runScopeFromApiKey(
  metadata: Record<string, unknown> | null | undefined,
  organizationId: string | undefined,
  now: number = Date.now(),
): RunScope | null {
  const raw = metadata?.[RUN_SCOPE_METADATA_FIELD];
  if (raw === undefined) return null;
  if (typeof raw !== "string") return NOTHING;
  const grant = RunScopeGrantSchema.safeParse(readSignedGrant(raw));
  if (
    !grant.success ||
    grant.data.organizationId !== organizationId ||
    grant.data.expiresAt <= now
  ) {
    return NOTHING;
  }
  return {
    kind: "run",
    conversations: grant.data.conversations.map((entry) => {
      const sep = entry.indexOf(":");
      return {
        connectionId: entry.slice(0, sep),
        conversationId: entry.slice(sep + 1),
      };
    }),
    labelValueIds: grant.data.labelValueIds,
    canSend: grant.data.canSend,
  };
}
