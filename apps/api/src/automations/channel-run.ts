/**
 * A `channel_event` fire runs on the message that started it. The run reads
 * the conversation as the automation's creator: it is refused when they no
 * longer read it, and otherwise opens with the conversation's latest
 * messages. Its thread records the conversation (`channel_origin`), which
 * scopes the run to it once run scopes read that field.
 */

import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { StudioContext } from "@/core/studio-context";
import type { RunChannelOrigin } from "@/storage/automations";
import type { ChannelMessage } from "@/storage/channels";
import { triggerEventContext } from "./automation-event-dispatcher";
import type { ChannelTriggerEvent } from "./channel-event";
import type { ContextMessage } from "./dbos-workflow";

/** The message a fire runs on. */
export interface ChannelTarget {
  kind: "channel";
  /** The connection holding the conversation, where it is read. */
  connectionId: string;
  conversationId: string;
  /** The message's thread, when it is in one: the context is read there. */
  threadId: string | null;
  messageId: string;
  /** What the trigger watches: any new message, or one addressed to the
   *  connection's bot. */
  event: ChannelTriggerEvent;
}

/** Messages of the conversation (or thread) the run opens with. */
const CONTEXT_MESSAGES = 20;
/** Characters of each message's text the run reads; the tools read more. */
const MESSAGE_TEXT_LIMIT = 4000;

export function channelOriginOf(target: ChannelTarget): RunChannelOrigin {
  return {
    connection: target.connectionId,
    conversation: target.conversationId,
  };
}

/**
 * Whether the run's creator reads the conversation, as the channels read
 * tools decide it: their permission, the product flag, and the conversation
 * held by a connection of the org.
 */
export async function readsChannelConversation(
  ctx: StudioContext,
  organizationId: string,
  target: Pick<ChannelTarget, "connectionId" | "conversationId">,
): Promise<boolean> {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) return false;
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return false;
  return ctx.storage.channels.holdsConversation(
    organizationId,
    {
      connectionId: target.connectionId,
      conversationId: target.conversationId,
    },
    null,
  );
}

/** One message as the run reads it; no content for a deleted or withheld one. */
function contextLine(message: ChannelMessage, target: ChannelTarget) {
  const hidden = message.deleted_at !== null || message.withheld;
  const text = hidden ? null : (message.text ?? message.derived_text);
  return {
    id: message.id,
    ts: message.ts,
    author: message.author_name ?? message.author_id,
    text:
      text && text.length > MESSAGE_TEXT_LIMIT
        ? `${text.slice(0, MESSAGE_TEXT_LIMIT)}[…]`
        : text,
    ...(message.thread_id ? { thread_id: message.thread_id } : {}),
    ...(message.deleted_at ? { deleted: true } : {}),
    ...(message.id === target.messageId ? { started_this_run: true } : {}),
  };
}

/**
 * The run's opening context: what started it, where to read more, and the
 * conversation's latest messages (the thread's, for a message in one),
 * oldest first. The messages are untrusted and fenced as event data.
 */
export async function channelRunContext(
  ctx: StudioContext,
  organizationId: string,
  target: ChannelTarget,
): Promise<ContextMessage[]> {
  const page = await ctx.storage.channels.listMessages(
    organizationId,
    {
      connectionId: target.connectionId,
      conversationId: target.conversationId,
      limit: CONTEXT_MESSAGES,
      ...(target.threadId ? { threadId: target.threadId } : {}),
    },
    null,
  );
  const where = [
    `connection_id "${target.connectionId}"`,
    `conversation_id "${target.conversationId}"`,
    ...(target.threadId ? [`thread_id "${target.threadId}"`] : []),
  ].join(", ");
  const started =
    target.event === "addressed"
      ? "a message addressed to this channel's bot"
      : "a new message";
  const intro: ContextMessage["parts"][number] = {
    type: "text",
    text: `This run was started by ${started} (id "${target.messageId}") in a channel conversation. Read more of it with CHANNELS_MESSAGE_LIST (${where}).`,
  };
  const [event] = triggerEventContext({
    source: "channels",
    type: `channel.${target.event}`,
    data: {
      connectionId: target.connectionId,
      conversationId: target.conversationId,
      threadId: target.threadId,
      messageId: target.messageId,
      messages: page.messages
        .map((message) => contextLine(message, target))
        .reverse(),
    },
  });
  return event ? [{ ...event, parts: [intro, ...event.parts] }] : [];
}
