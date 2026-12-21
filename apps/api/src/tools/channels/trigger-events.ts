/**
 * The events a channel provider declares (`ChannelProvider.events`): what a
 * `channel_trigger` on one of its connections may start on, and the params
 * that narrow it, as MCPs list theirs with TRIGGER_LIST.
 * CHANNELS_EVENT_LIST shows them; AUTOMATION_TRIGGER_ADD checks a trigger's
 * `event_type` and `params` against them.
 */
import { ChannelMessageEventParamsSchema } from "@decocms/shared/automations/channel-message";
import { CHANNEL_MESSAGE_EVENT } from "@decocms/shared/automations/channel-trigger";
import type { z } from "zod";

export interface ChannelTriggerEvent {
  type: string;
  label: string;
  description: string;
  /** A trigger's `params`: a strict object whose keys are all optional. */
  paramsSchema: z.ZodType<Record<string, unknown>>;
}

/**
 * A new message. It runs through the message delivery: segments, debounce,
 * caps (`automations/channel-message.ts`).
 */
export const MESSAGE_EVENT: ChannelTriggerEvent = {
  type: CHANNEL_MESSAGE_EVENT,
  label: "New message",
  description:
    "A message in one of the connection's conversations. Burst messages become one turn, and each segment of a conversation gets its own chat.",
  paramsSchema: ChannelMessageEventParamsSchema,
};

/** What a Jira connection emits: a comment is its message. */
export const JIRA_EVENTS: readonly ChannelTriggerEvent[] = [
  {
    ...MESSAGE_EVENT,
    label: "New comment",
    description: "A comment on an issue of one of the connection's boards.",
  },
];
