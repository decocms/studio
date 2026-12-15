/**
 * `channel_message` starters, after a batch is stored: every source writes
 * through the same ingestion (a worker's route, Jira, the hub forwarder),
 * and the messages a batch stored for the first time are offered to the
 * org's `channel_message` triggers. A message a trigger's filter accepts is
 * claimed once per trigger (`claimTriggerFire`, so the real-time route and
 * the forwarder's later copy never both fire), placed in its segment
 * (`segmentMessage`, one Studio thread per segment), and handed to the
 * segment's pump (`channel-segment-pump.ts`), which debounces a burst into
 * one turn on that thread.
 *
 * A message older than its trigger (`triggerStartsAt`), or than the
 * trigger's `max_age_s` when it arrives, starts nothing; neither does one
 * dated more than `MAX_FUTURE_SKEW_MS` ahead, one the connection's own
 * account wrote (its replies would answer themselves), or one past the
 * trigger's `per_conversation_per_minute` or the hourly caps of its
 * automation and organization (`storage/channel-segments.ts`).
 *
 * A trigger with `addressed: "any"` starts nothing for now: it would take
 * every message of a group, the bot's own included, and the own-account
 * check works from the connection's id and name, not from an author kind the
 * workers report. AUTOMATION_TRIGGER_ADD refuses it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  type ChannelMessageTriggerConfig,
  ChannelMessageTriggerConfigSchema,
  channelMessageMatches,
  type DebounceConfig,
} from "@decocms/shared/automations/channel-message";
import type { AutomationsStorage } from "@/storage/automations";
import type {
  ChannelSegmentsStorage,
  ConversationFacts,
  HandedOver,
  PumpSegment,
  SegmentPlacement,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import type { IngestResult, InsertedMessage } from "@/storage/channels";
import type { Automation, AutomationTrigger } from "@/storage/types";
import {
  afterDmCutover,
  type DmTurnTarget,
  isDexDmTrigger,
  triggerStartsAt,
} from "@/tools/channel-accounts/dm-channel";
import {
  type ConnectionAccount,
  isDirect,
  isOwnAccount,
} from "@/tools/channels/conversation-display";
import { type EventShare, isOwnAuthor } from "@/tools/channels/virtual";
import { triggerEventContext } from "./automation-event-dispatcher";
import type { ContextMessagePart } from "./dbos-workflow";

export interface PumpInput {
  organizationId: string;
  segmentId: string;
  /** The segment's first undelivered message: a burst opens one pump. */
  firstMessageId: string;
  /** Set when Dex's DM automation took a hand-over into the segment: where
   *  the founder is told a turn won't be answered, should its trigger or
   *  automation be deleted before the turn (`noticeDmTurn`). */
  dm?: Omit<DmTurnTarget, "organizationId">;
}

/** `chseg-pump:<segment>:<first undelivered message>`. */
export const pumpWorkflowId = (input: PumpInput) =>
  `chseg-pump:${input.segmentId}:${input.firstMessageId}`;

/** The claim of one message for one trigger. */
export const channelMessageEventKey = (m: {
  connectionId: string;
  conversationId: string;
  externalId: string;
}) => `msg:${m.connectionId}:${m.conversationId}:${m.externalId}`;

/** Kinds of a Slack conversation that is not a channel: a top-level message
 *  there starts no platform thread. */
const SLACK_DIRECT_KINDS = new Set(["dm", "im", "mpim", "direct", "private"]);

/** Whether a top-level message starts its own platform thread (a Slack
 *  channel): segmentation then anchors a segment at each one. */
export function topLevelThreads(source: string, kind: string | null): boolean {
  return (
    source === "slack" && !!kind && !SLACK_DIRECT_KINDS.has(kind.toLowerCase())
  );
}

/** How far ahead of our clock a message's timestamp may be. */
const MAX_FUTURE_SKEW_MS = 2 * 60_000;

/** Whether the connection's own account wrote the message. */
export function writtenByOwnAccount(
  account: ConnectionAccount | undefined,
  message: Pick<InsertedMessage, "authorId" | "authorName">,
): boolean {
  if (!account) return false;
  return isOwnAccount(account, {
    id: message.authorId ?? "",
    name: message.authorName,
    email: null,
  });
}

export interface ChannelMessageDeps {
  automations: Pick<
    AutomationsStorage,
    "findActiveChannelMessageTriggers" | "claimTriggerFire" | "triggerFired"
  >;
  segments: Pick<
    ChannelSegmentsStorage,
    | "conversationFacts"
    | "connectionAccounts"
    | "place"
    | "handedOver"
    | "markHandedOver"
  >;
  /** Enqueue the segment's pump; a second call for the same pump is a no-op. */
  startPump: (input: PumpInput) => Promise<void>;
  /** Where these conversations are shared with `events` (`eventShares`).
   *  Unset, only the ingesting org's triggers are offered messages. */
  shares?: (
    organizationId: string,
    conversations: { connectionId: string; conversationId: string }[],
  ) => Promise<EventShare[]>;
  /** Dex's user (`dexUserId`): only Dex's DM automation (`isDexDmTrigger`)
   *  takes a hand-over. Unset, none does. */
  dexId?: () => Promise<string | null>;
  /** Runs `fn` with storages on one transaction. Unset, on these. */
  transaction?: <T>(fn: (tx: Store) => Promise<T>) => Promise<T>;
}

type Store = Pick<ChannelMessageDeps, "automations" | "segments">;

type ChannelTrigger = AutomationTrigger & { automation: Automation };

/** The trigger's config with its defaults, or null when what is stored
 *  doesn't parse. */
export function channelMessageConfig(
  params: string | null,
): ChannelMessageTriggerConfig | null {
  let raw: unknown = {};
  if (params) {
    try {
      raw = JSON.parse(params);
    } catch {
      return null;
    }
  }
  const parsed = ChannelMessageTriggerConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Of these virtual connections, the ids a `channel_message` trigger of their
 * organization may take messages from (one not narrowed to other
 * connections), read for all their organizations in one query.
 */
export async function listeningConnections(
  automations: Pick<AutomationsStorage, "findActiveChannelMessageTriggers">,
  virtuals: { organizationId: string; id: string }[],
): Promise<Set<string>> {
  const triggers = await automations.findActiveChannelMessageTriggers([
    ...new Set(virtuals.map((v) => v.organizationId)),
  ]);
  const heard = new Set<string>();
  for (const virtual of virtuals) {
    if (
      triggers.some((t) => {
        if (t.automation.organization_id !== virtual.organizationId) {
          return false;
        }
        const ids = channelMessageConfig(t.params)?.connection_ids;
        return !ids || ids.includes(virtual.id);
      })
    ) {
      heard.add(virtual.id);
    }
  }
  return heard;
}

const conversationRef = (connectionId: string, conversationId: string) =>
  `${connectionId}\u0000${conversationId}`;

/**
 * Offer a batch's new messages to the org's `channel_message` triggers and,
 * through each virtual connection over the connections holding them whose
 * key grants `events` (`deps.shares`), to the triggers of the organization
 * that added it: only the conversations that key reads, under the virtual
 * connection's id. From the cutover (`afterDmCutover`), an account's direct
 * chat with the number only in the org the account is mapped to, only
 * what is handed over, and only to Dex's DM automation. A message deleted
 * or withheld (`gone`) is offered to none. Returns the pumps started;
 * `taken` gets each handed-over message Dex's DM automation took there (now
 * or before, its pump started), and `unsettled` each whose outcome isn't
 * known: its pump didn't start, or what decides it failed (the shares,
 * Dex's user, the trigger).
 *
 * With `errors`, a failure is collected there and the rest still offered,
 * so a durable caller retries the offer (`offerStoredMessages`); without it
 * a failure reading the triggers throws and one on a message is logged.
 */
export async function dispatchChannelMessages(
  deps: ChannelMessageDeps,
  organizationId: string,
  source: string,
  inserted: InsertedMessage[],
  now = Date.now(),
  taken?: Set<string>,
  unsettled?: Set<string>,
  errors?: unknown[],
): Promise<PumpInput[]> {
  if (inserted.length === 0) return [];
  const collected = (offered: Promise<void>) =>
    errors
      ? offered.catch((err: unknown) => {
          console.error("[automations] channel_message offer failed", err);
          errors.push(err);
        })
      : offered;
  // Deleted or withheld: only a hand-over taken before is told (and its
  // pump started again), never offered.
  const live = inserted.filter((m) => !m.gone);
  const conversations = [
    ...new Map(
      inserted.map((m) => [
        conversationRef(m.connectionId, m.conversationId),
        { connectionId: m.connectionId, conversationId: m.conversationId },
      ]),
    ).values(),
  ];
  // Read once, and only when some trigger is offered a message.
  let read: Promise<Map<string, ConversationFacts>> | undefined;
  const factsOf = async (connectionId: string, conversationId: string) =>
    (
      await (read ??= deps.segments.conversationFacts(
        organizationId,
        conversations,
      ))
    ).get(conversationRef(connectionId, conversationId)) ?? {
      kind: null,
      labelValueIds: new Set<string>(),
    };
  const pumps = new Map<string, PumpInput>();
  // Each handed-over message taken, by the pump this call starts for it.
  const took = new Map<string, string>();
  // Each handed-over message whose outcome a failure left unknown.
  const lost = new Set<string>();
  const loseHandedOver = () => {
    for (const m of inserted) {
      if (m.handedOver)
        lost.add(conversationRef(m.conversationId, m.externalId));
    }
  };
  await collected(
    offer(
      deps,
      organizationId,
      source,
      live,
      (m) => factsOf(m.connectionId, m.conversationId),
      channelMessageEventKey,
      now,
      pumps,
      undefined,
      errors,
    ),
  );

  let shares: EventShare[] = [];
  try {
    shares = deps.shares
      ? await deps.shares(organizationId, conversations)
      : [];
  } catch (err) {
    console.error(
      "[automations] channel_message shared connections not read",
      err,
    );
    errors?.push(err);
    // Not "none took it": an earlier copy may have been taken.
    loseHandedOver();
  }
  // Dex's user: none (or no lookup) leaves nothing to take a hand-over, so
  // the source's agent answers it; a failed lookup leaves it unknown.
  let dexId: string | null = null;
  // A hand-over Dex's DM automation took before (`markHandedOver`, which
  // outlives its trigger): taken there, whatever changed since (the shares,
  // the mapping, the trigger, the message), offered to that trigger alone,
  // and its pump started again.
  let before = new Map<string, HandedOver>();
  // Not read: a hand-over taken before can't be told apart, so none is
  // offered (another trigger would take it again).
  let unread = false;
  const handedOver = inserted.filter((m) => m.handedOver);
  if (handedOver.length > 0) {
    try {
      dexId = (await deps.dexId?.()) ?? null;
      before = await deps.segments.handedOver(
        handedOver.map((m) => channelMessageEventKey(m)),
      );
    } catch (err) {
      console.error("[automations] Dex's user or its hand-overs not read", err);
      errors?.push(err);
      unread = true;
      loseHandedOver();
    }
  }
  const takenBefore = (m: InsertedMessage) =>
    m.handedOver ? before.get(channelMessageEventKey(m)) : undefined;
  for (const share of shares) {
    const shared: InsertedMessage[] = [];
    // An account's direct chat from the cutover: only Dex's DM automation.
    const dexOnly = new Set<string>();
    // A hand-over taken before: only the trigger that took it.
    const only = new Map<string, string>();
    for (const m of live) {
      if (
        m.connectionId !== share.originId ||
        !share.conversationIds.has(m.conversationId) ||
        (unread && m.handedOver)
      ) {
        continue;
      }
      const ref = conversationRef(m.conversationId, m.externalId);
      const prior = takenBefore(m);
      if (prior) {
        if (prior.pump.organizationId !== share.organizationId) continue;
        only.set(ref, prior.triggerId);
      }
      const after = afterDmCutover(m.ts.getTime());
      // Which are direct chats isn't known: from the cutover none is
      // offered, and a hand-over isn't settled.
      if (!prior && !share.dmChats && (m.handedOver || after)) {
        if (m.handedOver) lost.add(ref);
        continue;
      }
      const mapped = share.dmChats?.get(m.conversationId);
      const direct = mapped !== undefined && after;
      if (
        !prior &&
        ((direct && (!mapped || !m.handedOver)) ||
          // A reply sent through the share comes back as the account's own.
          isOwnAuthor(source, share.originAccountId, m.authorId))
      ) {
        continue;
      }
      if (direct) dexOnly.add(ref);
      // Addressed here only when addressed to the shared account, or said
      // to it in a 1:1 chat, which the hub doesn't mark: by someone, since
      // the account's own sends there can come without an author.
      const addressed =
        m.addressedConnectionId === share.originId ||
        (m.addressedConnectionId === null &&
          !!m.authorId &&
          isDirect((await factsOf(share.originId, m.conversationId)).kind));
      shared.push({
        ...m,
        connectionId: share.connectionId,
        addressedConnectionId: addressed ? share.connectionId : null,
      });
    }
    await collected(
      offer(
        deps,
        share.organizationId,
        source,
        shared,
        // Labels are the issuing organization's: none are shown here.
        async (m) => ({
          kind: (await factsOf(share.originId, m.conversationId)).kind,
          labelValueIds: new Set<string>(),
        }),
        // Claimed by the source's message: an org holding two shares of one
        // conversation takes each message once.
        (m) => channelMessageEventKey({ ...m, connectionId: share.originId }),
        now,
        pumps,
        { dexId, took, lost, dexOnly, only },
        errors,
      ),
    );
  }

  // Taken before, though not placed again now (its trigger off, edited or
  // deleted, its share's key not opening, the message gone): its pump is
  // started again, a no-op once it exists. One that never started delivers
  // the turn, or tells the founder it won't be answered.
  for (const m of inserted) {
    const ref = conversationRef(m.conversationId, m.externalId);
    const prior = takenBefore(m);
    if (!prior || took.has(ref)) continue;
    const id = pumpWorkflowId(prior.pump);
    if (!pumps.get(id)?.dm) pumps.set(id, prior.pump);
    took.set(ref, id);
  }

  const started: PumpInput[] = [];
  const failed = new Set<string>();
  for (const pump of pumps.values()) {
    try {
      await deps.startPump(pump);
      started.push(pump);
    } catch (err) {
      failed.add(pumpWorkflowId(pump));
      console.error(
        `[automations] channel segment pump ${pumpWorkflowId(pump)} not enqueued`,
        err,
      );
    }
  }
  // A hand-over whose pump didn't start is neither taken nor not: it is
  // placed, and a retry of it starts its pump.
  for (const [ref, pump] of took) {
    if (failed.has(pump)) unsettled?.add(ref);
    else taken?.add(ref);
  }
  for (const ref of lost) unsettled?.add(ref);
  return started;
}

/**
 * Offer messages to one org's triggers, adding the pumps to start. With
 * `handover` (a share's org), a handed-over message Dex's DM automation
 * takes is noted in `took`, or in `lost` when that trigger fails on it, and
 * only it follows the thread the source's agent names (`agentThreadId`).
 * A message in `dexOnly` is offered to Dex's DM automation alone: one
 * edited out of its shape, or another on the chat, would answer beside the
 * source's agent, which is told none took it. One in `only` (a hand-over
 * taken before) is offered to the trigger that took it alone, as taken.
 * A failure on a message is logged, and collected in `errors` when given.
 */
async function offer(
  deps: ChannelMessageDeps,
  organizationId: string,
  source: string,
  inserted: InsertedMessage[],
  factsOf: (m: InsertedMessage) => Promise<ConversationFacts>,
  claimKey: (m: InsertedMessage) => string,
  now: number,
  pumps: Map<string, PumpInput>,
  handover?: {
    dexId: string | null;
    took: Map<string, string>;
    lost: Set<string>;
    dexOnly: Set<string>;
    only: Map<string, string>;
  },
  errors?: unknown[],
): Promise<void> {
  if (inserted.length === 0) return;
  const triggers: {
    trigger: ChannelTrigger;
    config: ChannelMessageTriggerConfig;
  }[] = [];
  for (const trigger of await deps.automations.findActiveChannelMessageTriggers(
    organizationId,
  )) {
    const config = channelMessageConfig(trigger.params);
    if (config?.addressed === "any") {
      console.warn(
        `[automations] channel_message trigger ${trigger.id} takes every message ("any"), which isn't supported yet; skipped`,
      );
    } else if (config) {
      triggers.push({ trigger, config });
    } else {
      console.warn(
        `[automations] channel_message trigger ${trigger.id} has a config that doesn't parse; skipped`,
      );
    }
  }
  if (triggers.length === 0) return;

  const accounts = await deps.segments.connectionAccounts(organizationId, [
    ...new Set(inserted.map((m) => m.connectionId)),
  ]);

  const ordered = [...inserted].sort(
    (a, b) =>
      a.ts.getTime() - b.ts.getTime() || (a.externalId < b.externalId ? -1 : 1),
  );
  for (const message of ordered) {
    const conversation = await factsOf(message);
    if (message.ts.getTime() > now + MAX_FUTURE_SKEW_MS) {
      console.warn(
        `[automations] channel message ${message.externalId} is dated ${message.ts.toISOString()}, ahead of now; it starts nothing`,
      );
      continue;
    }
    if (writtenByOwnAccount(accounts.get(message.connectionId), message)) {
      continue;
    }
    const ref = conversationRef(message.conversationId, message.externalId);
    for (const { trigger, config } of triggers) {
      const took = handover?.only.get(ref);
      if (took !== undefined && took !== trigger.id) continue;
      const dex =
        took !== undefined ||
        (!!handover &&
          isDexDmTrigger(
            trigger.automation.created_by,
            config,
            handover.dexId,
          ));
      if (handover?.dexOnly.has(ref) && !dex) continue;
      const handed = dex && message.handedOver === true;
      const key = claimKey(message);
      try {
        if (
          !channelMessageMatches(config, {
            connectionId: message.connectionId,
            conversationId: message.conversationId,
            authorId: message.authorId,
            kind: message.kind,
            text: message.text,
            replyTo: message.replyTo,
            mentions: message.mentions,
            addressedConnectionId: message.addressedConnectionId,
            labelValueIds: conversation.labelValueIds,
          })
        ) {
          continue;
        }
        const ts = message.ts.getTime();
        if (ts < triggerStartsAt(trigger.created_at)) continue;
        // `again`: a copy of one taken before, which doesn't move the
        // segment's thread (the worker may have reset it since) and was held
        // to the rate and caps when it was taken.
        const place = (tx: Store, again = false) =>
          tx.segments.place(
            config.segmentation,
            {
              organizationId,
              automationId: trigger.automation_id,
              triggerId: trigger.id,
              connectionId: message.connectionId,
              conversationId: message.conversationId,
              messageId: message.externalId,
              authorId: message.authorId,
              ts: message.ts,
              threadId: message.threadId,
              replyTo: message.replyTo,
              topLevelThreads: topLevelThreads(source, conversation.kind),
              adoptThreadId: config.thread_id ?? null,
              // Dex's DM automation continues the thread the worker has now.
              agentThreadId: handed && !again ? message.agentThreadId : null,
            },
            again
              ? undefined
              : {
                  perConversationPerMinute: config.per_conversation_per_minute,
                  now: new Date(now),
                },
          );
        const pumpOf = (placed: SegmentPlacement): PumpInput => ({
          organizationId,
          segmentId: placed.segmentId,
          firstMessageId: placed.firstUndeliveredId,
          ...(handed
            ? {
                dm: {
                  connectionId: message.connectionId,
                  conversationId: message.conversationId,
                  userId: trigger.automation.created_by,
                },
              }
            : {}),
        });
        // Claimed before the checks below: a copy of one already taken (a
        // retried hand-over) is taken, whatever they would say now. Claimed,
        // checked and placed in one transaction, so a claim is never seen
        // without what came of it, a concurrent copy waits for it, and a
        // placement that fails leaves no claim: the offer can run again.
        const decide = async (tx: Store) => {
          if (!(await tx.automations.claimTriggerFire(trigger.id, key))) {
            if (
              !handed ||
              (await tx.automations.triggerFired(trigger.id, `refused:${key}`))
            ) {
              return null;
            }
            // Taken by an earlier copy, placed with its claim: its pump is
            // started again (the same pump, a no-op once it exists).
            const again = await place(tx, true);
            return again.placed ? again : null;
          }
          // A later copy of a hand-over refused here is not taken either.
          const refuse = async () => {
            if (handed) {
              await tx.automations.claimTriggerFire(
                trigger.id,
                `refused:${key}`,
              );
            }
            return null;
          };
          if (now - ts > config.max_age_s * 1000) return refuse();
          const placed = await place(tx);
          if (!placed.placed) {
            console.warn(
              `[automations] channel_message trigger ${trigger.id} skipped a message: ${placed.why}`,
            );
            return refuse();
          }
          // Taken as a hand-over: found by its key on a retry, whatever
          // is deleted since.
          if (handed) {
            await tx.segments.markHandedOver(key, {
              triggerId: trigger.id,
              pump: pumpOf(placed),
            });
          }
          return placed;
        };
        const placed = deps.transaction
          ? await deps.transaction(decide)
          : await decide(deps);
        if (!placed) continue;
        const pump = pumpOf(placed);
        const id = pumpWorkflowId(pump);
        if (!pumps.get(id)?.dm) pumps.set(id, pump);
        if (handed) handover?.took.set(ref, id);
      } catch (err) {
        console.error(
          `[automations] channel_message trigger ${trigger.id} failed on a message`,
          err,
        );
        errors?.push(err);
        // Not "not taken" while a claim stands (an earlier copy took it, or
        // one is deciding it now); with none, its transaction left nothing.
        if (
          handed &&
          (await deps.automations
            .triggerFired(trigger.id, key)
            .catch(() => true))
        ) {
          handover?.lost.add(ref);
        }
      }
    }
  }
}

/** Characters of each message's text in a turn; the tools read more. */
const MESSAGE_TEXT_LIMIT = 4000;
const clip = (text: string | null) =>
  text && text.length > MESSAGE_TEXT_LIMIT
    ? `${text.slice(0, MESSAGE_TEXT_LIMIT)}[…]`
    : text;
/** Thread statuses with a run working (or waiting on input). */
const BUSY_STATUSES = new Set(["in_progress", "requires_action"]);

/**
 * How long a pump waits before delivering: until `quiet_ms` after the newest
 * undelivered message arrived, at most `max_wait_ms` after the first did.
 * Zero when the thread has a run working: the turn queues behind it anyway.
 */
export function debounceWaitMs(
  segment: Pick<
    PumpSegment,
    "firstPendingAt" | "lastPendingAt" | "threadStatus"
  >,
  debounce: DebounceConfig,
  now: number,
): number {
  if (!segment.firstPendingAt || !segment.lastPendingAt) return 0;
  if (segment.threadStatus && BUSY_STATUSES.has(segment.threadStatus)) {
    return 0;
  }
  const deadline = Math.min(
    segment.lastPendingAt.getTime() + debounce.quiet_ms,
    segment.firstPendingAt.getTime() + debounce.max_wait_ms,
  );
  return Math.max(0, deadline - now);
}

/** A turn's id: one per segment and last message, so a retried delivery
 *  collapses onto the turn it already queued. */
export function turnMessageId(segmentKey: string, lastMessageId: string) {
  const hash = createHash("sha256")
    .update(`${segmentKey}\u0000${lastMessageId}`)
    .digest("hex")
    .slice(0, 32);
  return `chmsg-${hash}`;
}

/**
 * A turn's parts: the automation's own instruction on the thread's first
 * turn, then the messages as untrusted event data with where to reply.
 */
export function segmentTurnParts(input: {
  instruction: ContextMessagePart[];
  connectionId: string;
  conversationId: string;
  segmentKey: string;
  messages: UndeliveredMessage[];
}): ContextMessagePart[] {
  const last = input.messages.at(-1);
  const [event] = triggerEventContext({
    source: "channels",
    type: "channel.message",
    data: {
      connection_id: input.connectionId,
      conversation_id: input.conversationId,
      segment_key: input.segmentKey,
      // Where a reply goes: CHANNELS_ACTION_SEND send_message with reply_to.
      reply: last
        ? {
            connection_id: input.connectionId,
            conversation_id: input.conversationId,
            message_id: last.id,
          }
        : null,
      messages: input.messages.map((m) => ({
        id: m.id,
        ts: m.ts.toISOString(),
        author: m.authorName ?? m.authorId,
        text: clip(m.text),
        ...(m.derivedText ? { derived_text: clip(m.derivedText) } : {}),
        ...(m.replyTo ? { reply_to: m.replyTo } : {}),
        ...(m.threadId ? { thread_id: m.threadId } : {}),
      })),
    },
  });
  const intro: ContextMessagePart = {
    type: "text",
    text: "New messages in a channel conversation. Answer with CHANNELS_ACTION_SEND (send_message, with `reply` from the event data as its target) when an answer is due; read more of the conversation with CHANNELS_MESSAGE_LIST.",
  };
  return [...input.instruction, intro, ...(event?.parts ?? [])];
}

let wired: ChannelMessageDeps | null = null;

/** Wire the `channel_message` dispatch (app.ts). Unset, ingestion starts
 *  nothing. */
export function setChannelMessageDispatcher(
  deps: ChannelMessageDeps | null,
): void {
  wired = deps;
}

/** A batch's first-time messages, as a workflow records them: dates as ISO
 *  strings, which every serializer keeps. */
export interface StoredMessages {
  organizationId: string;
  source: string;
  /** When the batch arrived (ms): `max_age_s` is judged against it, however
   *  late a retry offers it. */
  receivedAt: number;
  messages: (Omit<InsertedMessage, "ts"> & { ts: string })[];
}

export function storedMessages(
  organizationId: string,
  source: string,
  inserted: InsertedMessage[],
  receivedAt = Date.now(),
): StoredMessages {
  return {
    organizationId,
    source,
    receivedAt,
    messages: inserted.map((m) => ({ ...m, ts: m.ts.toISOString() })),
  };
}

const deferred = new AsyncLocalStorage<StoredMessages[]>();

/**
 * Run `fn` (a DBOS step that ingests) with the dispatch of what it stores
 * deferred: each batch without a hand-over is collected in `stored` instead
 * of offered, for the workflow to offer in steps of its own
 * (`dispatchStoredMessages`), which DBOS retries. A hand-over is still
 * dispatched in place, for its answer.
 */
export async function deferDispatch<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stored: StoredMessages[] }> {
  const stored: StoredMessages[] = [];
  const result = await deferred.run(stored, fn);
  return { result, stored };
}

/**
 * Offer what an ingested batch stored for the first time to the org's
 * `channel_message` triggers. Never throws: the batch is stored, and a retry
 * of it would store nothing new, so a failure here is logged. How many
 * handed-over messages Dex's DM automation took; null when a hand-over's
 * outcome isn't settled (its pump didn't start, or the dispatch failed), so
 * the source asks again. Inside `deferDispatch`, a batch without a hand-over
 * is collected for the workflow instead, and answers 0.
 */
export async function dispatchIngestedMessages(
  organizationId: string,
  source: string,
  result: IngestResult,
): Promise<number | null> {
  const deps = wired;
  const taken = new Set<string>();
  const unsettled = new Set<string>();
  if (!deps || result.inserted.length === 0) return 0;
  const into = deferred.getStore();
  if (into && !result.inserted.some((m) => m.handedOver)) {
    into.push(storedMessages(organizationId, source, result.inserted));
    return 0;
  }
  try {
    await dispatchChannelMessages(
      deps,
      organizationId,
      source,
      result.inserted,
      Date.now(),
      taken,
      unsettled,
    );
  } catch (err) {
    console.error(
      `[automations] channel_message dispatch failed for ${result.inserted.length} messages:`,
      err,
    );
    if (result.inserted.some((m) => m.handedOver)) return null;
  }
  return unsettled.size > 0 ? null : taken.size;
}

/**
 * Offer a recorded batch (`StoredMessages`) to the triggers, its pumps left
 * for the next step (`startSegmentPumps`). Never throws: what failed is
 * counted in `failures`, and the workflow offers the batch again; a message a
 * trigger already claimed is placed, with its claim, and not offered again.
 */
export async function offerStoredMessages(
  batch: StoredMessages,
): Promise<{ pumps: PumpInput[]; failures: number }> {
  const deps = wired;
  if (!deps) return { pumps: [], failures: 0 };
  const errors: unknown[] = [];
  const pumps = await dispatchChannelMessages(
    { ...deps, startPump: async () => {} },
    batch.organizationId,
    batch.source,
    batch.messages.map((m) => ({ ...m, ts: new Date(m.ts) })),
    batch.receivedAt,
    undefined,
    undefined,
    errors,
  );
  return { pumps, failures: errors.length };
}

/** Start the pumps an offer placed messages for; each a no-op once it
 *  exists. Throws when one doesn't start, so its step retries. */
export async function startSegmentPumps(pumps: PumpInput[]): Promise<void> {
  const deps = wired;
  if (!deps) throw new Error("The channel_message dispatch is not wired");
  for (const pump of pumps) await deps.startPump(pump);
}
