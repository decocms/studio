/**
 * Studio's part in Dex's DM automation: the founder's chat shows "typing…"
 * while the run works, and a turn whose run failed runs again
 * (`dm-turn-retry.ts`). What Dex says, it sends itself, with send_message;
 * Studio never sends its text, not even when a run fails.
 *
 * Only Studio's own turns (`chmsg-…`): a run the channels worker posted on
 * the thread (an event, a replay) is the worker's.
 */

import type { Kysely } from "kysely";
import type { RunEndStatus } from "@/api/routes/decopilot/run-notify";
import { dexUserId } from "@/auth/bot-role";
import type { Database } from "@/storage/types";
import { dexDmChat } from "./dm-channel";
import type { DmTurnRetryInput } from "./dm-turn-retry";

interface DmRun {
  /** The thread. */
  runId: string;
  fenceToken: string;
  /** The message the run answers. */
  turnId?: string;
}

/** The projector's and the thread gate's hooks for Dex's DM automation.
 *  None throws. */
export function createDmAnswerer(deps: {
  db: Kysely<Database>;
  /** "typing…" in the chat, on the message being answered (`showDmTyping`). */
  showTyping: (chat: string, messageId: string) => Promise<void>;
  /** Run a failed turn again (`retryDmTurn`): once per turn. */
  retryTurn: (turn: DmTurnRetryInput) => Promise<void>;
}): {
  /** The run is working: "typing…" on the chat's newest message it took. */
  onRunProgress: (run: DmRun) => Promise<void>;
  onRunEnded: (run: DmRun & { status: RunEndStatus }) => Promise<void>;
  /** The run failed before it started: no projector ends it. */
  onSetupFailed: (run: {
    runId: string;
    turnId?: string;
    error: string;
  }) => Promise<void>;
} {
  const chatOf = async (run: { runId: string; turnId?: string }) => {
    if (!run.turnId?.startsWith("chmsg-")) return null;
    const dexId = await dexUserId(deps.db);
    return dexId ? dexDmChat(deps.db, dexId, run.runId) : null;
  };

  /** This run's thread was settled as failed, whatever its stream ended on
   *  (a cancel or the reaper lands first). */
  const settledFailed = async (run: DmRun) => {
    const thread = await deps.db
      .selectFrom("threads")
      .select("id")
      .where("id", "=", run.runId)
      .where("run_fence_token", "=", run.fenceToken)
      .where("status", "=", "failed")
      .executeTakeFirst();
    return !!thread;
  };

  const retry = async (
    run: { runId: string; turnId?: string },
    failure?: DmTurnRetryInput["failure"],
  ) => {
    const chat = await chatOf(run);
    if (!chat || !run.turnId) return;
    await deps.retryTurn({
      organizationId: chat.to.organizationId,
      threadId: run.runId,
      turnId: run.turnId,
      ...(failure ? { failure } : {}),
    });
  };

  return {
    onRunProgress: async (run) => {
      try {
        const chat = await chatOf(run);
        if (!chat) return;
        const newest = await deps.db
          .selectFrom("channel_segment_messages as m")
          .innerJoin("channel_segments as s", "s.id", "m.segment_id")
          .select("m.message_id")
          .where("s.thread_id", "=", run.runId)
          .where("s.trigger_id", "=", chat.triggerId)
          .orderBy("m.created_at", "desc")
          .limit(1)
          .executeTakeFirst();
        if (!newest) return;
        await deps.showTyping(chat.to.conversationId, newest.message_id);
      } catch (err) {
        // Told again in a few seconds.
        console.warn("[channels] direct chat typing not shown", err);
      }
    },
    onRunEnded: async (run) => {
      try {
        if (!run.turnId?.startsWith("chmsg-")) return;
        if (run.status === "failed" || (await settledFailed(run))) {
          await retry(run);
        }
      } catch (err) {
        console.error("[channels] direct chat failed turn not run again", err);
      }
    },
    onSetupFailed: async (run) => {
      try {
        await retry(run, { kind: "error", errorText: run.error });
      } catch (err) {
        console.error("[channels] direct chat failed turn not run again", err);
      }
    },
  };
}
