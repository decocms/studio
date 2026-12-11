/**
 * What one sandbox run may reach, derived from what started it. The run's org,
 * its key's org and the orgs its `decocms` CLI holds a token for are all read
 * from this, so widening or narrowing a run's access is a change here rather
 * than at every place that used to take the org off the context.
 */

import type { RunScopeInput } from "@/core/run-scope";

/** One org a run acts in. `fs` is its access to that org's filesystem. */
export interface RunAccessOrg {
  id: string;
  slug?: string;
  name?: string;
  fs: "read" | "write";
}

/**
 * Which channel conversations a run sees and whether it may post to them.
 * Each conversation is `<connectionId>:<conversationId>`.
 */
export interface RunConversationScope {
  conversations?: string[];
  labelValueIds?: string[];
  canSend: boolean;
}

export interface RunAccess {
  /** The org the run is dispatched in: its thread, key and sandbox live here. */
  host: RunAccessOrg;
  /** Every org the run reaches, the host included. */
  orgs: RunAccessOrg[];
  /** Absent: no conversation scope, the run sees what its key allows. */
  conversations?: RunConversationScope;
}

/** One channel conversation, as Studio's channels storage keys it. */
export interface RunConversation {
  connectionId: string;
  conversationId: string;
}

/** What started the run: the inputs its access is decided from. */
export interface RunTrigger {
  organization: { id: string; slug?: string; name?: string };
  /** `runMetadata.runClass`: set by the board and by triggered runs. */
  runClass: string | undefined;
  threadId: string;
  /**
   * Every channel conversation the run comes from, read from storage: the
   * thread's stored origin and every conversation on the path of each card
   * the thread runs for. null for one that can't be read.
   */
  origins?: readonly (RunConversation | null)[];
  /**
   * Also read the conversations sharing a label with the origin. Explicit so
   * no trigger widens a scope by default; none sets it yet.
   */
  includeSameLabel: boolean;
  /** The origin conversation's label value ids, used with `includeSameLabel`. */
  originLabelValueIds?: readonly string[];
}

/**
 * The access a run's trigger justifies: its host org alone, with write
 * access to its filesystem. A run that comes from one channel conversation
 * is limited to it and may post there; one whose origins disagree, or can't
 * be read, reads no channel data at all. A run from no conversation has no
 * scope, which is what every run had before this spec existed.
 */
export function runAccessFor(trigger: RunTrigger): RunAccess {
  const { id, slug, name } = trigger.organization;
  const host: RunAccessOrg = { id, slug, name, fs: "write" };
  const origins = trigger.origins ?? [];
  if (origins.length === 0) return { host, orgs: [host] };
  const keys = new Set(origins.map(conversationKey));
  const [only] = keys;
  if (keys.size !== 1 || only === null || only === undefined) {
    return {
      host,
      orgs: [host],
      conversations: { conversations: [], canSend: false },
    };
  }
  return {
    host,
    orgs: [host],
    conversations: {
      conversations: [only],
      canSend: true,
      ...(trigger.includeSameLabel
        ? { labelValueIds: [...(trigger.originLabelValueIds ?? [])] }
        : {}),
    },
  };
}

/**
 * Whether a run with this access may start on a harness. A conversation scope
 * lives on the run's key, so only a sandbox-hosted harness, which reaches
 * Studio through that key alone, keeps to it; hosted Decopilot calls Studio's
 * tools in-process and through its agent's connections, which carry none.
 */
export function harnessKeepsRunAccess(
  access: RunAccess,
  sandboxHosted: boolean,
): boolean {
  return !access.conversations || sandboxHosted;
}

/** `<connectionId>:<conversationId>`, or null when it can't be one. */
function conversationKey(c: RunConversation | null): string | null {
  if (!c || !c.connectionId || c.connectionId.includes(":")) return null;
  if (!c.conversationId) return null;
  return `${c.connectionId}:${c.conversationId}`;
}

/** A scoped run's scope as a run key carries it; undefined for none. */
export function runScopeInputOf(access: RunAccess): RunScopeInput | undefined {
  const scope = access.conversations;
  if (!scope) return undefined;
  return {
    conversations: (scope.conversations ?? []).map((entry) => {
      const sep = entry.indexOf(":");
      return {
        connectionId: entry.slice(0, sep),
        conversationId: entry.slice(sep + 1),
      };
    }),
    ...(scope.labelValueIds ? { labelValueIds: scope.labelValueIds } : {}),
    canSend: scope.canSend,
  };
}
