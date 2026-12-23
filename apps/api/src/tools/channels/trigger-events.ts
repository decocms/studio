/**
 * The events a channel provider declares (`ChannelProvider.events`): what a
 * `channel_trigger` on one of its connections may start on, and the params
 * that narrow it, as MCPs list theirs with TRIGGER_LIST.
 * CHANNELS_EVENT_LIST shows them; AUTOMATION_TRIGGER_ADD checks a trigger's
 * `event_type` and `params` against them. Each source names its own events
 * (a Jira comment is `comment_created`, not a `message`); an event type
 * means the same wherever it is declared.
 *
 * Most events are a new message stored in the connection
 * (`messageKinds`: the message kinds that are the event). An event that
 * carries a conversation (`conversational`) lets its trigger run as one
 * (`params.conversation` on): segments, debounce, one chat per segment
 * (`automations/channel-message.ts`). With it off (where
 * `conversationOptional`), and on an event without one, each event starts
 * one plain run of the automation. Jira's `issue_transitioned` is no
 * message: it is a status change the issue settled in, which runs on the
 * issue (`jira/trigger.ts`).
 *
 * Dispatch selects triggers by event type (`MESSAGE_EVENT_TYPES`,
 * `CONVERSATIONAL_EVENT_TYPES`) and the conversation flag, so renaming an
 * event is a change to its `type` here plus its stored rows.
 */
import {
  ChannelMessageEventParamsSchema,
  ChannelMessageTriggerConfigSchema,
} from "@decocms/shared/automations/channel-message";
import type { z } from "zod";
import {
  ISSUE_TRANSITIONED_EVENT,
  IssueTransitionParamsSchema,
} from "@/jira/transition-trigger";

interface EventSpec {
  type: string;
  label: string;
  description: string;
  /** The kinds of a new stored message that are this event, or any
   *  message (`"any"`). Null: the event is not a message. */
  messageKinds: readonly string[] | "any" | null;
}

/** An event with a conversation: its params are the conversation's
 *  settings and the `conversation` switch. */
interface ConversationalEvent extends EventSpec {
  conversational: true;
  /** Whether a trigger may turn the conversation off: one plain run per
   *  event. When not, `conversation` is always on. */
  conversationOptional: boolean;
  /** Whether a trigger may take every event but the connection's own
   *  account's (`addressed: "any"`): only where each author is named by the
   *  id the connection knows its own account by (a Jira comment). In a chat
   *  group the bot is told apart by its id or name, which isn't reliable. */
  addressedAny: boolean;
  paramsSchema: typeof ChannelMessageEventParamsSchema;
  messageKinds: readonly string[] | "any";
}

/** An event without one: no `conversation` param, one plain run each. */
interface PlainEvent extends EventSpec {
  conversational: false;
  /** A trigger's `params`: a strict object whose keys are all optional. */
  paramsSchema: z.ZodType<Record<string, unknown>>;
  /** For an event that is a message: the message filter's config
   *  (`ChannelMessageTriggerConfigSchema`, without `connection_ids`) its
   *  parsed params stand for. */
  messageFilter?: (params: Record<string, unknown>) => Record<string, unknown>;
}

export type ChannelTriggerEvent = ConversationalEvent | PlainEvent;

/** A new message, in one of the connection's conversations. */
export const MESSAGE_EVENT: ConversationalEvent = {
  type: "message",
  label: "New message",
  description:
    "A message in one of the connection's conversations. With conversation on (the default), burst messages become one turn, and each segment of a conversation gets its own chat. With it off, each message starts a run of its own.",
  conversational: true,
  conversationOptional: true,
  addressedAny: false,
  paramsSchema: ChannelMessageEventParamsSchema,
  messageKinds: "any",
};

/** What a worker's connection and a deco.chat room emit. */
export const MESSAGE_EVENTS: readonly ChannelTriggerEvent[] = [MESSAGE_EVENT];

/** A comment on a Jira issue: the issue is its conversation. */
export const JIRA_COMMENT_EVENT: ConversationalEvent = {
  type: "comment_created",
  label: "New comment",
  description:
    "A comment on an issue of one of the connection's boards. By default only a comment that mentions the connection's account; `addressed: \"any\"` takes every comment but the account's own. With conversation on (the default), each issue's comments run in its own chat. With it off, each comment starts a run of its own.",
  conversational: true,
  conversationOptional: true,
  addressedAny: true,
  paramsSchema: ChannelMessageEventParamsSchema,
  messageKinds: ["comment"],
};

/** A new Jira issue: its root message (`issue:<id>`). */
export const JIRA_ISSUE_CREATED_EVENT: PlainEvent = {
  type: "issue_created",
  label: "Issue created",
  description:
    "A new issue on one of the connection's boards (`conversation_ids` narrows it to some boards). Each one starts a run of its own, with the issue in the run's message.",
  conversational: false,
  paramsSchema: ChannelMessageTriggerConfigSchema.pick({
    conversation_ids: true,
  }).strict(),
  messageKinds: ["issue"],
  // Whoever wrote it: an issue is addressed to nobody.
  messageFilter: (params) => ({ ...params, addressed: "any" }),
};

/** A Jira issue that came to rest in a status (`jira/trigger.ts`). */
export const JIRA_ISSUE_TRANSITIONED_EVENT: PlainEvent = {
  type: ISSUE_TRANSITIONED_EVENT,
  label: "Issue moved to a status",
  description:
    "An issue of the connection's site entered a status (`to_status`, any when left out) and stayed there a few seconds, counted by where it came from (`from`). It runs on the issue: one run at a time per issue, and a move answers one trigger.",
  conversational: false,
  paramsSchema: IssueTransitionParamsSchema,
  messageKinds: null,
};

/** What a Jira connection emits. */
export const JIRA_EVENTS: readonly ChannelTriggerEvent[] = [
  JIRA_COMMENT_EVENT,
  JIRA_ISSUE_CREATED_EVENT,
  JIRA_ISSUE_TRANSITIONED_EVENT,
];

/** Every provider's events: each provider declares one of these lists. */
export const DECLARED_EVENTS: readonly (readonly ChannelTriggerEvent[])[] = [
  MESSAGE_EVENTS,
  JIRA_EVENTS,
];

/** The events `source`'s provider declares (`ChannelProvider.events`):
 *  Jira's own, and a message for deco.chat and every worker's. Read where
 *  the providers can't be imported (dispatch); a test holds it to them. */
export function sourceEvents(source: string): readonly ChannelTriggerEvent[] {
  return source === "jira" ? JIRA_EVENTS : MESSAGE_EVENTS;
}

/** Each declared event, by type. */
const EVENTS_BY_TYPE: ReadonlyMap<string, ChannelTriggerEvent> = new Map(
  DECLARED_EVENTS.flat().map((e) => [e.type, e]),
);

/** The declared event of a type, whichever provider declares it. */
export function declaredEvent(
  type: string | null,
): ChannelTriggerEvent | undefined {
  return type ? EVENTS_BY_TYPE.get(type) : undefined;
}

/** The event types some provider declares conversational: what dispatch
 *  reads a conversation trigger on, beside `params.conversation`. */
export const CONVERSATIONAL_EVENT_TYPES: ReadonlySet<string> = new Set(
  DECLARED_EVENTS.flat()
    .filter((e) => e.conversational)
    .map((e) => e.type),
);

/** The event types that are a new message: what a stored batch is offered
 *  to, conversation on or off. */
export const MESSAGE_EVENT_TYPES: ReadonlySet<string> = new Set(
  DECLARED_EVENTS.flat()
    .filter((e) => e.messageKinds !== null)
    .map((e) => e.type),
);
