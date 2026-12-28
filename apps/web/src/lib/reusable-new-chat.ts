import type { Task } from "@/components/chat/task/types";
import { findLastThreadForAgent } from "@/lib/find-last-thread-for-agent";
import { threadRuntimeMatches } from "@/lib/thread-runtime-match";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import { isBlogDraftBranch } from "@decocms/shared/branch-name";

/**
 * The current user's existing empty "New chat" thread for this agent, or
 * undefined if they have none.
 *
 * `"New chat"` is the marker of a never-auto-titled thread — a thread gets
 * titled once it completes a *successful* turn. We do NOT gate on `status`
 * (a fresh empty thread can carry any/no status, and gating on `in_progress`
 * is what let duplicate empty chats pile up when the same agent was
 * re-selected). But title alone is too loose: a thread whose first message
 * FAILED keeps the "New chat" title forever, so we'd reuse a dead,
 * non-empty, runtime-locked thread — stranding the user on a broken
 * conversation. `harness_id` is pinned on the first message, so `!harness_id`
 * means the thread is genuinely empty. That excludes failed/in-flight threads
 * while still reusing real empty chats. `created_by` scopes the match to the
 * current user — the thread list is org-wide (it includes teammates' threads
 * for the activity view), so without this we'd reuse a teammate's empty "New
 * chat" and strand the user on a read-only thread that isn't theirs. Every
 * entry point that navigates to an agent (the breadcrumb picker, the org-home
 * resolver, the repo switcher, …) reuses this so re-selecting an agent focuses
 * its empty chat instead of minting another.
 *
 * Blog's drafts stay Blog's: a Blog draft is reused only from Blog
 * (`blogDrafts`), and Blog reuses nothing else. A Blog draft rarely gets a
 * message, so it would otherwise read as everyone's empty chat.
 */
export function findReusableNewChat(
  threads: Task[],
  agentId: string,
  userId: string | undefined,
  expectedRuntime?: ThreadRuntime,
  opts?: { blogDrafts?: boolean },
): Task | undefined {
  const blogDrafts = opts?.blogDrafts ?? false;
  return threads.find(
    (t) =>
      !t.hidden &&
      t.virtual_mcp_id === agentId &&
      t.created_by === userId &&
      t.title === "New chat" &&
      !t.harness_id &&
      isBlogDraftBranch(t.branch) === blogDrafts &&
      threadRuntimeMatches(t, expectedRuntime),
  );
}

export interface AgentEntryOpts {
  /** Production branch, excluded from drafts resume so entry never lands there. */
  baseBranch?: string;
  /** The branches of the drafts stamped `sandbox`, for a CMS entry to skip. */
  codeDrafts?: ReadonlySet<string>;
}

/**
 * The branches of the drafts a CMS entry can choose from, to look up which are
 * stamped `sandbox`. The newest first, up to the 100 one lookup takes.
 */
export function entryDraftBranches(
  threads: Task[],
  agentId: string,
  userId: string | undefined,
  baseBranch: string | undefined,
): string[] {
  const branches = threads
    .filter(
      (t) =>
        t.virtual_mcp_id === agentId && t.created_by === userId && !t.hidden,
    )
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .flatMap((t) => (t.branch && t.branch !== baseBranch ? [t.branch] : []));
  return [...new Set(branches)].slice(0, 100);
}

/**
 * Thread to land on when *entering* an agent.
 *
 * With a branch (repo agent): resume the last draft, never `baseBranch` (production), else `undefined` — the caller mints a fresh draft.
 * A CMS entry skips drafts stamped `sandbox`: Fast Preview renders production's
 * code, so it would hide the branch's code. The version list opens those in a
 * coding chat.
 * Branchless: resume the last thread (empty or not), never piling up empty chats.
 */
export function findAgentEntryThread(
  threads: Task[],
  agentId: string,
  userId: string | undefined,
  expectedRuntime: ThreadRuntime | undefined,
  hasBranch: boolean,
  opts?: AgentEntryOpts,
): Task | undefined {
  if (!hasBranch) {
    return (
      findLastThreadForAgent(threads, agentId, userId, expectedRuntime) ??
      undefined
    );
  }
  const codeDrafts = expectedRuntime === "cms" ? opts?.codeDrafts : undefined;
  const candidates = codeDrafts?.size
    ? threads.filter((t) => !t.branch || !codeDrafts.has(t.branch))
    : threads;
  return (
    findLastThreadForAgent(
      candidates,
      agentId,
      userId,
      expectedRuntime,
      opts?.baseBranch,
    ) ?? undefined
  );
}
