/**
 * `channel_trigger`: a starter on an event of one channel connection, with
 * the shape of the MCP `event` trigger (`connection_id`, `event_type`,
 * `params`). Each channel provider declares the events it emits, their
 * params, and which ones carry a conversation (a message, a Jira comment).
 * A trigger on one of those with `params.conversation` on runs as a
 * conversation: its params are the message filter's config without
 * `connection_ids` (`channel-message.ts`).
 *
 * The event types are the providers' (`apps/api/.../trigger-events.ts`), so
 * these take the conversational ones as an argument.
 */
import {
  ChannelMessageEventParamsSchema,
  type ChannelMessageTriggerConfig,
} from "./channel-message.ts";

export const CHANNEL_TRIGGER = "channel_trigger";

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
 * A `channel_trigger` that runs as a conversation, as the message filter
 * reads it: on one of `conversational` (the event types the providers
 * declare conversational), its conversation on, its params with their
 * defaults, and its connection as the one entry of `connection_ids`. Null
 * for any other trigger, or params that don't parse.
 */
export function conversationTriggerConfig(
  trigger: StoredChannelTrigger,
  conversational: ReadonlySet<string>,
): ChannelMessageTriggerConfig | null {
  if (
    trigger.type !== CHANNEL_TRIGGER ||
    !trigger.event_type ||
    !conversational.has(trigger.event_type) ||
    !trigger.connection_id
  ) {
    return null;
  }
  const parsed = ChannelMessageEventParamsSchema.safeParse(
    parseParams(trigger.params),
  );
  if (!parsed.success) return null;
  const { conversation, ...config } = parsed.data;
  return conversation === true
    ? { ...config, connection_ids: [trigger.connection_id] }
    : null;
}
