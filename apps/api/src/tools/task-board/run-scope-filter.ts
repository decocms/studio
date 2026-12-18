import { runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";

/**
 * The items a run's conversation scope hides: conversation epics and the
 * cards of a conversation it doesn't read. Cards of no conversation stay.
 * Empty for a caller without a run scope.
 */
export async function hiddenByRunScope(
  ctx: StudioContext,
  organizationId: string,
  itemIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const scope = runScopeFromApiKey(
    ctx.auth.apiKey?.metadata,
    ctx.organization?.id,
  );
  if (!scope || itemIds.length === 0) return new Set();
  const tied = await ctx.storage.taskBoard.conversationsOfItems(
    organizationId,
    itemIds,
  );
  if (tied.size === 0) return new Set();
  const named = [...tied.values()].flatMap((c) => (c ? [c] : []));
  const read = await ctx.storage.channels.conversationsInScope(
    organizationId,
    named,
    scope,
  );
  return new Set(
    [...tied]
      .filter(
        ([, c]) =>
          !c || !read.has(`${c.connectionId}\u0000${c.conversationId}`),
      )
      .map(([id]) => id),
  );
}
