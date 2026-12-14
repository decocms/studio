/**
 * `channel_event` starters: an automation that runs on new messages of one
 * channel connection, or of one of its conversations. Every source writes
 * through the same ingestion (a worker's route, Jira, the hub forwarder);
 * after a batch is stored, the messages it stored for the first time are
 * matched against the org's triggers on their connections, and each match
 * enqueues one fire with the message as its target (`channel-run.ts`).
 *
 * Only a first write fires. An edit, a retried batch or the hub's later copy
 * of a message is an upsert and starts nothing; the fire's workflow id, keyed
 * by trigger and message, makes an enqueue that runs twice start one run.
 * A message older than its trigger, or than `FRESH_MS` (history a backfill
 * brings in), starts nothing either.
 *
 * Providers will add their own kinds of event next to `message` and
 * `addressed` (a Jira issue's status change), matched the same way on the
 * fields they normalize.
 */

import { createHash } from "node:crypto";
import { mapBounded } from "@decocms/shared/std";
import { z } from "zod";
import type { AutomationsStorage } from "@/storage/automations";
import type { IngestResult, InsertedMessage } from "@/storage/channels";
import type { AutomationTrigger } from "@/storage/types";
import { paramsMatch } from "./automation-event-dispatcher";
import type { ChannelTarget } from "./channel-run";
import type { FireAutomationContext } from "./dbos-workflow";

/** `message`: any new message; `addressed`: one addressed to the bot of the
 *  trigger's connection (a DM to it, a mention of it, a reply to it). */
export const ChannelTriggerEventSchema = z.enum(["message", "addressed"]);
export type ChannelTriggerEvent = z.infer<typeof ChannelTriggerEventSchema>;

/** A message as triggers see it: what a filter matches on. */
export interface ChannelMessageEvent {
  source: string;
  /** The connection holding its conversation. */
  connectionId: string;
  conversationId: string;
  threadId: string | null;
  messageId: string;
  /** ISO. */
  ts: string;
  kind: string | null;
  authorId: string | null;
  authorName: string | null;
  text: string | null;
  addressed: boolean;
  /** Whose bot it is addressed to, which an `addressed` trigger watches. */
  addressedConnectionId: string | null;
}

/** The fields of `ChannelMessageEvent` a trigger's filter may name. */
const FILTER_FIELDS = new Set<string>([
  "source",
  "conversationId",
  "threadId",
  "messageId",
  "kind",
  "authorId",
  "authorName",
  "text",
  "addressed",
]);
const MAX_FILTER_FIELDS = 10;

const Scalar = z.union([z.string().max(1000), z.number(), z.boolean()]);

/**
 * A `channel_event` trigger's `params`: field → value, matched as event
 * triggers' params are (`paramsMatch`): a scalar for equality, or
 * `{ op: "eq" | "contains" | "in", value }`.
 */
export const ChannelEventFilterSchema = z
  .record(
    z.string(),
    z.union([
      Scalar,
      z.object({ op: z.literal("eq"), value: Scalar }),
      z.object({
        op: z.literal("contains"),
        value: z.string().min(1).max(1000),
      }),
      z.object({ op: z.literal("in"), value: z.array(Scalar).min(1).max(100) }),
    ]),
  )
  .refine((filter) => Object.keys(filter).length <= MAX_FILTER_FIELDS, {
    message: `A filter names at most ${MAX_FILTER_FIELDS} fields`,
  })
  .refine((filter) => Object.keys(filter).every((k) => FILTER_FIELDS.has(k)), {
    message: `A filter names only ${[...FILTER_FIELDS].join(", ")}`,
  });

/** How old a message may be and still start a run. */
const FRESH_MS = 60 * 60_000;
/** Runs one trigger starts per batch; a flood past it is logged, not run. */
const MAX_FIRES_PER_TRIGGER = 20;
/** Enqueues in flight per batch. */
const FIRE_CONCURRENCY = 4;

/** The batch's new messages, as triggers see them. */
export function channelMessageEvents(
  source: string,
  inserted: InsertedMessage[],
): ChannelMessageEvent[] {
  return inserted.map((m) => ({
    source,
    connectionId: m.connectionId,
    conversationId: m.conversationId,
    threadId: m.threadId,
    messageId: m.externalId,
    ts: m.ts.toISOString(),
    kind: m.kind,
    authorId: m.authorId,
    authorName: m.authorName,
    text: m.text,
    addressed: m.addressedConnectionId !== null,
    addressedConnectionId: m.addressedConnectionId,
  }));
}

type ChannelTrigger = Pick<
  AutomationTrigger,
  | "event_type"
  | "params"
  | "channel_connection_id"
  | "channel_conversation_id"
  | "created_at"
>;

/** Whether `trigger` answers `event`, at `now`. */
export function channelTriggerMatches(
  trigger: ChannelTrigger,
  event: ChannelMessageEvent,
  now: number,
): boolean {
  const kind = ChannelTriggerEventSchema.safeParse(trigger.event_type);
  if (!kind.success || !trigger.channel_connection_id) return false;
  const watched =
    kind.data === "addressed"
      ? event.addressedConnectionId
      : event.connectionId;
  if (watched !== trigger.channel_connection_id) return false;
  if (
    trigger.channel_conversation_id !== null &&
    trigger.channel_conversation_id !== event.conversationId
  ) {
    return false;
  }
  // What was said before the trigger existed, or long ago, starts nothing.
  const ts = Date.parse(event.ts);
  if (ts < Date.parse(trigger.created_at) || ts < now - FRESH_MS) return false;
  return paramsMatch(trigger.params, event);
}

/**
 * The idempotency key of a trigger's fire on a message. A message id is the
 * source's, unique in its conversation; hashed, so a long one keeps the
 * workflow id short.
 */
export function channelFireKey(
  triggerId: string,
  event: Pick<
    ChannelMessageEvent,
    "connectionId" | "conversationId" | "messageId"
  >,
): string {
  const message = createHash("sha256")
    .update(
      [event.connectionId, event.conversationId, event.messageId].join(
        "\u0000",
      ),
    )
    .digest("hex")
    .slice(0, 32);
  return `channel:${triggerId}:${message}`;
}

export interface ChannelEventDeps {
  automations: Pick<AutomationsStorage, "findActiveChannelEventTriggers">;
  /** Hand a fire to the automation fire workflow (`enqueueAutomationFire`). */
  fire: (
    ctx: FireAutomationContext,
    opts: { idempotencyKey: string },
  ) => Promise<void>;
}

/**
 * Enqueue a fire of each trigger of the org that answers one of `events`.
 * Resolves once every enqueue settled, to how many were enqueued and how
 * many failed; a failure is logged, not thrown.
 */
export async function dispatchChannelEvents(
  deps: ChannelEventDeps,
  organizationId: string,
  events: ChannelMessageEvent[],
  now = Date.now(),
): Promise<{ fired: number; failed: number }> {
  if (events.length === 0) return { fired: 0, failed: 0 };
  const connections = new Set<string>();
  for (const event of events) {
    connections.add(event.connectionId);
    if (event.addressedConnectionId) {
      connections.add(event.addressedConnectionId);
    }
  }
  const triggers = await deps.automations.findActiveChannelEventTriggers(
    organizationId,
    [...connections],
  );
  const fires: FireAutomationContext[] = [];
  const keys: string[] = [];
  for (const trigger of triggers) {
    const matched = events.filter((event) =>
      channelTriggerMatches(trigger, event, now),
    );
    if (matched.length > MAX_FIRES_PER_TRIGGER) {
      console.warn(
        `[automations] channel_event trigger ${trigger.id} matched ${matched.length} messages in one batch; running the first ${MAX_FIRES_PER_TRIGGER}`,
      );
    }
    for (const event of matched.slice(0, MAX_FIRES_PER_TRIGGER)) {
      const target: ChannelTarget = {
        kind: "channel",
        connectionId: event.connectionId,
        conversationId: event.conversationId,
        threadId: event.threadId,
        messageId: event.messageId,
        event: trigger.event_type === "addressed" ? "addressed" : "message",
      };
      fires.push({
        automationId: trigger.automation_id,
        organizationId,
        triggerId: trigger.id,
        target,
      });
      keys.push(channelFireKey(trigger.id, event));
    }
  }
  const outcomes = await mapBounded(
    fires.map((fire, i) => ({ fire, key: keys[i]! })),
    FIRE_CONCURRENCY,
    ({ fire, key }) =>
      deps.fire(fire, { idempotencyKey: key }).then(
        () => true,
        (err: unknown) => {
          console.error(
            `[automations] channel_event fire ${key} not enqueued:`,
            err,
          );
          return false;
        },
      ),
  );
  const fired = outcomes.filter(Boolean).length;
  return { fired, failed: outcomes.length - fired };
}

let wired: ChannelEventDeps | null = null;

/** Wire the automation fire workflow for `channel_event` starters (app.ts). */
export function setChannelEventDispatcher(deps: ChannelEventDeps | null): void {
  wired = deps;
}

/**
 * Start the `channel_event` automations of what an ingested batch stored for
 * the first time. Never throws: the batch is stored, and a retry of it
 * would store nothing new, so a failure here is logged and the batch kept.
 */
export async function emitChannelEvents(
  organizationId: string,
  source: string,
  result: IngestResult,
): Promise<void> {
  const deps = wired;
  if (!deps || result.inserted.length === 0) return;
  try {
    await dispatchChannelEvents(
      deps,
      organizationId,
      channelMessageEvents(source, result.inserted),
    );
  } catch (err) {
    console.error(
      `[automations] channel_event dispatch failed for ${result.inserted.length} messages:`,
      err,
    );
  }
}
