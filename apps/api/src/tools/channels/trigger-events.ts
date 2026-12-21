/**
 * The events a channel provider declares (`ChannelProvider.events`): what a
 * `channel_trigger` on one of its connections may start on, and the params
 * that narrow it, as MCPs list theirs with TRIGGER_LIST.
 * CHANNELS_EVENT_LIST shows them; AUTOMATION_TRIGGER_ADD checks a trigger's
 * `event_type` and `params` against them.
 *
 * An event that carries a conversation (`conversational`) lets its trigger
 * run as one (`params.conversation`): segments, debounce, one chat per
 * segment (`automations/channel-message.ts`). Dispatch selects triggers by
 * `CONVERSATIONAL_EVENT_TYPES` and that flag, never by an event's name, so
 * renaming an event is a change to its `type` here plus its stored rows.
 */
import { ChannelMessageEventParamsSchema } from "@decocms/shared/automations/channel-message";
import type { z } from "zod";

interface EventSpec {
  type: string;
  label: string;
  description: string;
}

/** An event with a conversation: its params are the conversation's
 *  settings and the `conversation` switch. */
interface ConversationalEvent extends EventSpec {
  conversational: true;
  paramsSchema: typeof ChannelMessageEventParamsSchema;
}

/** An event without one: no `conversation` param. */
interface PlainEvent extends EventSpec {
  conversational: false;
  /** A trigger's `params`: a strict object whose keys are all optional. */
  paramsSchema: z.ZodType<Record<string, unknown>>;
}

export type ChannelTriggerEvent = ConversationalEvent | PlainEvent;

/** A new message, in one of the connection's conversations. */
export const MESSAGE_EVENT: ConversationalEvent = {
  type: "message",
  label: "New message",
  description:
    "A message in one of the connection's conversations. With conversation on (the default), burst messages become one turn, and each segment of a conversation gets its own chat.",
  conversational: true,
  paramsSchema: ChannelMessageEventParamsSchema,
};

/** What a worker's connection and a deco.chat room emit. */
export const MESSAGE_EVENTS: readonly ChannelTriggerEvent[] = [MESSAGE_EVENT];

/** What a Jira connection emits: a comment is its message. */
export const JIRA_EVENTS: readonly ChannelTriggerEvent[] = [
  {
    ...MESSAGE_EVENT,
    label: "New comment",
    description:
      "A comment on an issue of one of the connection's boards. With conversation on (the default), each issue's comments run in its own chat.",
  },
];

/** Every provider's events: each provider declares one of these lists. */
export const DECLARED_EVENTS: readonly (readonly ChannelTriggerEvent[])[] = [
  MESSAGE_EVENTS,
  JIRA_EVENTS,
];

/** The event types some provider declares conversational: what dispatch
 *  reads a conversation trigger on, beside `params.conversation`. */
export const CONVERSATIONAL_EVENT_TYPES: ReadonlySet<string> = new Set(
  DECLARED_EVENTS.flat()
    .filter((e) => e.conversational)
    .map((e) => e.type),
);

/** The conversational event of a provider's events, which a trigger given
 *  as `channel_message` (the earlier type) goes on. */
export function conversationalEvent(
  events: readonly ChannelTriggerEvent[],
): ConversationalEvent | undefined {
  return events.find((e): e is ConversationalEvent => e.conversational);
}
