import { runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import { TaskBoardHierarchyError } from "@/storage/task-board";

/**
 * How a run's conversation scope sees these items: `hidden` are the ones
 * with a conversation on their path it doesn't read (or can't name), `tied`
 * every one with a conversation on its path. Null for a caller without a run
 * scope.
 */
export async function runScopeViewOf(
  ctx: StudioContext,
  organizationId: string,
  itemIds: readonly string[],
): Promise<{ hidden: Set<string>; tied: Set<string> } | null> {
  const scope = runScopeFromApiKey(
    ctx.auth.apiKey?.metadata,
    ctx.organization?.id,
  );
  if (!scope) return null;
  if (itemIds.length === 0) return { hidden: new Set(), tied: new Set() };
  const paths = await ctx.storage.taskBoard.conversationsOfItems(
    organizationId,
    itemIds,
  );
  const named = [...paths.values()].flat().flatMap((c) => (c ? [c] : []));
  const read =
    named.length > 0
      ? await ctx.storage.channels.conversationsInScope(
          organizationId,
          named,
          scope,
        )
      : new Set<string>();
  // Every conversation on the path must be read: an in-scope card filed
  // under another conversation's epic still belongs to that conversation.
  const hidden = new Set(
    [...paths]
      .filter(([, path]) =>
        path.some(
          (c) => !c || !read.has(`${c.connectionId}\u0000${c.conversationId}`),
        ),
      )
      .map(([id]) => id),
  );
  return { hidden, tied: new Set(paths.keys()) };
}

/**
 * The items a run's conversation scope hides: conversation epics and the
 * cards of a conversation it doesn't read, at any depth. Cards of no
 * conversation stay. Empty for a caller without a run scope.
 */
export async function hiddenByRunScope(
  ctx: StudioContext,
  organizationId: string,
  itemIds: readonly string[],
): Promise<ReadonlySet<string>> {
  return (
    (await runScopeViewOf(ctx, organizationId, itemIds))?.hidden ?? new Set()
  );
}

/** The error the board tools give for an id that isn't there. */
const itemNotFound = (id: string): Error =>
  new Error(`Task board item not found: ${id}`);

/** The error a create or move under an unknown parent gives. */
export const parentNotFound = (id: string): Error =>
  new TaskBoardHierarchyError(`Parent card not found: ${id}`);

/**
 * Refuses a write that names an item a run's scope hides, with the error the
 * tool gives for an unknown id, so a hidden card's existence doesn't leak.
 * A no-op for a caller without a run scope.
 */
export async function assertVisibleToRunScope(
  ctx: StudioContext,
  organizationId: string,
  itemIds: readonly (string | null | undefined)[],
  notFound: (id: string) => Error = itemNotFound,
): Promise<void> {
  const ids = itemIds.filter((id): id is string => !!id);
  const hidden = await hiddenByRunScope(ctx, organizationId, ids);
  const first = ids.find((id) => hidden.has(id));
  if (first) throw notFound(first);
}
