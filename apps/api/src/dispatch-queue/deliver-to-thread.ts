/**
 * Deliver one message to an existing thread: into the run that is working on
 * it when the caller allows that and the run can take it, otherwise as the
 * thread's next turn on the thread gate (one run at a time per thread).
 *
 * The send route and `nudgeThreadTurn` both deliver through here, so a turn
 * written by a person, by the task board, or later by an automation is stored,
 * deduplicated and queued the same way.
 */

import { createHash } from "node:crypto";
import { PartEmitter } from "@/api/routes/decopilot/part-emitter";
import type { StudioContext } from "@/core/studio-context";
import { deliverLiveMessage, liveRunIdOf } from "@/harnesses/live-messages";
import type { Thread } from "@/storage/types";
import {
  enqueueThreadRun,
  type SerializableDispatchRunInput,
  type ThreadGateContext,
} from "./thread-gate-workflow";

type DeliverableMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  parts?: unknown[];
  metadata?: unknown;
};

/**
 * Deterministic JSON serialization with sorted object keys. Arrays keep
 * their original order; primitives are passed through as-is.
 *
 * Used by computeIdempotencyKey so that a re-serialized assistant
 * continuation message (approval / tool-output round) always hashes to the
 * same value regardless of the order in which JS inserted object keys at
 * runtime.
 */
function canonicalStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(v as object).sort();
  const pairs = keys.map(
    (k) =>
      `${JSON.stringify(k)}:${canonicalStringify((v as Record<string, unknown>)[k])}`,
  );
  return `{${pairs.join(",")}}`;
}

/**
 * Derive the workflowID idempotency key from the last request message.
 *
 * - User messages have a fresh id per turn, so the id itself is unique.
 * - Assistant messages are re-POSTed with the same id across approval /
 *   tool-output rounds in a single logical turn. Hashing the serialized
 *   message makes each round produce a distinct key while still letting
 *   a genuine network retry of an identical POST collapse onto the same
 *   workflow.
 */
export function computeIdempotencyKey(
  lastMsg: { id?: string; role: string } | undefined,
): string | undefined {
  if (!lastMsg) return undefined;
  if (lastMsg.role === "user" && lastMsg.id) return lastMsg.id;
  return createHash("sha1").update(canonicalStringify(lastMsg)).digest("hex");
}

export function shouldPersistRequestMessage(input: {
  alreadyPersisted: boolean;
  role: DeliverableMessage["role"];
}): boolean {
  if (!input.alreadyPersisted) return true;
  return input.role === "assistant";
}

export type DeliveryMode =
  /** The thread's next turn on the thread gate. */
  | "queue"
  /** Into the working sandbox run when it can take the message; queued otherwise. */
  | "live_or_queue";

export interface DeliverToThreadInput<M extends DeliverableMessage> {
  organizationId: string;
  thread: Thread;
  message: M;
  mode: DeliveryMode;
  /**
   * The sender and the run's agent and branch. Only the thread creator's
   * message goes into a working run (`deliverLiveMessage`). Read only in
   * `live_or_queue` mode.
   */
  live?: {
    userId: string;
    agentId: string;
    harnessId: string | null;
    runBranch: string;
    /** What goes into the run, for a message with parts only a chat shows;
     *  without it such a message is queued. */
    text?: string;
    /** Whether the run working now may take the message; any may when unset. */
    canJoin?: () => Promise<boolean>;
  };
  /**
   * What a message already stored under the same id means:
   * - `"once"`: a resend. A stored user turn is kept as it is (and a live
   *   retry goes to the run recorded on it); an assistant continuation round
   *   replaces its snapshot.
   * - `"always"`: write the message on every call.
   */
  persist: "once" | "always";
  /**
   * The gate workflow id, which collapses repeated deliveries of one turn.
   * Defaults to `thread-run:<threadId>:<idempotency key of the message>`.
   */
  workflowID?: string;
  source: ThreadGateContext["source"];
  /** Where to signal the queued run's end. A live delivery joins a run already going and arms nothing. */
  notify?: ThreadGateContext["notify"];
  /**
   * What the message becomes when it is queued instead of joining a run, for
   * parts only a turn of its own carries. Asked once: a message already
   * stored is queued as it was stored, so the stored row says what the
   * model gets.
   */
  whenQueued?: (message: M) => Promise<M>;
  /**
   * The dispatch request for the queued turn. Called after the message is
   * stored and only when it is queued.
   */
  buildRequest: (message: M) => Promise<SerializableDispatchRunInput>;
}

export type DeliverOutcome<M> =
  | { delivery: "live"; liveRunId: string | null; message: M }
  | { delivery: "queued"; workflowID: string; message: M };

/** The message with the parts and metadata stored under its id. */
async function asStored<M extends DeliverableMessage>(
  ctx: StudioContext,
  threadId: string,
  message: M,
): Promise<M> {
  const rows = await ctx.db
    .selectFrom("thread_message_parts")
    .select(["kind", "payload", "metadata"])
    .where("thread_id", "=", threadId)
    .where("message_id", "=", message.id)
    .orderBy("seq", "asc")
    .execute();
  return {
    ...message,
    parts: rows.filter((r) => r.kind !== "finish").map((r) => r.payload),
    metadata: rows.find((r) => r.kind === "finish")?.metadata ?? undefined,
  };
}

export async function deliverToThread<M extends DeliverableMessage>(
  ctx: StudioContext,
  input: DeliverToThreadInput<M>,
): Promise<DeliverOutcome<M>> {
  const { thread, organizationId } = input;
  const threadId = thread.id;
  let message = input.message;

  const live = input.mode === "live_or_queue" ? input.live : undefined;
  const readStored = input.persist === "once" || live !== undefined;
  const storedRows = readStored
    ? await ctx.db
        .selectFrom("thread_message_parts")
        .select(["kind", "metadata"])
        .where("thread_id", "=", threadId)
        .where("message_id", "=", message.id)
        .execute()
    : [];
  let alreadyPersisted = storedRows.length > 0;

  // One per write: a message written again with other parts numbers its rows
  // from 0, as the run that reads it does.
  const persist = (m: M) =>
    new PartEmitter({
      storage: ctx.storage.threads.messageParts(),
      orgId: organizationId,
      threadId,
      runId: threadId,
    }).emitRequestMessage(m);

  // Whatever the working run cannot take is queued below.
  if (live) {
    const attempt = await deliverLiveMessage({
      ctx,
      organizationId,
      thread,
      harnessId: live.harnessId,
      userId: live.userId,
      agentId: live.agentId,
      runBranch: live.runBranch,
      text: live.text,
      canJoin: live.canJoin,
      message,
      storedLiveRunId: alreadyPersisted
        ? liveRunIdOf(storedRows.find((row) => row.kind === "finish")?.metadata)
        : undefined,
      persist,
    });
    if (attempt.outcome === "delivered") {
      return {
        delivery: "live",
        liveRunId: liveRunIdOf(attempt.message.metadata),
        message: attempt.message,
      };
    }
    if (attempt.outcome === "queue-persisted") {
      message = attempt.message;
      // Stored as it was for the run: written again as its own turn.
      alreadyPersisted = !input.whenQueued;
    }
  }
  if (input.whenQueued) {
    message = alreadyPersisted
      ? await asStored(ctx, threadId, message)
      : await input.whenQueued(message);
  }

  // The run fence is not minted here: `claimRunFenceForDispatch` mints it
  // inside the gate's dispatch step, while this thread's partition slot is
  // held, so a turn queued behind a running one cannot replace its fence.
  const idempotencyKey = computeIdempotencyKey(message);
  const workflowID =
    input.workflowID ??
    (idempotencyKey ? `thread-run:${threadId}:${idempotencyKey}` : undefined);

  if (
    input.persist === "always" ||
    shouldPersistRequestMessage({ alreadyPersisted, role: message.role })
  ) {
    await persist(message);
  }

  const request = await input.buildRequest(message);
  const enqueued = await enqueueThreadRun(
    {
      threadId,
      request,
      source: input.source,
      ...(input.notify ? { notify: input.notify } : {}),
    },
    { workflowID },
  );
  return { delivery: "queued", workflowID: enqueued.workflowID, message };
}
