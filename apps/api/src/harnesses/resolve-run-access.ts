/**
 * The storage reads `runAccessFor` decides from. Everything comes from what
 * Studio stored (the thread's channel origin, the cards the thread runs for),
 * never from the request, so a retry or a durable resume gets the same scope
 * as the run it continues.
 */

import type { StudioContext } from "@/core/studio-context";
import { storedChannelOrigin } from "@/core/thread-channel-origin";
import {
  type RunAccess,
  type RunConversation,
  runAccessFor,
} from "@/harnesses/run-access";

export async function resolveRunAccess(
  ctx: StudioContext,
  args: {
    organization: { id: string; slug?: string; name?: string };
    thread: { id: string; metadata?: Record<string, unknown> | null };
    runClass: string | undefined;
  },
): Promise<RunAccess> {
  const { organization, thread, runClass } = args;
  const origins: (RunConversation | null)[] = [];
  const stored = storedChannelOrigin(thread.metadata);
  if (stored !== undefined) {
    origins.push(
      stored && {
        connectionId: stored.connection,
        conversationId: stored.conversation,
      },
    );
  }
  const cardIds = await ctx.storage.taskBoard.linkedTaskIds(
    thread.id,
    organization.id,
  );
  if (cardIds.length > 0) {
    // Every conversation on each card's path, not just the nearest: a card
    // filed under another conversation's epic, or one whose walk can't be
    // read to the top (null), gives a conflict and so an empty scope.
    const paths = await ctx.storage.taskBoard.conversationsOfItems(
      organization.id,
      cardIds,
    );
    for (const path of paths.values()) origins.push(...path);
  }
  const access = runAccessFor({
    organization,
    runClass,
    threadId: thread.id,
    origins,
    includeSameLabel: false,
  });
  const scope = access.conversations;
  if (scope) {
    const size = scope.conversations?.length ?? 0;
    if (size === 0) {
      console.warn(
        `[run-access] thread ${thread.id}: ${origins.length} channel origin(s) that disagree or can't be read; the run reads no channel data`,
      );
    } else {
      console.log(
        `[run-access] thread ${thread.id}: scoped to ${size} conversation(s), ${scope.labelValueIds?.length ?? 0} label value(s), canSend=${scope.canSend}`,
      );
    }
  }
  return access;
}
