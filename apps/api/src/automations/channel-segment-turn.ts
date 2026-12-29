/**
 * A channel segment's turn: what its debounce starts. Each message
 * a trigger takes is placed in its segment and debounced there
 * (`debounceSegmentTurn`, DBOS's `Debouncer` keyed by the segment): a burst
 * is one quiet period (`quiet_ms` after the newest message, at most
 * `max_wait_ms` after the first), and when it ends the debouncer starts one
 * `channelSegmentTurnWorkflow` on a queue partitioned by segment with
 * concurrency 1, so two turns of a segment never deliver at once.
 *
 * The debouncer hands the turn only the last call's input, so the turn
 * reads what it delivers from the database: it takes every message of the
 * segment not delivered yet (`take`, which moves `delivered_through` at
 * once, so no other deliverer takes them too) and delivers them as one turn
 * to the segment's Studio thread through `deliverToThread` (the
 * automation's `thread_by_key` target, the key being the segment's): the
 * first turn creates the thread, the next ones queue on it behind the run
 * working there (or join it, with `live_or_queue`). A turn behind another
 * that already took its messages finds none and ends. A turn of Dex's DM
 * automation always joins the run answering the founder, when it can.
 *
 * A sweep (`channelSegmentSweepWorkflow`, every few minutes) debounces a
 * turn for messages nobody debounced (a process that died between placing
 * and debouncing) and cancels debouncers and turns that outlived any
 * process that could run them.
 *
 * A notice to a segment's thread (`deliverNotice`) goes the way a turn does,
 * on the same queue.
 *
 * The run acts as the automation's creator, who must still read the
 * conversation. Its harness is chosen as for any automation run
 * (`dbos-workflow.ts`): the thread is created on claude-code when chats run
 * in sandboxes, else on decopilot, and each turn runs on its thread's
 * harness.
 *
 * Each turn is claimed against the hourly caps of the segment, the
 * automation and the organization (`claimTurn`); a turn over a cap is
 * dropped.
 */

import { DBOS, Debouncer, SchedulerMode } from "@dbos-inc/dbos-sdk";
import type {
  ChannelMessageTriggerConfig,
  DebounceConfig,
} from "@decocms/shared/automations/channel-message";
import { conversationTriggerConfig } from "@decocms/shared/automations/channel-trigger";
import { orgSettingsPath } from "@decocms/shared/organization-paths";
import type { StudioContext } from "@/core/studio-context";
import { DBOS_WORKFLOW_VERSION } from "@/dbos/workflow-version";
import { deliverToThread } from "@/dispatch-queue/deliver-to-thread";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { listThreadGateQueue } from "@/dispatch-queue/thread-gate-queue";
import { agentSandboxEnabled } from "@/settings";
import type { AutomationsStorage } from "@/storage/automations";
import { ChannelAccountStorage } from "@/storage/channel-accounts";
import type {
  ChannelSegmentsStorage,
  ReadSource,
  TakenTurn,
  TurnRange,
  TurnSegment,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import type { ChannelsStorage, InsertedMessage } from "@/storage/channels";
import type { Automation, AutomationTrigger, Thread } from "@/storage/types";
import {
  currentDmInstructions,
  DEX_FOUNDER_FILES,
  dexLibraryFiles,
  dmInstructions,
  isDexDmTrigger,
} from "@/tools/channel-accounts/dm-channel";
import type { DexGuide } from "@/tools/channels/provider";
import {
  CONVERSATIONAL_EVENT_TYPES,
  MESSAGE_EVENT_TYPES,
} from "@/tools/channels/trigger-events";
import { eventReadSource } from "@/tools/channels/virtual";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import { DEFAULT_WINDOW_SIZE } from "@/harnesses/lib/decopilot/prompt-constants";
import { DEX_SYSTEM_KEY } from "./builtin";
import { buildStreamRequest } from "./build-stream-request";
import {
  channelMessageConfig,
  channelMessageDispatch,
  messageTrigger,
  offerIngestedMessages,
  type SegmentDebounce,
  type SegmentTurnInput,
  segmentTurnParts,
  TURN_ID_PREFIX,
  turnMessageId,
} from "./channel-message";
import { placingTurns, stepTurns } from "./channel-step-turns";
import {
  type ContextMessagePart,
  resolveAutomationModel,
} from "./dbos-workflow";
import type { StudioContextFactory } from "./fire";
import {
  carriedInstructions,
  type InstructionFileRef,
  type InstructionsTurn,
  instructionFiles,
  instructionsTurn,
} from "./turn-instructions";

/** Messages one turn carries; the rest go in the next one. */
const TURN_MESSAGES = 50;
/** Turns one run delivers back to back while a full turn leaves more. */
const MAX_TURNS_PER_RUN = 20;
export interface ChannelSegmentTurnRuntime {
  segments: Pick<
    ChannelSegmentsStorage,
    | "turnSegment"
    | "undelivered"
    | "take"
    | "finishTake"
    | "bindThread"
    | "claimTurn"
    | "resumed"
    | "pendingSegments"
    | "conversationEventTriggers"
  >;
  /** Where the sweep finds messages never offered. */
  channels: Pick<ChannelsStorage, "unofferedMessages">;
  automations: Pick<
    AutomationsStorage,
    | "findById"
    | "findTriggerById"
    | "createAutomationRunThread"
    | "updateTriggerLastRunAt"
  >;
  studioContextFactory: StudioContextFactory;
  /** Dex's user (`dexUserId`): only Dex's DM automation's turns carry what
   *  the worker read beside a message's words (`derived_text`). */
  dexId?: () => Promise<string | null>;
  /** Tests only: told of each turn dropped unanswered. Nobody tells the
   *  founder: a dropped turn is logged (`channelSegmentTurnWorkflowFn`). */
  droppedForTest?: (segmentId: string, turnId: string) => void;
}

let runtime: ChannelSegmentTurnRuntime | null = null;

/** Set at boot. Unset (scripts and tests that never boot the app), a turn
 *  does nothing. */
export function setChannelSegmentTurnRuntime(
  rt: ChannelSegmentTurnRuntime,
): void {
  runtime = rt;
}

/** Where the creator reads the conversation, as the channels read tools
 *  decide it: their permission and a connection holding it (a virtual one
 *  through its key). Null when they don't. */
async function readSource(
  ctx: StudioContext,
  segment: TurnSegment,
): Promise<ReadSource | null> {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) return null;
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

/**
 * Whether the thread has one run, a channel turn's, and nothing waits behind
 * it. Any other run's answer isn't Studio's to send the founder
 * (`dm-answer.ts`), and a message that went past a waiting one would be
 * answered before it.
 */
async function onlyChannelTurnRuns(threadId: string): Promise<boolean> {
  const [running, ...waiting] = await listThreadGateQueue(threadId);
  return (
    waiting.length === 0 &&
    running?.status === "running" &&
    running.messageId.startsWith(TURN_ID_PREFIX)
  );
}

/**
 * The version of the instruction files the thread's model has, or is about
 * to get. Decopilot sends the thread's newest messages with every turn, so
 * it is what they carry. Claude Code keeps its own session, which holds
 * only turns that ended well: one still waiting or running counts too, so
 * the turns queued behind it don't each carry the files.
 */
async function threadInstructions(
  ctx: StudioContext,
  threadId: string,
  harnessId: "claude-code" | "decopilot",
): Promise<string | null> {
  const parts = ctx.storage.threads.messageParts();
  if (harnessId === "decopilot") {
    // The turn itself is one of the window's messages.
    const [newest] = await parts.instructionCarriers(
      threadId,
      DEFAULT_WINDOW_SIZE - 1,
    );
    return newest?.hash ?? null;
  }
  // Before the messages: a run is marked read before its gate ends.
  const pending = await listThreadGateQueue(threadId);
  return carriedInstructions(
    await parts.instructionCarriers(threadId),
    pending.map((item) => item.messageId),
  );
}

/**
 * The instruction files' text when the thread's model doesn't have their
 * current version (`turn-instructions.ts`). A failure to find them is logged
 * and the turn goes without them; the next turn tries again.
 */
async function currentInstructions(
  ctx: StudioContext,
  automation: Pick<Automation, "id">,
  threadId: string,
  harnessId: "claude-code" | "decopilot",
  refs: () => Promise<InstructionFileRef[]>,
): Promise<InstructionsTurn | null> {
  try {
    const files = await instructionFiles(ctx.db, await refs());
    if (files.length === 0) return null;
    return await instructionsTurn(
      files,
      await threadInstructions(ctx, threadId, harnessId),
    );
  } catch (err) {
    console.error(
      `[automations] automation ${automation.id}: instruction files not read for thread ${threadId}; the turn goes without them`,
      err,
    );
    return null;
  }
}

/** Where an organization's own instructions for Dex are, in its `home`. */
const DEX_OWN_INSTRUCTIONS = "dex/override.md";

/** How the built-in Dex speaks in the segment's conversation, when its
 *  channel says (`ChannelProvider.dexGuide`). */
async function dexGuide(
  ctx: StudioContext,
  segment: TurnSegment,
): Promise<DexGuide | null> {
  const connection = await ctx.storage.channels.connectionById(
    segment.connectionId,
  );
  if (!connection) return null;
  // Imported here: the providers import much of the app.
  const { providerOf } = await import("@/tools/channels/provider");
  return (
    providerOf(connection.source).dexGuide?.(
      segment.conversationId,
      // None on a shared connection: another organization says whom its chats
      // are with, and Dex would treat that person as one of this one's own.
      connection.virtual ? null : connection.kind,
    ) ?? null
  );
}

/** What a guide tells a turn, as an automation's stored messages. */
async function guideMessages(
  ctx: StudioContext,
  segment: TurnSegment,
  guide: DexGuide,
): Promise<string> {
  const orgSlug = ctx.organization?.slug ?? segment.organizationId;
  const text = guide.told({
    connectionId: segment.connectionId,
    conversationId: segment.conversationId,
    orgSlug,
    membersUrl: new URL(orgSettingsPath(orgSlug, "members"), ctx.baseUrl).href,
    ownInstructions: DEX_OWN_INSTRUCTIONS,
    member:
      !!guide.person &&
      (await new ChannelAccountStorage(ctx.db).isMember(
        guide.person,
        segment.organizationId,
      )),
  });
  return JSON.stringify([{ role: "system", parts: [{ type: "text", text }] }]);
}

type TurnOutcome =
  | { delivered: number; threadId: string }
  | { skipped: string };

/** A turn's messages: what the source read beside the words
 *  (`derivedText`) only for Dex's DM automation. */
export async function turnMessages(
  rt: Pick<ChannelSegmentTurnRuntime, "dexId">,
  automation: Pick<Automation, "created_by">,
  config: ChannelMessageTriggerConfig,
  messages: UndeliveredMessage[],
): Promise<UndeliveredMessage[]> {
  return messages.some((m) => m.derivedText) &&
    isDexDmTrigger(automation.created_by, config, (await rt.dexId?.()) ?? null)
    ? messages
    : messages.map((m) => ({ ...m, derivedText: null }));
}

/** A turn dropped unanswered. */
function turnDropped(
  rt: ChannelSegmentTurnRuntime,
  segment: { id: string; segmentKey: string },
  lastId: string,
): void {
  rt.droppedForTest?.(segment.id, turnMessageId(segment.segmentKey, lastId));
}

/** The segment went with its automation. */
async function segmentGone(input: SegmentTurnInput): Promise<TurnOutcome> {
  if (runtime) {
    turnDropped(
      runtime,
      { id: input.segmentId, segmentKey: input.segmentId },
      input.firstMessageId,
    );
  }
  return { skipped: "segment_gone" };
}

/** Who runs a segment's turns, and where they read its conversation. */
interface SegmentRun {
  segment: TurnSegment;
  automation: Automation;
  trigger: AutomationTrigger;
  config: ChannelMessageTriggerConfig;
  ctx: StudioContext;
  from: ReadSource;
}

/** The segment's run as it is now, or why it has none: its automation is
 *  off, or its creator no longer reads the conversation. */
async function segmentRun(
  rt: ChannelSegmentTurnRuntime,
  segment: TurnSegment,
): Promise<SegmentRun | { skipped: string }> {
  const automation = await rt.automations.findById(
    segment.automationId,
    segment.organizationId,
  );
  const trigger = segment.triggerId
    ? await rt.automations.findTriggerById(segment.triggerId)
    : null;
  const config = trigger
    ? conversationTriggerConfig(trigger, CONVERSATIONAL_EVENT_TYPES)
    : null;
  // Of the built-ins, only Dex takes channel messages.
  const builtin = automation?.system_key;
  if (
    !automation?.active ||
    (builtin && builtin !== DEX_SYSTEM_KEY) ||
    !trigger ||
    !config
  ) {
    return { skipped: "automation_off" };
  }
  const ctx = await rt.studioContextFactory(
    automation.organization_id,
    automation.created_by,
  );
  const from = ctx ? await readSource(ctx, segment) : null;
  if (!ctx || !from) return { skipped: "channel_unreadable" };
  return { segment, automation, trigger, config, ctx, from };
}

/** Deliver the messages the turn took (`take`) as one turn. A refusal
 *  drops them; only a failure to retry throws. */
export async function deliverTurn(
  input: SegmentTurnInput,
  taken: TurnRange,
): Promise<TurnOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired" };
  const segment = await rt.segments.turnSegment(input.segmentId);
  if (!segment) return segmentGone(input);
  const through = taken.through;

  const run = await segmentRun(rt, segment);
  if ("skipped" in run) {
    // Nobody to run it: what was said is dropped, not kept for later.
    turnDropped(rt, segment, through.id);
    return run;
  }
  const { automation, trigger, config, ctx, from } = run;
  const messages = await rt.segments.undelivered(
    segment.id,
    TURN_MESSAGES,
    from,
    taken,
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
    turnDropped(rt, segment, through.id);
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
  await deliverToSegment(rt, run, thread, messageId, async (told) =>
    segmentTurnParts({
      // It opens the thread's first turn.
      instruction: firstTurn ? told.instruction : [],
      connectionId: segment.connectionId,
      conversationId: segment.conversationId,
      segmentKey: segment.segmentKey,
      messages: await turnMessages(rt, automation, config, messages),
      finalTextAnswers: told.dexDm,
    }),
  );
  return { delivered: messages.length, threadId: thread.id };
}

/**
 * Deliver a text of Studio's to a segment's thread as a turn of its own, by
 * a turn's rules: its automation is on, its creator still reads the
 * conversation, and the hourly caps. `id` names it, so a retried delivery
 * collapses onto the one already queued. The answer to what the run then
 * says continues the segment. Nothing is delivered when the thread was
 * deleted.
 */
export async function deliverNotice(
  segmentId: string,
  id: string,
  text: (ctx: StudioContext) => Promise<string>,
): Promise<TurnOutcome> {
  const rt = runtime;
  if (!rt) return { skipped: "not_wired" };
  const segment = await rt.segments.turnSegment(segmentId);
  if (!segment) return { skipped: "segment_gone" };
  const run = await segmentRun(rt, segment);
  if ("skipped" in run) return run;
  const thread = segment.threadId
    ? await run.ctx.storage.threads.get(segment.threadId)
    : null;
  if (!thread) return { skipped: "thread_gone" };
  const messageId = turnMessageId(segment.segmentKey, id);
  const turn = await rt.segments.claimTurn({
    turnId: messageId,
    segmentId: segment.id,
    automationId: run.automation.id,
    organizationId: run.automation.organization_id,
  });
  if (!turn.claimed) return { skipped: turn.why };
  const said = await text(run.ctx);
  await deliverToSegment(rt, run, thread, messageId, async () => [
    { type: "text", text: said },
  ]);
  await rt.segments.resumed(segment.id);
  return { delivered: 1, threadId: thread.id };
}

/** Deliver one message to a segment's thread, with the automation's model
 *  and prompt. `partsOf` builds its parts, given the automation's own
 *  instruction and whether this is Dex's DM automation. */
async function deliverToSegment(
  rt: ChannelSegmentTurnRuntime,
  { segment, automation, trigger, config, ctx }: SegmentRun,
  thread: Thread,
  messageId: string,
  partsOf: (told: {
    dexDm: boolean;
    instruction: ContextMessagePart[];
  }) => Promise<ContextMessagePart[]>,
): Promise<void> {
  const threadId = thread.id;
  const harnessId =
    thread.harness_id === "claude-code" ? "claude-code" : "decopilot";

  // Dex's DM automation, which speaks only through tools (`dm-answer.ts`).
  const dexDm = isDexDmTrigger(
    automation.created_by,
    config,
    (await rt.dexId?.()) ?? null,
  );
  // Dex's built-in is told the instructions of a founder's chat, or of its
  // channel, in place of its prompt, which is every channel's.
  const builtInDex = automation.system_key === DEX_SYSTEM_KEY;
  const guide = builtInDex && !dexDm ? await dexGuide(ctx, segment) : null;
  const messages = guide
    ? await guideMessages(ctx, segment, guide)
    : builtInDex && dexDm
      ? dmInstructions(segment.connectionId, segment.conversationId)
      : automation.messages;
  const resolved = await resolveAutomationModel(ctx, automation);
  const { abortSignal: _local, ...base } = buildStreamRequest(
    { ...automation, messages },
    trigger.id,
    thread.id,
    resolved,
    undefined,
    harnessId,
  );
  // The automation's system prompt, on every turn.
  const system = base.messages
    .filter((m) => m.role === "system")
    .map((m, i) => ({
      ...m,
      id: `${messageId}:system:${i}`,
      ...(dexDm
        ? {
            parts: m.parts.map((part) =>
              part.type === "text"
                ? {
                    ...part,
                    text: currentDmInstructions(
                      part.text,
                      segment.connectionId,
                      segment.conversationId,
                    ),
                  }
                : part,
            ),
          }
        : {}),
    }));
  const parts = await partsOf({
    dexDm,
    instruction: textParts(
      base.messages.find((m) => m.role !== "system")?.parts ?? [],
    ),
  });
  const message: {
    id: string;
    role: "user";
    parts: ContextMessagePart[];
    metadata: { created_at: string; instructionsHash?: string };
  } = {
    id: messageId,
    role: "user",
    parts,
    metadata: { created_at: new Date().toISOString() },
  };

  const ownFile = (path: string): InstructionFileRef => ({
    organizationId: automation.organization_id,
    path,
    publicOnly: false,
  });
  await deliverToThread(ctx, {
    organizationId: automation.organization_id,
    thread,
    message,
    // A founder never waits for what Dex is doing to end.
    mode: dexDm ? "live_or_queue" : config.delivery,
    live: {
      userId: automation.created_by,
      agentId: automation.virtual_mcp_id,
      harnessId: thread.harness_id,
      runBranch: thread.branch ?? threadBranch(thread.id),
      ...(dexDm
        ? {
            // As the queued turn's model reads it, the untrusted data fenced;
            // the card beside it is only for the chat.
            text: parts
              .flatMap((p) => (p.type === "text" ? [p.text] : []))
              .join("\n"),
            canJoin: () => onlyChannelTurnRuns(threadId),
          }
        : {}),
    },
    persist: "once",
    // Only a turn of its own carries the instruction files: they are longer
    // than a running turn takes, and the founder would wait for it to end.
    whenQueued: async (turn) => {
      const current = await currentInstructions(
        ctx,
        automation,
        threadId,
        harnessId,
        async () => [
          ...(config.instruction_files ?? []).map(ownFile),
          ...(dexDm ? await dexLibraryFiles(ctx.db, DEX_FOUNDER_FILES) : []),
          // The organization's own last: where the two differ, it wins.
          ...(guide
            ? [
                ...(await dexLibraryFiles(ctx.db, guide.files)),
                ownFile(DEX_OWN_INSTRUCTIONS),
              ]
            : []),
        ],
      );
      return current
        ? {
            ...turn,
            parts: [...current.parts, ...turn.parts],
            metadata: { ...turn.metadata, instructionsHash: current.hash },
          }
        : turn;
    },
    source: "automation",
    buildRequest: async (turn) => ({
      ...base,
      messages: [...system, turn] as typeof base.messages,
    }),
  });
  await rt.automations
    .updateTriggerLastRunAt(trigger.id, new Date().toISOString())
    .catch(() => {});
}

/** A failed turn's messages, taken and so not delivered again. */
async function dropStep(
  input: SegmentTurnInput,
  taken: TurnRange,
): Promise<void> {
  const rt = runtime;
  if (!rt?.droppedForTest) return;
  const segment = await rt.segments.turnSegment(input.segmentId);
  if (segment) turnDropped(rt, segment, taken.through.id);
}

/** The previous version's pump for the segment (`channel-segments`), still
 *  to run or running: it delivers what it reads, so a turn waits for it. */
const OLD_PUMP = {
  name: "channelSegmentPumpWorkflow",
  queueName: "channel-segments",
  /** Past this a pump is dead: it lives a debounce and a delivery. */
  maxAgeMs: 15 * 60_000,
  /** Past this an enqueued pump is stranded: a live pod of its version
   *  dequeues one in about a second, and once the last of them is gone none
   *  ever runs. */
  maxEnqueuedMs: 2 * 60_000,
  waitMs: 5_000,
  maxWaits: 60,
};

async function oldPumpLive(segmentId: string): Promise<boolean> {
  const now = Date.now();
  const pumps = await DBOS.listWorkflows({
    workflowName: OLD_PUMP.name,
    queueName: OLD_PUMP.queueName,
    status: ["ENQUEUED", "PENDING"],
    startTime: new Date(now - OLD_PUMP.maxAgeMs).toISOString(),
  });
  return pumps.some(
    (w) =>
      w.queuePartitionKey === segmentId &&
      (w.status === "PENDING" || w.createdAt >= now - OLD_PUMP.maxEnqueuedMs),
  );
}

/** Take the segment's next turn, past what its trigger no longer takes as
 *  news (`max_age_s` since it was placed, plus `STALE_GRACE_MS`): a turn the
 *  sweep debounces days late doesn't answer it. */
async function takeStep(segmentId: string): Promise<TakenTurn | null> {
  const rt = runtime;
  if (!rt) return null;
  const segment = await rt.segments.turnSegment(segmentId);
  const trigger = segment?.triggerId
    ? await rt.automations.findTriggerById(segment.triggerId)
    : null;
  const maxAgeS =
    (trigger
      ? conversationTriggerConfig(trigger, CONVERSATIONAL_EVENT_TYPES)
      : null
    )?.max_age_s ?? DEFAULT_MAX_AGE_S;
  return rt.segments.take(
    segmentId,
    TURN_MESSAGES,
    new Date(Date.now() - maxAgeS * 1000 - STALE_GRACE_MS),
  );
}

/**
 * How long past its trigger's `max_age_s` a placed message is still taken.
 * `max_age_s` is judged when the message arrives (`offerIngestedMessages`);
 * a turn takes it later: after the debounce (`max_wait_ms`, at most 2
 * minutes), a wait for a previous version's pump (at most 5), or, when its
 * debounce was lost, the sweep that finds it (every 5 minutes; a stopped
 * take once it is `STALE_MS` old). Without this a trigger whose `max_age_s`
 * is under its debounce would drop every turn, and the sweep would drop
 * what it exists to deliver.
 */
const STALE_GRACE_MS = 30 * 60_000;

async function channelSegmentTurnWorkflowFn(
  input: SegmentTurnInput,
): Promise<void> {
  for (
    let waits = 0;
    waits < OLD_PUMP.maxWaits &&
    (await DBOS.runStep(() => oldPumpLive(input.segmentId), {
      name: "oldPumpLive",
    }));
    waits++
  ) {
    await DBOS.sleep(OLD_PUMP.waitMs);
  }
  for (let turn = 0; turn < MAX_TURNS_PER_RUN; turn++) {
    const taken: TakenTurn | null = await DBOS.runStep(
      () => takeStep(input.segmentId),
      { name: "takeSegmentTurn", retriesAllowed: true, maxAttempts: 3 },
    );
    let outcome: TurnOutcome;
    if (!taken) {
      outcome = await DBOS.runStep(() => segmentGone(input), {
        name: "segmentGone",
      });
    } else if (!taken.through) {
      return;
    } else {
      const range: TurnRange = { after: taken.after, through: taken.through };
      try {
        outcome = await DBOS.runStep(() => deliverTurn(input, range), {
          name: "deliverSegmentTurn",
          retriesAllowed: true,
          maxAttempts: 3,
          intervalSeconds: 5,
        });
      } catch (err) {
        // Delivered again by the next turn, it would fail again and hold up
        // every later message of the segment: dropped instead.
        console.error(
          `[automations] channel segment ${input.segmentId} turn failed; its messages are dropped`,
          err,
        );
        await DBOS.runStep(() => dropStep(input, range), {
          name: "dropSegmentTurn",
        });
        outcome = { skipped: "failed" };
      }
    }
    if (taken?.through) {
      const through = taken.through;
      await DBOS.runStep(
        async () => runtime?.segments.finishTake(input.segmentId, through),
        { name: "finishSegmentTurn" },
      );
    }
    if ("skipped" in outcome && outcome.skipped !== "nothing_to_deliver") {
      console.log(
        `[automations] channel segment ${input.segmentId} not delivered: ${outcome.skipped}`,
      );
    }
    if (!taken?.more) return;
  }
}

const TURN_WORKFLOW_NAME = "channelSegmentTurnWorkflow";
let registered: typeof channelSegmentTurnWorkflowFn | null = null;

/** The trigger's debounce when nothing says otherwise (`quiet_ms`,
 *  `max_wait_ms`). */
const DEFAULT_DEBOUNCE: DebounceConfig = channelMessageConfig(null)
  ?.debounce ?? { quiet_ms: 2_500, max_wait_ms: 10_000 };
const DEFAULT_MAX_AGE_S = channelMessageConfig(null)?.max_age_s ?? 45 * 60;

/**
 * Debounce the segment's next turn: the first call of a burst opens a
 * debouncer, each later one restarts its quiet period, and when it ends one
 * turn runs. Always in `channelSegmentDebounceWorkflow`, which nobody waits
 * for (the SDK's acknowledgement can take long): started in process, or as
 * a child from a workflow (recorded, so a replay takes the same path). A
 * DBOS step can start no workflow: one run through `placingTurns` records
 * the turn, for its workflow to debounce (`channel-step-turns.ts`); another
 * leaves it placed, for the sweep.
 */
export async function debounceSegmentTurn(
  call: SegmentDebounce,
): Promise<void> {
  if (DBOS.isInStep()) {
    const placed = stepTurns.getStore();
    if (placed) placed.push(call);
    else {
      console.warn(
        `[automations] channel segment ${call.segmentId}: placed in a step that doesn't record its turns; the sweep debounces it`,
      );
    }
    return;
  }
  if (!debounceWorkflow) {
    throw new Error("The channel segment turn is not registered");
  }
  const maxWaitMs = (call.debounce ?? DEFAULT_DEBOUNCE).max_wait_ms;
  await DBOS.startWorkflow(debounceWorkflow, {
    timeoutMS: Math.max(DEBOUNCE_TIMEOUT_MIN_MS, maxWaitMs + 30_000),
  })(call);
}

/**
 * The shortest a debounce workflow may run. dbos-sdk 4.21.6's `debounce()`
 * waits up to 1000s for a debouncer's acknowledgement, which never comes
 * when the message reached one that had just closed (its turn takes the
 * message anyway). Such a run would hold `DBOS.shutdown()` past the pod's
 * grace, and the shutdown's hand-off with it. Its timeout cancels it; the
 * debouncer it started inherits the deadline (it lives `max_wait_ms`), the
 * turn doesn't (`timeoutMS: null`). A debounce cut short leaves its
 * messages placed, for the sweep.
 */
const DEBOUNCE_TIMEOUT_MIN_MS = 60_000;

const DEBOUNCE_WORKFLOW_NAME = "channelSegmentDebounceWorkflow";
let debounceWorkflow: typeof debounceWorkflowFn | null = null;

/** The segment's `Debouncer`, keyed by the segment and the workflow
 *  version: a debouncer of another version, which no process of this one
 *  runs, never holds this one's key. */
async function debounceWorkflowFn(call: SegmentDebounce): Promise<void> {
  if (!registered)
    throw new Error("The channel segment turn is not registered");
  const { debounce = DEFAULT_DEBOUNCE, ...input } = call;
  // The SDK refuses a period of 0, and reads a timeout of 0 as none.
  await new Debouncer({
    workflow: registered,
    debounceTimeoutMs: Math.max(1, debounce.max_wait_ms),
    startWorkflowParams: {
      queueName: CHANNEL_SEGMENTS_QUEUE,
      enqueueOptions: { queuePartitionKey: input.segmentId },
      // Not the debounce workflow's deadline: a turn runs as long as it
      // takes.
      timeoutMS: null,
    },
  }).debounce(
    `${DBOS_WORKFLOW_VERSION}:${input.segmentId}`,
    Math.max(1, debounce.quiet_ms),
    input,
  );
}

/**
 * How far back the sweep looks for messages no turn took: the longest a
 * trigger takes a message as new (`max_age_s`, at most 7 days). Segments
 * are kept 30 days, but a message older than any trigger's age isn't news.
 */
const SWEEP_SINCE_MS = 7 * 24 * 60 * 60_000;
/** A debouncer, a turn or a take older than this outlived any process that
 *  could run it: a debouncer lives `max_wait_ms` (at most 2 min), a turn a
 *  few deliveries. */
const STALE_MS = 15 * 60_000;

/**
 * Cancel this automation's debouncers and turns no process will run: a
 * debouncer past its deadline (its process died, or it is of a version no
 * process runs) holds its segment's key, and a turn of another version (or a
 * notice, on the same queue) dequeued long ago holds its segment's partition.
 * What a turn would have delivered stays placed or taken; the sweep debounces
 * it again.
 */
export async function cancelStaleSegmentWorkflows(): Promise<void> {
  const before = new Date(Date.now() - STALE_MS).toISOString();
  const debouncers = await DBOS.listWorkflows({
    workflowName: "_dbos_debouncer_workflow",
    status: ["ENQUEUED", "PENDING"],
    endTime: before,
    loadInput: true,
  });
  const turns = await DBOS.listWorkflows({
    queueName: CHANNEL_SEGMENTS_QUEUE,
    status: ["PENDING"],
    dequeuedBefore: before,
  });
  const stale = [
    ...debouncers.filter((w) => debouncesTurn(w.input)),
    ...turns.filter((w) => w.applicationVersion !== DBOS_WORKFLOW_VERSION),
  ];
  for (const w of stale) {
    await DBOS.cancelWorkflow(w.workflowID).catch((err) =>
      console.error(
        `[automations] stale channel segment workflow ${w.workflowID} not cancelled`,
        err,
      ),
    );
  }
}

/** Whether a debouncer's input starts this file's turn (its second
 *  argument names the workflow). */
function debouncesTurn(input: unknown[] | undefined): boolean {
  const cfg = input?.[1];
  return (
    typeof cfg === "object" &&
    cfg !== null &&
    "workflowName" in cfg &&
    cfg.workflowName === TURN_WORKFLOW_NAME
  );
}

/**
 * Every few minutes, once across processes: cancel what no process will
 * run, then debounce a turn for every segment with messages left
 * undelivered (a process that died between placing and debouncing) or a
 * take not finished (its turn stopped after taking). A segment whose
 * debouncer is open joins it; a turn that finds nothing ends.
 */
async function channelSegmentSweepWorkflowFn(): Promise<void> {
  await DBOS.runStep(cancelStaleSegmentWorkflows, {
    name: "cancelStaleSegmentWorkflows",
  });
  const { turns: reoffered } = await DBOS.runStep(placingTurns(reofferStep), {
    name: "reoffer",
  });
  for (const turn of reoffered) await debounceOrLog(turn);
  const pending = await DBOS.runStep(
    async () =>
      (await runtime?.segments.pendingSegments(
        new Date(Date.now() - SWEEP_SINCE_MS),
        new Date(Date.now() - STALE_MS),
        SWEEP_SEGMENTS_LIMIT,
      )) ?? [],
    { name: "pendingSegments" },
  );
  for (const segment of pending) await debounceOrLog(segment);
  if (pending.length > 0) {
    console.log(
      `[automations] channel sweep debounced ${pending.length} segments left undelivered`,
    );
  }
  // Last: a run it restarts debounces its own turns.
  const { restartStrandedChannelEvents } = await import(
    "./channel-event-workflow"
  );
  await restartStrandedChannelEvents();
}

/** One segment's debounce failing doesn't stop the sweep: the next run
 *  finds that segment again. */
async function debounceOrLog(call: SegmentDebounce): Promise<void> {
  try {
    await debounceSegmentTurn(call);
  } catch (err) {
    console.error(
      `[automations] channel sweep: segment ${call.segmentId} not debounced`,
      err,
    );
  }
}

/** Segments the sweep debounces at most per run, most recent first; the
 *  rest, the next runs. Each is a debouncer and a turn. */
const SWEEP_SEGMENTS_LIMIT = 200;

/** Messages the sweep offers at most per run, and of one organization; the
 *  rest, the next. */
const REOFFER_LIMIT = 500;
const REOFFER_PER_ORGANIZATION = 100;
/** A message stored this recently may still be in its own offer. */
const REOFFER_AFTER_MS = 5 * 60_000;
/** How far back the sweep looks for messages never offered, whatever a
 *  trigger's `max_age_s`: a failed offer is found within a run or two, and
 *  a longer look would read days of every organization's messages each
 *  run. */
const REOFFER_SINCE_MAX_MS = 60 * 60_000;

/**
 * Offer what was stored but never offered (its offer failed; its run
 * stopped), while some trigger still takes it as news: each trigger judges
 * its own `max_age_s` against now. Run through `placingTurns`: the turns it
 * places are recorded for the sweep's body to debounce. Returns how many
 * messages it offered.
 */
async function reofferStep(): Promise<number> {
  const rt = runtime;
  const deps = channelMessageDispatch();
  if (!rt || !deps) return 0;
  // Conversation triggers and plain ones alike: each takes a message as
  // news for its own `max_age_s`.
  const maxAgeS = Math.max(
    0,
    ...(await rt.segments.conversationEventTriggers(MESSAGE_EVENT_TYPES)).map(
      (t) => {
        const taken = messageTrigger(t);
        return typeof taken === "object" && taken ? taken.config.max_age_s : 0;
      },
    ),
  );
  if (maxAgeS === 0) return 0;
  const now = Date.now();
  const messages = await rt.channels.unofferedMessages(
    new Date(now - Math.min(maxAgeS * 1000, REOFFER_SINCE_MAX_MS)),
    new Date(now - REOFFER_AFTER_MS),
    REOFFER_LIMIT,
    REOFFER_PER_ORGANIZATION,
  );
  const batches = new Map<string, typeof messages>();
  for (const m of messages) {
    const key = `${m.organizationId}\u0000${m.source}`;
    batches.set(key, [...(batches.get(key) ?? []), m]);
  }
  for (const batch of batches.values()) {
    const [first] = batch;
    if (!first) continue;
    let allowed: InsertedMessage[];
    try {
      // What the connections' policies refuse is marked offered here.
      allowed = deps.policy ? await deps.policy(batch) : batch;
    } catch (err) {
      console.error(
        `[automations] channel sweep: the policy of ${batch.length} messages was not applied; they wait for the next sweep`,
        err,
      );
      continue;
    }
    // Never throws: a failure is logged and leaves what it didn't decide
    // unoffered, for the next sweep.
    await offerIngestedMessages(
      deps,
      first.organizationId,
      first.source,
      allowed,
      now,
    );
  }
  if (messages.length > 0) {
    console.log(
      `[automations] channel sweep offered ${messages.length} messages never offered`,
    );
  }
  return messages.length;
}

let sweepWorkflow: typeof channelSegmentSweepWorkflowFn | null = null;

/** Run the sweep now, besides its schedule. `atBoot`: once per version and
 *  five minutes across the pods that boot together in a rollout. */
export async function sweepChannelSegments({
  atBoot = false,
}: {
  atBoot?: boolean;
} = {}): Promise<void> {
  if (!sweepWorkflow) {
    throw new Error("The channel segment turn is not registered");
  }
  const slot = Math.floor(Date.now() / (5 * 60_000));
  await DBOS.startWorkflow(
    sweepWorkflow,
    atBoot
      ? {
          workflowID: `channel-segment-sweep:boot:${DBOS_WORKFLOW_VERSION}:${slot}`,
        }
      : {},
  )();
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelSegmentTurnWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(channelSegmentTurnWorkflowFn, {
    name: TURN_WORKFLOW_NAME,
  });
  debounceWorkflow = DBOS.registerWorkflow(debounceWorkflowFn, {
    name: DEBOUNCE_WORKFLOW_NAME,
  });
  sweepWorkflow = DBOS.registerWorkflow(channelSegmentSweepWorkflowFn, {
    name: "channelSegmentSweepWorkflow",
  });
  DBOS.registerScheduled(sweepWorkflow, {
    name: "channelSegmentSweepWorkflow",
    crontab: "*/5 * * * *",
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
