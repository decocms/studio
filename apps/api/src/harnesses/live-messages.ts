/**
 * A message sent while a hosted sandbox run is working, delivered into that
 * run instead of queued as the next turn.
 *
 * The path: the messages route persists the user row (once, with the target
 * run in `metadata.liveRunId`), then posts the text to the daemon of the run's
 * sandbox (`POST /_sandbox/runs/:runId/messages`). The daemon answers only after
 * the harness took it into the running turn. The harness then emits a
 * `data-live-message` part at the point the model read it, which is where the
 * chat shows the message. Anything that cannot be delivered — the run just
 * ended, the pod refuses — is stripped of its `liveRunId` and queued exactly as
 * before, so nothing is lost. Unless that run's answer shows the model read it
 * (the same part): the daemon's word was lost, not the message.
 */

import type { RepositoryBinding } from "@decocms/shared/sdk";
import { sleep } from "@decocms/shared/std";
import { sql } from "kysely";
import type { StudioContext } from "@/core/studio-context";
import { getAgentSandboxProvider } from "@/sandbox/lifecycle";
import type { Thread } from "@/storage/types";
import { findRecordedSandbox } from "@/tools/sandbox/recorded-sandbox";
import { resolveSandboxBranchForThread } from "@/tools/sandbox/thread-repo";
import { resolveEffectiveStudioPackVirtualMcp } from "@/tools/virtual/studio-pack";
import { LIVE_MESSAGE_PART } from "./live-message-part";

/** Longest text a live message may carry; a longer one is queued instead. */
const MAX_LIVE_MESSAGE_CHARS = 32_000;

/** The daemon run a turn's harness runs as: one per turn, keyed by its fence. */
export function daemonRunId(threadId: string, fenceToken: string): string {
  return `${threadId}:${fenceToken}`;
}

/**
 * The text a message carries into a running turn, or null when it cannot go
 * live: only text travels on the harness's input, so a message with a file or
 * any other part is queued, where the whole message reaches the model.
 */
function liveMessageText(message: {
  role: string;
  parts?: ReadonlyArray<{ type?: string; text?: unknown }>;
}): string | null {
  if (message.role !== "user") return null;
  const parts = message.parts ?? [];
  if (parts.length === 0) return null;
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type !== "text" || typeof part.text !== "string") return null;
    texts.push(part.text);
  }
  return sendableText(texts.join("\n"));
}

const sendableText = (text: string): string | null =>
  text.trim().length === 0 || text.length > MAX_LIVE_MESSAGE_CHARS
    ? null
    : text;

/** Whether a run's stored answer shows the model read the message. */
async function modelRead(
  ctx: StudioContext,
  threadId: string,
  messageId: string,
): Promise<boolean> {
  const part = await ctx.db
    .selectFrom("thread_message_parts")
    .select("id")
    .where("thread_id", "=", threadId)
    .where("role", "=", "assistant")
    .where(sql<string>`payload->>'type'`, "=", LIVE_MESSAGE_PART)
    .where(sql<string>`payload->'data'->>'messageId'`, "=", messageId)
    .limit(1)
    .executeTakeFirst();
  return part !== undefined;
}

/** The run a persisted message was delivered into, from its metadata. */
export function liveRunIdOf(metadata: unknown): string | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const value = (metadata as { liveRunId?: unknown }).liveRunId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

type LiveMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  parts?: unknown[];
  metadata?: unknown;
};

function withLiveRunId<M extends LiveMessage>(
  message: M,
  liveRunId: string | null,
): M {
  const { liveRunId: _drop, ...rest } =
    typeof message.metadata === "object" && message.metadata !== null
      ? (message.metadata as Record<string, unknown>)
      : {};
  return {
    ...message,
    metadata: liveRunId ? { ...rest, liveRunId } : rest,
  };
}

/**
 * How long each attempt has; one refused sooner waits out the rest, so a run
 * still starting is asked at 0, 5 and 15s. The last outlasts the daemon's own
 * wait for the runner's ack (30s), and the 50s total fits the chat's 60s POST
 * timeout. Cutting an earlier one short is safe: the daemon keeps the message
 * by id, so the next attempt shares its wait instead of sending it again.
 */
const LIVE_MESSAGE_ATTEMPTS_MS = [5_000, 10_000, 35_000];

/**
 * Hand a message to the harness running `runId`. True only when the daemon says
 * the running turn took it; every other answer — no such run, a turn that is
 * finishing, an unreachable pod — is false. Idempotent per message id on the
 * daemon side.
 */
async function postDaemonLiveMessage(
  provider: Pick<
    Awaited<ReturnType<typeof getAgentSandboxProvider>>,
    "proxyDaemonRequest"
  >,
  handle: string,
  runId: string,
  message: { id: string; text: string },
  timeoutMs: number,
): Promise<boolean> {
  try {
    const res = await provider.proxyDaemonRequest(
      handle,
      `/_sandbox/runs/${encodeURIComponent(runId)}/messages`,
      {
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (res.ok) return true;
    console.warn("[live-messages] daemon refused", {
      runId,
      status: res.status,
      detail: (await res.text().catch(() => "")).slice(0, 200),
    });
    return false;
  } catch (err) {
    console.warn("[live-messages] daemon unreachable", {
      runId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * The sandbox the thread's run is in, found the way dispatch provisions it but
 * never provisioning one: a run that is working already has its pod.
 */
export async function liveRunSandbox(
  ctx: StudioContext,
  args: {
    threadId: string;
    agentId: string;
    runBranch: string;
    organizationId: string;
  },
): Promise<string | null> {
  const virtualMcp = await ctx.storage.virtualMcps.findById(args.agentId);
  // Client-supplied agentId; findById alone doesn't prove org ownership.
  if (!virtualMcp || virtualMcp.organization_id !== args.organizationId) {
    return null;
  }
  const agent = resolveEffectiveStudioPackVirtualMcp(virtualMcp, args.agentId);
  const branch = await resolveSandboxBranchForThread(ctx, {
    threadId: args.threadId,
    agentRepo: (agent.metadata as { repository?: RepositoryBinding | null })
      ?.repository,
    runBranch: args.runBranch,
  });
  const record = await findRecordedSandbox(
    { virtualMcpId: agent.id, branch },
    ctx,
  );
  return record?.sandboxHandle ?? null;
}

export type LiveDeliveryOutcome =
  /** The running turn took it; do not queue. */
  | "delivered"
  /** Not delivered, but the user row is written; queue without writing it again. */
  | "queue-persisted"
  /** Not attempted; the caller's normal path does everything. */
  | "not-attempted";

/**
 * Try to deliver `message` into the thread's running sandbox turn.
 *
 * Only the thread's creator can: a teammate's message to someone else's run
 * goes through the queue, as it does today. A message already persisted is
 * retried into the run recorded on it, never into a later one, and one
 * persisted without a run was queued before, so it stays queued. One whose
 * recorded run is over was delivered if its model read it, and is queued if
 * not.
 */
export async function deliverLiveMessage<M extends LiveMessage>(args: {
  ctx: StudioContext;
  organizationId: string;
  thread: Thread;
  harnessId: string | null;
  userId: string;
  agentId: string;
  runBranch: string;
  message: M;
  /** What goes into the run, for a message with parts only a chat shows. */
  text?: string;
  /** Asked of a message not stored yet: whether the run working now may take it. */
  canJoin?: () => Promise<boolean>;
  /** The stored row's `liveRunId`, `null` for a stored row without one, `undefined` when not stored. */
  storedLiveRunId: string | null | undefined;
  persist: (message: M) => Promise<void>;
}): Promise<{ outcome: LiveDeliveryOutcome; message: M }> {
  const { ctx, thread, message } = args;
  const skip = { outcome: "not-attempted" as const, message };
  const text =
    args.text === undefined
      ? liveMessageText(message as Parameters<typeof liveMessageText>[0])
      : sendableText(args.text);
  const working = thread.status === "in_progress";
  if (
    text === null ||
    thread.organization_id !== args.organizationId ||
    (args.harnessId !== "claude-code" && args.harnessId !== "codex") ||
    (!working && args.storedLiveRunId === undefined) ||
    thread.created_by !== args.userId ||
    args.storedLiveRunId === null
  ) {
    return skip;
  }
  let runId = args.storedLiveRunId;
  if (runId === undefined) {
    const fence = await ctx.storage.threads.getRunFence(thread.id);
    if (!fence) return skip;
    // After the fence: should the run change in between, the post goes to the
    // one that ended, which refuses it.
    if (args.canJoin && !(await args.canJoin())) return skip;
    runId = daemonRunId(thread.id, fence);
  }

  const live = withLiveRunId(message, runId);
  // A resend: a runner restarted since would take it a second time.
  if (args.storedLiveRunId && (await modelRead(ctx, thread.id, message.id))) {
    return { outcome: "delivered", message: live };
  }
  // Written before the post, so a retry that finds it knows which run to ask.
  await args.persist(live);
  const delivered = await (async () => {
    if (!working) return false;
    try {
      const handle = await liveRunSandbox(ctx, {
        threadId: thread.id,
        agentId: args.agentId,
        runBranch: args.runBranch,
        organizationId: args.organizationId,
      });
      if (!handle) return false;
      const provider = await getAgentSandboxProvider(ctx);
      let attemptEndsAt: number | null = null;
      for (const timeoutMs of LIVE_MESSAGE_ATTEMPTS_MS) {
        if (attemptEndsAt !== null) {
          await sleep(attemptEndsAt - Date.now());
          const current = await ctx.storage.threads.get(thread.id);
          if (current?.status !== "in_progress") return false;
        }
        attemptEndsAt = Date.now() + timeoutMs;
        // Always the same run: one restarted by a deploy keeps its fence.
        const body = { id: message.id, text };
        if (
          await postDaemonLiveMessage(provider, handle, runId, body, timeoutMs)
        ) {
          return true;
        }
      }
      return false;
    } catch (err) {
      console.warn("[live-messages] delivery failed", {
        threadId: thread.id,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  })();
  if (delivered || (await modelRead(ctx, thread.id, message.id))) {
    return { outcome: "delivered", message: live };
  }
  const queued = withLiveRunId(message, null);
  await args.persist(queued);
  return { outcome: "queue-persisted", message: queued };
}
