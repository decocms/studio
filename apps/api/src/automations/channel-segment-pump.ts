/**
 * The pump of a `channel_message` segment: one durable workflow per batch of
 * undelivered messages (`chseg-pump:<segment>:<first undelivered message>`,
 * so a burst opens one pump), on a queue partitioned by segment with
 * concurrency 1, so two pumps of a segment never deliver at once.
 *
 * It waits out the debounce (`quiet_ms` after the newest message, at most
 * `max_wait_ms` after the first), unless the segment's thread already has a
 * run working, then delivers every undelivered message as one turn to the
 * segment's Studio thread through `deliverToThread` (the automation's
 * `thread_by_key` target, the key being the segment's): the first turn
 * creates the thread, the next ones queue on it behind the run working there
 * (or join it, with `live_or_queue`). Turns of one segment never run in
 * parallel. What it delivered moves `delivered_through` forward, so the next
 * message opens the next pump.
 *
 * The run acts as the automation's creator, who must still read the
 * conversation.
 *
 * Dex: channels, the one built-in on this starter, runs the channel
 * dispatcher instead (`channel-dispatch/dex-channels.ts`): the delivery step
 * prepares one dispatcher call from the database as Dex, and the dispatcher's
 * model and tool calls run as this workflow's next steps, before the next
 * pump of the segment starts.
 */

import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import {
  type DexDispatch,
  prepareDexDispatch,
  runDexDispatch,
} from "@/channel-dispatch/dex-channels";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { StudioContext } from "@/core/studio-context";
import { deliverToThread } from "@/dispatch-queue/deliver-to-thread";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { agentSandboxEnabled } from "@/settings";
import type { AutomationsStorage } from "@/storage/automations";
import type {
  ChannelSegmentsStorage,
  PumpSegment,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import type { Automation } from "@/storage/types";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import { buildStreamRequest } from "./build-stream-request";
import { DEX_CHANNELS_SYSTEM_KEY, dexMemberId } from "./builtin";
import {
  channelMessageConfig,
  debounceWaitMs,
  type PumpInput,
  pumpWorkflowId,
  segmentTurnParts,
  turnMessageId,
} from "./channel-message";
import {
  type ContextMessagePart,
  resolveAutomationModel,
} from "./dbos-workflow";
import type { StudioContextFactory } from "./fire";

/** Messages one turn carries; the rest go in the next one. */
const TURN_MESSAGES = 50;
/** Debounce rounds before delivering regardless. */
const MAX_WAIT_ROUNDS = 20;

export interface ChannelSegmentPumpRuntime {
  segments: Pick<
    ChannelSegmentsStorage,
    "pumpSegment" | "undelivered" | "bindThread" | "markDelivered"
  >;
  automations: Pick<
    AutomationsStorage,
    | "findById"
    | "findTriggerById"
    | "createAutomationRunThread"
    | "updateTriggerLastRunAt"
    | "memberIdByEmail"
  >;
  studioContextFactory: StudioContextFactory;
  systemDatabaseUrl: string;
}

let runtime: ChannelSegmentPumpRuntime | null = null;

/** Set at boot. Unset (scripts and tests that never boot the app), the pump
 *  does nothing. */
export function setChannelSegmentPumpRuntime(
  rt: ChannelSegmentPumpRuntime,
): void {
  runtime = rt;
}

async function waitStep(input: PumpInput): Promise<number> {
  const rt = runtime;
  if (!rt) return 0;
  const segment = await rt.segments.pumpSegment(input.segmentId);
  if (!segment) return 0;
  const config = channelMessageConfig(segment.triggerParams);
  return config ? debounceWaitMs(segment, config.debounce, Date.now()) : 0;
}

/** Whether the creator reads the conversation, as the channels read tools
 *  decide it: their permission, the product flag, a connection holding it. */
async function readsConversation(
  ctx: StudioContext,
  segment: PumpSegment,
): Promise<boolean> {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) return false;
  const settings = await ctx.storage.organizationSettings.get(
    segment.organizationId,
  );
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return false;
  return ctx.storage.channels.holdsConversation(
    segment.organizationId,
    {
      connectionId: segment.connectionId,
      conversationId: segment.conversationId,
    },
    null,
  );
}

function threadTitle(automation: Automation, first: UndeliveredMessage) {
  const text = (first.text ?? "").replace(/\s+/g, " ").trim();
  const said = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  return said
    ? `${automation.name}: ${said}`
    : `Automation: ${automation.name}`;
}

/** The text of a stored automation message's parts. */
function textParts(parts: readonly unknown[]): ContextMessagePart[] {
  return parts.flatMap((part) => {
    const p = part as { type?: unknown; text?: unknown } | null;
    return p?.type === "text" && typeof p.text === "string"
      ? [{ type: "text" as const, text: p.text }]
      : [];
  });
}

type TurnOutcome =
  | { delivered: number; threadId: string }
  | { delivered: number; dispatch: DexDispatch }
  | { skipped: string };

type DeliverOutcome = TurnOutcome & {
  /** The first message still undelivered after this turn (one that came in
   *  while it was read, or past `TURN_MESSAGES`): the next pump's. */
  next: string | null;
};

/** Deliver the segment's undelivered messages as one turn. A refusal drops
 *  them; only a failure to retry throws. */
async function deliverTurn(input: PumpInput): Promise<TurnOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired" };
  const segment = await rt.segments.pumpSegment(input.segmentId);
  if (!segment) return { skipped: "segment_gone" };
  const messages = await rt.segments.undelivered(segment.id, TURN_MESSAGES);
  const [first] = messages;
  const last = messages.at(-1);
  if (!first || !last) return { skipped: "nothing_to_deliver" };
  const through = { ts: last.ts, id: last.id };

  const automation = await rt.automations.findById(
    segment.automationId,
    segment.organizationId,
  );
  const trigger = segment.triggerId
    ? await rt.automations.findTriggerById(segment.triggerId)
    : null;
  const config = channelMessageConfig(trigger?.params ?? null);
  const dex = automation?.system_key === DEX_CHANNELS_SYSTEM_KEY;
  if (
    !automation?.active ||
    (automation.system_key && !dex) ||
    !trigger ||
    !config
  ) {
    // Nobody to run it: what was said is dropped, not kept for later.
    await rt.segments.markDelivered(segment.id, through);
    return { skipped: "automation_off" };
  }
  if (dex) return prepareDexTurn(rt, segment, messages, trigger.id);
  const ctx = await rt.studioContextFactory(
    automation.organization_id,
    automation.created_by,
  );
  if (!ctx || !(await readsConversation(ctx, segment))) {
    await rt.segments.markDelivered(segment.id, through);
    return { skipped: "channel_unreadable" };
  }

  let thread = segment.threadId
    ? await ctx.storage.threads.get(segment.threadId)
    : null;
  const firstTurn = !thread;
  if (!thread) {
    const created = await rt.automations.createAutomationRunThread(
      automation,
      trigger.id,
      agentSandboxEnabled() ? "claude-code" : "decopilot",
      {
        channelOrigin: {
          connection: segment.connectionId,
          conversation: segment.conversationId,
        },
        title: threadTitle(automation, first),
      },
    );
    thread = await ctx.storage.threads.get(
      await rt.segments.bindThread(segment.id, created),
    );
    if (!thread) throw new Error(`segment ${segment.id} has no thread`);
  }
  const harnessId =
    thread.harness_id === "claude-code" ? "claude-code" : "decopilot";

  const resolved = await resolveAutomationModel(ctx, automation);
  const { abortSignal: _local, ...base } = buildStreamRequest(
    automation,
    trigger.id,
    thread.id,
    resolved,
    undefined,
    harnessId,
  );
  const messageId = turnMessageId(segment.segmentKey, last.id);
  // The automation's system prompt on every turn; its instruction opens the
  // thread's first turn.
  const system = base.messages
    .filter((m) => m.role === "system")
    .map((m, i) => ({ ...m, id: `${messageId}:system:${i}` }));
  const instruction = firstTurn
    ? textParts(base.messages.find((m) => m.role !== "system")?.parts ?? [])
    : [];
  const message = {
    id: messageId,
    role: "user" as const,
    parts: segmentTurnParts({
      instruction,
      connectionId: segment.connectionId,
      conversationId: segment.conversationId,
      segmentKey: segment.segmentKey,
      messages,
    }),
    metadata: { created_at: new Date().toISOString() },
  };

  await deliverToThread(ctx, {
    organizationId: automation.organization_id,
    thread,
    message,
    mode: config.delivery,
    live: {
      userId: automation.created_by,
      agentId: automation.virtual_mcp_id,
      harnessId: thread.harness_id,
      runBranch: thread.branch ?? threadBranch(thread.id),
    },
    persist: "once",
    source: "automation",
    buildRequest: async (turn) => ({
      ...base,
      messages: [...system, turn] as typeof base.messages,
    }),
  });
  await rt.segments.markDelivered(segment.id, through);
  await rt.automations
    .updateTriggerLastRunAt(trigger.id, new Date().toISOString())
    .catch(() => {});
  return { delivered: messages.length, threadId: thread.id };
}

/** Dex: channels' turn: one dispatcher call, prepared as Dex. Its messages
 *  are marked delivered whether or not a call came of them. */
async function prepareDexTurn(
  rt: ChannelSegmentPumpRuntime,
  segment: PumpSegment,
  messages: UndeliveredMessage[],
  triggerId: string,
): Promise<TurnOutcome> {
  const last = messages.at(-1);
  if (!last) return { skipped: "nothing_to_deliver" };
  const through = { ts: last.ts, id: last.id };
  const runnerId = await dexMemberId(rt.automations, segment.organizationId);
  const ctx = runnerId
    ? await rt.studioContextFactory(segment.organizationId, runnerId)
    : null;
  if (!runnerId || !ctx || !(await readsConversation(ctx, segment))) {
    await rt.segments.markDelivered(segment.id, through);
    return { skipped: "dex_unavailable" };
  }
  const prepared = await prepareDexDispatch(ctx, {
    runnerId,
    segment,
    messages,
  });
  if ("skipped" in prepared) {
    await rt.segments.markDelivered(segment.id, through);
    return prepared;
  }
  // Delivered last: a step retried before it prepares the call again.
  await ctx.storage.channels.advanceDispatched(segment.organizationId, {
    connectionId: segment.connectionId,
    conversationId: segment.conversationId,
    ...through,
  });
  await rt.automations
    .updateTriggerLastRunAt(triggerId, new Date().toISOString())
    .catch(() => {});
  await rt.segments.markDelivered(segment.id, through);
  return { delivered: messages.length, dispatch: prepared };
}

/** The dispatcher's model and tool calls, each a step of the pump. */
const dispatcherStep = <T>(name: string, fn: () => Promise<T>) =>
  DBOS.runStep(fn, {
    name,
    retriesAllowed: true,
    maxAttempts: 3,
    intervalSeconds: 2,
    backoffRate: 2,
  });

async function nextUndelivered(segmentId: string): Promise<string | null> {
  const rest = runtime ? await runtime.segments.undelivered(segmentId, 1) : [];
  return rest[0]?.id ?? null;
}

async function deliverStep(input: PumpInput): Promise<DeliverOutcome> {
  const outcome = await deliverTurn(input);
  return { ...outcome, next: await nextUndelivered(input.segmentId) };
}

/** Mark the batch delivered without delivering it. */
async function dropStep(input: PumpInput): Promise<DeliverOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired", next: null };
  const last = (
    await rt.segments.undelivered(input.segmentId, TURN_MESSAGES)
  ).at(-1);
  if (last) {
    await rt.segments.markDelivered(input.segmentId, {
      ts: last.ts,
      id: last.id,
    });
  }
  return { skipped: "failed", next: await nextUndelivered(input.segmentId) };
}

async function channelSegmentPumpWorkflowFn(input: PumpInput): Promise<void> {
  for (let round = 0; round < MAX_WAIT_ROUNDS; round++) {
    const waitMs = await DBOS.runStep(() => waitStep(input), {
      name: "debounceWait",
    });
    if (waitMs <= 0) break;
    await DBOS.sleep(waitMs);
  }
  let outcome: DeliverOutcome;
  try {
    outcome = await DBOS.runStep(() => deliverStep(input), {
      name: "deliverSegmentTurn",
      retriesAllowed: true,
      maxAttempts: 3,
      intervalSeconds: 5,
    });
  } catch (err) {
    // A pump that ended in error keeps its id, so the segment's next message
    // would join it and never be delivered: drop this batch instead.
    console.error(
      `[automations] channel segment ${input.segmentId} turn failed; its messages are dropped`,
      err,
    );
    outcome = await DBOS.runStep(() => dropStep(input), {
      name: "dropSegmentTurn",
    });
  }
  if ("skipped" in outcome && outcome.skipped !== "nothing_to_deliver") {
    console.log(
      `[automations] channel segment ${input.segmentId} not delivered: ${outcome.skipped}`,
    );
  }
  if ("dispatch" in outcome && runtime) {
    try {
      await runDexDispatch(
        runtime.studioContextFactory,
        input.organizationId,
        outcome.dispatch,
        dispatcherStep,
      );
    } catch (err) {
      // Its messages are delivered; the segment's next turn still runs.
      console.error(
        `[automations] channel segment ${input.segmentId} dispatch failed`,
        err,
      );
    }
  }
  // Queued behind this one on the segment's partition.
  if (outcome.next && registered) {
    const next = { ...input, firstMessageId: outcome.next };
    await DBOS.startWorkflow(registered, {
      workflowID: pumpWorkflowId(next),
      queueName: CHANNEL_SEGMENTS_QUEUE,
      enqueueOptions: { queuePartitionKey: input.segmentId },
    })(next);
  }
}

const PUMP_WORKFLOW_NAME = "channelSegmentPumpWorkflow";
let registered: typeof channelSegmentPumpWorkflowFn | null = null;

/**
 * Enqueue the segment's pump. Ingestion runs in request handlers and inside
 * DBOS steps (Jira, the hub forwarder), where the in-process API refuses, so
 * there the queue row is written through a client, as `onBoardMove` does.
 */
export async function startChannelSegmentPump(input: PumpInput): Promise<void> {
  const rt = runtime;
  if (!rt || !registered) {
    throw new Error("The channel segment pump is not registered");
  }
  const workflowID = pumpWorkflowId(input);
  if (!DBOS.isWithinWorkflow()) {
    await DBOS.startWorkflow(registered, {
      workflowID,
      queueName: CHANNEL_SEGMENTS_QUEUE,
      enqueueOptions: { queuePartitionKey: input.segmentId },
    })(input);
    return;
  }
  const client = await DBOSClient.create({
    systemDatabaseUrl: rt.systemDatabaseUrl,
    systemDatabaseSchemaName: "dbos",
    systemDatabasePoolSize: 1,
  });
  try {
    await client.enqueue<typeof channelSegmentPumpWorkflowFn>(
      {
        workflowName: PUMP_WORKFLOW_NAME,
        queueName: CHANNEL_SEGMENTS_QUEUE,
        queuePartitionKey: input.segmentId,
        workflowID,
      },
      input,
    );
  } finally {
    await client.destroy();
  }
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelSegmentPumpWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelSegmentPumpWorkflowFn, {
    name: PUMP_WORKFLOW_NAME,
  });
}
