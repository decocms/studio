/**
 * The events a channel provider declares (`ChannelProvider.events`): what a
 * `channel_event` trigger on one of its connections may start on, and the
 * params that narrow it, as MCPs list theirs with TRIGGER_LIST.
 * CHANNELS_EVENT_LIST shows them; AUTOMATION_TRIGGER_ADD checks a trigger's
 * `event_type` and `params` against them.
 */
import { CHANNEL_MESSAGE_EVENT } from "@decocms/shared/automations/channel-event";
import { ChannelMessageEventParamsSchema } from "@decocms/shared/automations/channel-message";
import { z } from "zod";
import { JiraStatusNameSchema } from "@/jira/rule-from";

export interface ChannelEventSpec {
  type: string;
  label: string;
  description: string;
  /** A trigger's `params`: a strict object whose keys are all optional. */
  paramsSchema: z.ZodType<Record<string, unknown>>;
  /**
   * Each event starts one automation: of the triggers that match it, the
   * most specific (`matchChannelEvent`).
   */
  exclusive?: boolean;
  /**
   * False while the provider declares the event but doesn't emit it yet:
   * listed, but no trigger can start on it.
   */
  emitted?: boolean;
}

/**
 * A new message. It runs through the `channel_message` delivery: segments,
 * debounce, caps (`automations/channel-message.ts`).
 */
export const MESSAGE_EVENT: ChannelEventSpec = {
  type: CHANNEL_MESSAGE_EVENT,
  label: "New message",
  description:
    "A message in one of the connection's conversations. Burst messages become one turn, and each segment of a conversation gets its own chat.",
  paramsSchema: ChannelMessageEventParamsSchema,
};

const BoardIdSchema = z.string().trim().min(1).max(100);

/** What a Jira connection emits. The issue events are declared only: Jira
 *  doesn't emit them yet. */
export const JIRA_EVENTS: readonly ChannelEventSpec[] = [
  {
    ...MESSAGE_EVENT,
    label: "New comment",
    description: "A comment on an issue of one of the connection's boards.",
  },
  {
    type: "issue.created",
    label: "Issue created",
    description: "An issue was created on one of the connection's boards.",
    paramsSchema: z
      .object({ board: BoardIdSchema.optional().describe("A board's id.") })
      .strict(),
    emitted: false,
  },
  {
    type: "issue.transitioned",
    label: "Issue moved",
    description:
      "An issue moved to another status. Each move starts one automation: the one whose params match it most closely.",
    paramsSchema: z
      .object({
        from_status: JiraStatusNameSchema.optional().describe(
          "The status it left.",
        ),
        to_status: JiraStatusNameSchema.optional().describe(
          "The status it entered.",
        ),
        board: BoardIdSchema.optional().describe("A board's id."),
      })
      .strict(),
    exclusive: true,
    emitted: false,
  },
];
