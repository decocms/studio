/**
 * Which Studio threads a run's conversation scope reads. A thread names no
 * conversation itself; it reaches one through a card it is linked to, and
 * the card through its path (`conversationsOfItems`). A scoped run reads its
 * own thread and the threads of cards it sees that belong to a conversation;
 * every other thread, one on no card included, answers as an unknown id.
 */

import { runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import type { ItemConversation } from "@/storage/task-board";
import { runScopeViewOf } from "../task-board/run-scope-filter";

/**
 * The conversation a thread records about itself, keyed by thread id. None
 * does yet: this is where a thread's own channel origin will be read.
 */
async function conversationsRecordedOnThreads(
  _ctx: StudioContext,
  _threadIds: readonly string[],
): Promise<Map<string, ItemConversation>> {
  return new Map();
}

/**
 * The threads of `threadIds` a run's scope hides. Empty for a caller without
 * a run scope. A constant number of queries whatever the number of ids.
 */
export async function threadsHiddenByRunScope(
  ctx: StudioContext,
  threadIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const organizationId = ctx.organization?.id;
  const scope = runScopeFromApiKey(ctx.auth.apiKey?.metadata, organizationId);
  if (!scope || threadIds.length === 0) return new Set();
  // No organization reads nothing, as a scope that can't be checked.
  if (!organizationId) return new Set(threadIds);
  const own = ctx.auth.boundThreadId;
  const rest = [...new Set(threadIds)].filter((id) => id !== own);
  if (rest.length === 0) return new Set();

  const visible = new Set<string>();
  const recorded = await conversationsRecordedOnThreads(ctx, rest);
  if (recorded.size > 0) {
    const read = await ctx.storage.channels.conversationsInScope(
      organizationId,
      [...recorded.values()],
      scope,
    );
    for (const [threadId, c] of recorded) {
      if (read.has(`${c.connectionId}\u0000${c.conversationId}`)) {
        visible.add(threadId);
      }
    }
  }

  const linked = await ctx.storage.taskBoard.linkedTaskIdsOfThreads(
    rest,
    organizationId,
  );
  const view = await runScopeViewOf(ctx, organizationId, [
    ...new Set([...linked.values()].flat()),
  ]);
  for (const [threadId, itemIds] of linked) {
    // A card of no conversation is visible, but says nothing about a
    // conversation the thread serves: it doesn't open the thread.
    if (itemIds.some((id) => view?.tied.has(id) && !view.hidden.has(id))) {
      visible.add(threadId);
    }
  }
  return new Set(rest.filter((id) => !visible.has(id)));
}

/** Whether a run's scope hides this thread. */
export async function threadHiddenByRunScope(
  ctx: StudioContext,
  threadId: string,
): Promise<boolean> {
  return (await threadsHiddenByRunScope(ctx, [threadId])).size > 0;
}

/**
 * Refuses filing a card under another when a thread linked to it is one a
 * run's scope hides: moving a card into a conversation's tree would open its
 * threads to the run that moved it.
 */
export async function assertMoveOpensNoThread(
  ctx: StudioContext,
  organizationId: string,
  itemId: string,
): Promise<void> {
  if (!runScopeFromApiKey(ctx.auth.apiKey?.metadata, organizationId)) return;
  const threadIds = await ctx.storage.taskBoard.linkedThreadIds(
    itemId,
    organizationId,
  );
  if ((await threadsHiddenByRunScope(ctx, threadIds)).size > 0) {
    throw new Error(
      "This key is limited to its conversations: it can't move a card linked to a thread it doesn't read.",
    );
  }
}
