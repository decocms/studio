/**
 * Platform threads inside a channel conversation, as the hub stores them: a
 * message's `thread_id` names the thread it belongs to, and the thread's first
 * message has an id derived from it. The channels view folds replies under
 * that first message, and segmentation treats a thread as one segment.
 */

/**
 * The id of a thread's first message. Slack (`C/ts`) and Discord give the
 * thread the id of the message that started it; Google Chat names the
 * thread `spaces/S/threads/T` and its first message `spaces/S/messages/T.T`
 * (a reply is `spaces/S/messages/T.<other>`).
 */
export function threadRootId(threadId: string): string {
  const gchat = /^(spaces\/[^/]+)\/threads\/([^/]+)$/.exec(threadId);
  return gchat ? `${gchat[1]}/messages/${gchat[2]}.${gchat[2]}` : threadId;
}

/**
 * The thread a message belongs to. A thread that is the conversation itself (a
 * Discord thread: every message in it carries the conversation's id) is no
 * thread within it.
 */
export const threadOf = (m: {
  thread_id: string | null;
  conversation_id: string;
}): string | null =>
  m.thread_id && m.thread_id !== m.conversation_id ? m.thread_id : null;
