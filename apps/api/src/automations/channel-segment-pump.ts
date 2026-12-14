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
 * conversation, but on messages anyone in it can write, so it is held to
 * them:
 * - its tool allowlist is the automation's tools or, when it names none,
 *   only reading and answering the conversation (`channelRunAllowlist`).
 *   Its harness is chosen as for any automation run (`dbos-workflow.ts`):
 *   the thread is created on claude-code when chats run in sandboxes, else
 *   on decopilot, and each turn runs on its thread's harness;
 * - its channels tools reach only the segment's conversation
 *   (`tools/channels/run-pin.ts`);
 * - each turn is claimed against the hourly caps of the segment, the
 *   automation and the organization (`claimTurn`); a turn over a cap is
 *   dropped.
 */

import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import type { ChannelMessageTriggerConfig } from "@decocms/shared/automations/channel-message";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { StudioContext } from "@/core/studio-context";
import { deliverToThread } from "@/dispatch-queue/deliver-to-thread";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { agentSandboxEnabled } from "@/settings";
import type { AutomationsStorage } from "@/storage/automations";
import type {
  ChannelSegmentsStorage,
  PumpSegment,
  ReadSource,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import type { Automation } from "@/storage/types";
import {
  type DmTurnTarget,
  isDexDmTrigger,
} from "@/tools/channel-accounts/dm-channel";
import { eventReadSource } from "@/tools/channels/virtual";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import { buildStreamRequest } from "./build-stream-request";
import {
  channelMessageConfig,
  channelRunAllowlist,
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
    "pumpSegment" | "undelivered" | "bindThread" | "markDelivered" | "claimTurn"
  >;
  automations: Pick<
    AutomationsStorage,
    | "findById"
    | "findTriggerById"
    | "createAutomationRunThread"
    | "updateTriggerLastRunAt"
  >;
  studioContextFactory: StudioContextFactory;
  systemDatabaseUrl: string;
  /** Dex's user (`dexUserId`): only Dex's DM automation's turns carry what
   *  the worker read beside a message's words (`derived_text`). */
  dexId?: () => Promise<string | null>;
  /** Tells the founder a turn the pump drops would have answered
   *  (`noticeDmTurn`: only Dex's DM automation's, once per turn); where
   *  `taken` says when the segment or its trigger is gone. */
  noticeDropped?: (
    segmentId: string,
    turnId: string,
    taken?: DmTurnTarget,
  ) => Promise<unknown>;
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

/** Where the creator reads the conversation, as the channels read tools
 *  decide it: their permission, the product flag, a connection holding it
 *  (a virtual one through its key). Null when they don't. */
async function readSource(
  ctx: StudioContext,
  segment: PumpSegment,
): Promise<ReadSource | null> {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) return null;
  const settings = await ctx.storage.organizationSettings.get(
    segment.organizationId,
  );
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return null;
  return eventReadSource(ctx, segment.organizationId, {
    connectionId: segment.connectionId,
    conversationId: segment.conversationId,
  });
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
  | { skipped: string };

type DeliverOutcome = TurnOutcome & {
  /** The first message still undelivered after this turn (one that came in
   *  while it was read, or past `TURN_MESSAGES`): the next pump's. */
  next: string | null;
};

/** A turn's messages: what the source read beside the words
 *  (`derivedText`) only for Dex's DM automation. */
export async function turnMessages(
  rt: Pick<ChannelSegmentPumpRuntime, "dexId">,
  automation: Pick<Automation, "created_by">,
  config: ChannelMessageTriggerConfig,
  messages: UndeliveredMessage[],
): Promise<UndeliveredMessage[]> {
  return messages.some((m) => m.derivedText) &&
    isDexDmTrigger(automation.created_by, config, (await rt.dexId?.()) ?? null)
    ? messages
    : messages.map((m) => ({ ...m, derivedText: null }));
}

/** A turn dropped unanswered: Dex's DM automation's tells the founder (the
 *  worker left the message to it). Never throws. */
async function noticeDropped(
  rt: ChannelSegmentPumpRuntime,
  input: PumpInput,
  segment: { id: string; segmentKey: string },
  lastId: string,
): Promise<void> {
  await rt
    .noticeDropped?.(
      segment.id,
      turnMessageId(segment.segmentKey, lastId),
      input.dm && { organizationId: input.organizationId, ...input.dm },
    )
    .catch((err) =>
      console.error(
        `[automations] channel segment ${segment.id}: dropped turn notice not sent`,
        err,
      ),
    );
}

/** Deliver the segment's undelivered messages as one turn. A refusal drops
 *  them; only a failure to retry throws. */
export async function deliverTurn(input: PumpInput): Promise<TurnOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired" };
  const segment = await rt.segments.pumpSegment(input.segmentId);
  if (!segment) {
    // Its automation was deleted: Dex's DM automation's still tells the
    // founder, where it took the message (`dm`).
    await noticeDropped(
      rt,
      input,
      { id: input.segmentId, segmentKey: input.segmentId },
      input.firstMessageId,
    );
    return { skipped: "segment_gone" };
  }
  const pending = await rt.segments.undelivered(segment.id, TURN_MESSAGES);
  const pendingLast = pending.at(-1);
  if (!pendingLast) return { skipped: "nothing_to_deliver" };
  const through = pendingLast.cursor;

  const automation = await rt.automations.findById(
    segment.automationId,
    segment.organizationId,
  );
  const trigger = segment.triggerId
    ? await rt.automations.findTriggerById(segment.triggerId)
    : null;
  const config = channelMessageConfig(trigger?.params ?? null);
  if (!automation?.active || automation.system_key || !trigger || !config) {
    // Nobody to run it: what was said is dropped, not kept for later.
    await rt.segments.markDelivered(segment.id, through);
    await noticeDropped(rt, input, segment, through.id);
    return { skipped: "automation_off" };
  }
  const ctx = await rt.studioContextFactory(
    automation.organization_id,
    automation.created_by,
  );
  const from = ctx ? await readSource(ctx, segment) : null;
  if (!ctx || !from) {
    await rt.segments.markDelivered(segment.id, through);
    await noticeDropped(rt, input, segment, through.id);
    return { skipped: "channel_unreadable" };
  }
  const messages = await rt.segments.undelivered(
    segment.id,
    TURN_MESSAGES,
    from,
  );
  const [first] = messages;
  const last = messages.at(-1);
  if (!first || !last) return { skipped: "nothing_to_deliver" };

  const messageId = turnMessageId(segment.segmentKey, last.id);
  const turn = await rt.segments.claimTurn({
    turnId: messageId,
    segmentId: segment.id,
    automationId: automation.id,
    organizationId: automation.organization_id,
  });
  if (!turn.claimed) {
    await rt.segments.markDelivered(segment.id, through);
    await noticeDropped(rt, input, segment, through.id);
    return { skipped: turn.why };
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
  const toolAllowlist = channelRunAllowlist(base.toolAllowlist);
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
      messages: await turnMessages(rt, automation, config, messages),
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
      toolAllowlist,
      messages: [...system, turn] as typeof base.messages,
    }),
  });
  await rt.segments.markDelivered(segment.id, through);
  await rt.automations
    .updateTriggerLastRunAt(trigger.id, new Date().toISOString())
    .catch(() => {});
  return { delivered: messages.length, threadId: thread.id };
}

async function nextUndelivered(segmentId: string): Promise<string | null> {
  const rest = runtime ? await runtime.segments.undelivered(segmentId, 1) : [];
  return rest[0]?.id ?? null;
}

async function deliverStep(input: PumpInput): Promise<DeliverOutcome> {
  const outcome = await deliverTurn(input);
  return { ...outcome, next: await nextUndelivered(input.segmentId) };
}

/** Mark the batch delivered without delivering it. */
export async function dropStep(input: PumpInput): Promise<DeliverOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired", next: null };
  const last = (
    await rt.segments.undelivered(input.segmentId, TURN_MESSAGES)
  ).at(-1);
  if (last) {
    await rt.segments.markDelivered(input.segmentId, last.cursor);
    const segment = await rt.segments.pumpSegment(input.segmentId);
    if (segment) await noticeDropped(rt, input, segment, last.id);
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
