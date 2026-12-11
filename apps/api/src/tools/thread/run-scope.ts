/**
 * Which Studio threads a run's conversation scope reads. A bot chat names its
 * conversation itself (`metadata.channel_origin`); any other thread reaches
 * one through a card it is linked to, and the card through its path
 * (`conversationsOfItems`). A scoped run reads its own thread, the bot chats
 * of its conversations and the threads of cards it sees that belong to a
 * conversation; every other thread, one on no card included, answers as an
 * unknown id.
 */

import { runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import type { ItemConversation } from "@/storage/task-board";
import { runScopeViewOf } from "../task-board/run-scope-filter";

/**
 * The conversation a thread records about itself (its stored channel origin),
 * keyed by thread id; null for one that can't be read.
 */
async function conversationsRecordedOnThreads(
  ctx: StudioContext,
  threadIds: readonly string[],
): Promise<Map<string, ItemConversation | null>> {
  const found = new Map<string, ItemConversation | null>();
  const origins = await ctx.storage.threads.channelOriginsOf(threadIds);
  for (const [threadId, origin] of origins) {
    found.set(
      threadId,
      origin && {
        connectionId: origin.connection,
        conversationId: origin.conversation,
      },
    );
  }
  return found;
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

  const recorded = await conversationsRecordedOnThreads(ctx, rest);
  const named = [...recorded.values()].flatMap((c) => (c ? [c] : []));
  const read =
    named.length > 0
      ? await ctx.storage.channels.conversationsInScope(
          organizationId,
          named,
          scope,
        )
      : new Set<string>();

  const linked = await ctx.storage.taskBoard.linkedTaskIdsOfThreads(
    rest,
    organizationId,
  );
  const view = await runScopeViewOf(ctx, organizationId, [
    ...new Set([...linked.values()].flat()),
  ]);
  const visible = new Set<string>();
  for (const threadId of rest) {
    const itemIds = linked.get(threadId) ?? [];
    if (recorded.has(threadId)) {
      // A chat that names its conversation is decided by it: an in-scope card
      // doesn't open another conversation's chat, and a hidden card on it
      // closes one of this conversation.
      const c = recorded.get(threadId);
      if (
        c &&
        read.has(`${c.connectionId}\u0000${c.conversationId}`) &&
        !itemIds.some((id) => view?.hidden.has(id))
      ) {
        visible.add(threadId);
      }
    } else if (
      // A card of no conversation is visible, but says nothing about a
      // conversation the thread serves: it doesn't open the thread.
      itemIds.some((id) => view?.tied.has(id) && !view.hidden.has(id))
    ) {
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
