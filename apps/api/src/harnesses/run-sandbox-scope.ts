/**
 * The sandbox of a conversation-scoped run: its own, never one an unscoped
 * run or another conversation's run used (mounted files, local disk and
 * caches all live in the sandbox), with its org filesystem narrowed to its
 * conversations and thread (`file-storage/run-fs-scope.ts`).
 */

import { createHash } from "node:crypto";
import type { OrgFsRunScope } from "@/file-storage/mount/provisioning";
import type { RunAccess } from "@/harnesses/run-access";

export interface SandboxRunScope extends OrgFsRunScope {
  /** Added to the sandbox's key: one per set of conversations and thread. */
  key: string;
}

/**
 * The scope a run's sandbox is keyed and mounted by, or undefined for a run
 * with no conversation scope, whose sandbox stays as it is. The thread is
 * part of the key because a scoped mount reaches one thread's outputs and
 * uploads. Entries that don't name a conversation (`<connId>:<convId>`) are
 * dropped: they reach nothing.
 */
export function sandboxRunScope(
  access: RunAccess,
  threadId: string,
): SandboxRunScope | undefined {
  if (!access.conversations) return undefined;
  const entries = [...new Set(access.conversations.conversations ?? [])]
    .filter((entry) => /^[^:]+:.+$/s.test(entry))
    .sort();
  const key = createHash("sha256")
    .update(JSON.stringify([entries, threadId]))
    .digest("hex")
    .slice(0, 16);
  return {
    key: `run-${key}`,
    conversations: entries.map((entry) => {
      const sep = entry.indexOf(":");
      return {
        connectionId: entry.slice(0, sep),
        conversationId: entry.slice(sep + 1),
      };
    }),
    threadId,
  };
}
