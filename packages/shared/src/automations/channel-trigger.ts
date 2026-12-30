/**
 * `channel_trigger`: a starter on an event of one channel connection, with
 * the shape of the MCP `event` trigger (`connection_id`, `event_type`,
 * `params`). Each channel provider declares the events it emits, their
 * params, and which ones carry a conversation (a message, a Jira comment).
 * A trigger on one of those with `params.conversation` on runs as a
 * conversation: its params are the message filter's config without
 * `connection_ids` (`channel-message.ts`).
 *
 * A conversation trigger with no `connection_id` is on every connection of
 * its org, as the message filter reads an omitted `connection_ids`. Only the
 * built-in Dex automation stores one (`apps/api/.../builtin.ts`), and
 * dispatch narrows it further (`apps/api/.../channel-message.ts`);
 * AUTOMATION_TRIGGER_ADD requires a connection. Which sources and events it
 * takes is `DEX_DEFAULT_EVENTS` with the org's `overrides` on top.
 *
 * The event types are the providers' (`apps/api/.../trigger-events.ts`), so
 * these take the conversational ones as an argument.
 */
import { z } from "zod";
import {
  ChannelMessageEventParamsSchema,
  type ChannelMessageTriggerConfig,
} from "./channel-message.ts";

export const CHANNEL_TRIGGER = "channel_trigger";

/**
 * The sources and events the built-in Dex's catch-all trigger takes unless
 * an org overrides them (`overrides`): source id (a connection's `source`;
 * a virtual connection has its origin's) to event type (the provider's,
 * `apps/api/.../trigger-events.ts`) to on. Read at match time and never
 * copied into a trigger, so a change here reaches every org. The catch-all
 * runs as a conversation, so only a source's conversational events count;
 * an entry for another event changes nothing.
 *
 * Only sources Studio answers alone are on. A worker's channel (WhatsApp,
 * Slack…) still answers what is said to its bot itself (the channels
 * repo's `ask.ts`) until it hands that over to Studio, so turning one on,
 * here or in an org's overrides, answers there twice; a founder's DM has
 * its own trigger (`ensureDmAutomation`). Jira comments are on: the
 * `addressed` filter takes one that mentions the connection's account
 * (`jira/channel-mapper.ts`), never the account's own.
 */
export const DEX_DEFAULT_EVENTS: Readonly<
  Record<string, Readonly<Record<string, boolean>>>
> = {
  chat: { message: true },
  jira: { comment_created: true },
};

const EventKey = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, "a source id or event type");

const ConnectionKey = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "a connection id");

const nonEmpty = (value: object) => Object.keys(value).length > 0;

/**
 * An org's overrides of `DEX_DEFAULT_EVENTS`, stored in the catch-all's
 * params as `overrides`. Each entry is explicitly on (true) or off (false);
 * an absent one follows what is below it:
 * - `connections`: one connection by id (a virtual one too), on or off for
 *   every event; it wins over the rest.
 * - `sources`: per source, per event type; it wins over the default.
 * An empty map says nothing, so it is refused.
 */
export const DexOverridesSchema = z
  .object({
    sources: z
      .record(
        EventKey,
        z.record(EventKey, z.boolean()).refine(nonEmpty, "no events"),
      )
      .refine(nonEmpty, "no sources")
      .optional(),
    connections: z
      .record(ConnectionKey, z.boolean())
      .refine(nonEmpty, "no connections")
      .refine((c) => Object.keys(c).length <= 500, "too many connections")
      .optional(),
  })
  .strict();

export type DexOverrides = z.infer<typeof DexOverridesSchema>;

/** The catch-all's params: a conversation trigger's, and the overrides. */
export const DexCatchAllParamsSchema = ChannelMessageEventParamsSchema.extend({
  overrides: DexOverridesSchema.optional(),
}).strict();

const own = <T>(
  map: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined => (map && Object.hasOwn(map, key) ? map[key] : undefined);

/** Whether the catch-all takes `eventType` of `source` on a connection
 *  with no entry of its own: the org's override, else the default, else
 *  off. */
export function dexEventOn(
  overrides: DexOverrides,
  source: string,
  eventType: string,
): boolean {
  return (
    own(own(overrides.sources, source), eventType) ??
    own(own(DEX_DEFAULT_EVENTS, source), eventType) ??
    false
  );
}

/** Whether the catch-all takes an event: the connection's entry, else
 *  `dexEventOn`. */
export function dexCatchAllOn(
  overrides: DexOverrides,
  event: { connectionId: string; source: string; eventType: string },
): boolean {
  return (
    own(overrides.connections, event.connectionId) ??
    dexEventOn(overrides, event.source, event.eventType)
  );
}

/** The overrides a catch-all's stored params hold; none when they hold
 *  none or don't parse. */
export function dexOverrides(
  params: string | Record<string, unknown> | null,
): DexOverrides {
  const parsed = DexCatchAllParamsSchema.safeParse(
    typeof params === "string" || params === null
      ? parseParams(params)
      : params,
  );
  return parsed.success ? (parsed.data.overrides ?? {}) : {};
}

/** A trigger row, as far as these read it. */
export interface StoredChannelTrigger {
  type: string;
  connection_id: string | null;
  event_type: string | null;
  params: string | null;
}

function parseParams(params: string | null): unknown {
  if (!params) return {};
  try {
    return JSON.parse(params);
  } catch {
    return undefined;
  }
}

/** Whether a `channel_trigger`'s stored params turn its conversation on. */
export function conversationOn(params: string | null): boolean {
  const parsed = parseParams(params);
  return (
    !!parsed &&
    typeof parsed === "object" &&
    (parsed as { conversation?: unknown }).conversation === true
  );
}

/**
 * Whether a trigger of the built-in Dex is one people add and remove: run as
 * a conversation, in the conversations of one connection that it names. A
 * label doesn't name them, since a rule can put it on any conversation; a
 * whole connection is turned on in Dex's own trigger (`overrides`). It splits
 * conversations into chats as Dex's own does (with another `segmentation`, a
 * message both take would be answered twice), and has no `instruction_files`,
 * which Dex's screen doesn't show. A direct chat's (`ensureDmAutomation`)
 * continues a thread (`thread_id`).
 */
export function isAddedDexTrigger(trigger: {
  type: string;
  connection_id: string | null;
  params: string | Record<string, unknown> | null;
}): boolean {
  if (trigger.type !== CHANNEL_TRIGGER || !trigger.connection_id) return false;
  const params =
    typeof trigger.params === "string"
      ? parseParams(trigger.params)
      : trigger.params;
  const {
    conversation,
    conversation_ids,
    thread_id,
    segmentation,
    instruction_files,
  } = (params ?? {}) as Record<string, unknown>;
  return (
    conversation === true &&
    Array.isArray(conversation_ids) &&
    conversation_ids.length > 0 &&
    thread_id === undefined &&
    segmentation === undefined &&
    instruction_files === undefined
  );
}

/**
 * A `channel_trigger` that runs as a conversation, as the message filter
 * reads it: on one of `conversational` (the event types the providers
 * declare conversational), its conversation on, its params with their
 * defaults, and its connection as the one entry of `connection_ids` (none:
 * every connection of the org, whose params may also hold
 * `overrides`). Null for any other trigger, or params that don't
 * parse.
 */
export function conversationTriggerConfig(
  trigger: StoredChannelTrigger,
  conversational: ReadonlySet<string>,
): ChannelMessageTriggerConfig | null {
  if (
    trigger.type !== CHANNEL_TRIGGER ||
    !trigger.event_type ||
    !conversational.has(trigger.event_type)
  ) {
    return null;
  }
  const parsed = DexCatchAllParamsSchema.safeParse(parseParams(trigger.params));
  if (!parsed.success) return null;
  const { conversation, overrides, ...config } = parsed.data;
  // Only the catch-all (no connection) stores overrides.
  if (conversation !== true || (trigger.connection_id && overrides)) {
    return null;
  }
  return trigger.connection_id
    ? { ...config, connection_ids: [trigger.connection_id] }
    : config;
}
