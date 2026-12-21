/**
 * `channel_trigger`: a starter on an event of one channel connection, with
 * the shape of the MCP `event` trigger (`connection_id`, `event_type`,
 * `params`). Each channel provider declares the events it emits and their
 * params. Every provider emits `message`, whose params are the message
 * filter's config without `connection_ids` (`channel-message.ts`).
 */
import {
  ChannelMessageEventParamsSchema,
  type ChannelMessageTriggerConfig,
  ChannelMessageTriggerConfigSchema,
} from "./channel-message.ts";

export const CHANNEL_TRIGGER = "channel_trigger";

/** The event every channel provider emits: a new message. */
export const CHANNEL_MESSAGE_EVENT = "message";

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

/**
 * A `channel_trigger` on `message`, as the message filter reads it: its
 * params with their defaults, and its connection as the one entry of
 * `connection_ids`. Null for any other trigger, or params that don't parse.
 */
export function messageTriggerConfig(
  trigger: StoredChannelTrigger,
): ChannelMessageTriggerConfig | null {
  if (
    trigger.type !== CHANNEL_TRIGGER ||
    trigger.event_type !== CHANNEL_MESSAGE_EVENT ||
    !trigger.connection_id
  ) {
    return null;
  }
  const parsed = ChannelMessageEventParamsSchema.safeParse(
    parseParams(trigger.params),
  );
  return parsed.success
    ? { ...parsed.data, connection_ids: [trigger.connection_id] }
    : null;
}

/**
 * The config of a message trigger that something stored before names by id:
 * a segment (`channel_segments.trigger_id`), a run, a hand-over.
 *
 * Migration 323 copied every `channel_message` trigger to `channel_trigger`
 * rows and kept the old rows for the rolling deploy. Until a later migration
 * deletes them, an id stored before the copy may still name an old row; it
 * reads from its own params, which name its connections. No query selects
 * those rows by type any more, so they start nothing new; this only lets a
 * turn placed before the deploy finish. Delete the `channel_message` branch
 * with the old rows.
 */
export function referencedTriggerConfig(
  trigger: StoredChannelTrigger,
): ChannelMessageTriggerConfig | null {
  if (trigger.type === "channel_message") {
    const parsed = ChannelMessageTriggerConfigSchema.safeParse(
      parseParams(trigger.params),
    );
    return parsed.success ? parsed.data : null;
  }
  return messageTriggerConfig(trigger);
}
