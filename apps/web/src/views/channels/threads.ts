/**
 * Threads in a conversation: replies leave the conversation's stream and
 * hang under the message that started their thread, the way Google Chat
 * (in-line threading) and Slack show them. The first message keeps its place
 * in the stream with a "N replies · last reply" line; its replies open beside
 * the conversation. Neither app moves a thread when someone replies: the
 * stream stays in the order things were said, and "load older" keeps
 * meaning what it says.
 *
 * A thread whose first message is older than what is loaded still shows,
 * as a stand-in where its latest reply is, so a reply to an old thread is
 * never dropped from view. Replies always come after the first message, so
 * when that message is loaded, so are all of its replies (the list loads
 * from now backwards): a loaded first message's count is complete.
 */
import type {
  ChatAuthor,
  ChatMessage,
} from "@/components/channel-skins/index.tsx";
import type { TFunction } from "@/i18n/use-t.ts";
import { type MessageRow, toChat } from "./to-chat.ts";

/** How many repliers' faces a thread line shows. */
const FACES = 3;

export interface ThreadGroup {
  /** The thread's id at the source (a message's `thread_id`). */
  id: string;
  /** The id its first message has (see `threadRootId`). */
  rootId: string;
  /** Its first message, when loaded. */
  root: MessageRow | null;
  /** Oldest first. Never empty. */
  replies: MessageRow[];
  /** When the latest reply was sent. */
  lastTs: string;
}

export type StreamItem =
  | { type: "message"; row: MessageRow; thread: ThreadGroup | null }
  /** A thread whose first message isn't loaded, where its latest reply is. */
  | { type: "stub"; thread: ThreadGroup };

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
 * When a thread started, when its id says so: a Slack thread's id ends in
 * its first message's timestamp (`C/1795460765.489349`). Null otherwise.
 */
export function threadStartedAt(threadId: string): string | null {
  const slack = /\/(\d{9,11})\.\d+$/.exec(threadId);
  return slack ? new Date(Number(slack[1]) * 1000).toISOString() : null;
}

/**
 * The thread a row belongs to. A thread that is the conversation itself (a
 * Discord thread: every message in it carries the conversation's id) is no
 * thread within it.
 */
const threadOf = (m: MessageRow) =>
  m.thread_id && m.thread_id !== m.conversation_id ? m.thread_id : null;

/**
 * `rows` newest first, as CHANNELS_MESSAGE_LIST returns them → the stream,
 * oldest first: each message outside a thread as it is; a thread's first
 * message with its thread; a thread whose first message isn't loaded as a
 * stub where its latest reply is; replies only in their thread. A thread of
 * one message (Google Chat gives every message a thread) is a message like
 * any other.
 */
export function groupThreads(rows: MessageRow[]): {
  stream: StreamItem[];
  threads: Map<string, ThreadGroup>;
} {
  const threads = new Map<string, ThreadGroup>();
  // Oldest first, so replies land in the order they were sent.
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i];
    const id = m ? threadOf(m) : null;
    if (!m || !id) continue;
    const rootId = threadRootId(id);
    if (m.id === rootId) continue;
    const group = threads.get(id);
    if (group) {
      group.replies.push(m);
      group.lastTs = m.ts;
    } else {
      threads.set(id, { id, rootId, root: null, replies: [m], lastTs: m.ts });
    }
  }
  // The first message by its id: on Slack it may carry no thread_id (it was
  // stored before anyone replied).
  const byRoot = new Map([...threads.values()].map((g) => [g.rootId, g]));
  for (const m of rows) {
    const group = byRoot.get(m.id);
    if (group) group.root = m;
  }

  const stream: StreamItem[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i];
    if (!m) continue;
    const root = byRoot.get(m.id);
    const id = threadOf(m);
    const group = id ? threads.get(id) : undefined;
    if (root) {
      stream.push({ type: "message", row: m, thread: root });
    } else if (!group) {
      stream.push({ type: "message", row: m, thread: null });
    } else if (!group.root && m === group.replies.at(-1)) {
      stream.push({ type: "stub", thread: group });
    }
  }
  return { stream, threads };
}

/** The line under a thread's first message: how many replies, who, and when the last was. */
function summary(
  group: ThreadGroup,
  byId: Map<string, ChatMessage>,
): NonNullable<ChatMessage["thread"]> {
  const people: ChatAuthor[] = [];
  const seen = new Set<string>();
  for (let i = group.replies.length - 1; i >= 0 && people.length < FACES; i--) {
    const author = byId.get(group.replies[i]?.id ?? "")?.author;
    const key = author ? (author.id ?? author.name ?? "") : "";
    if (!author || !key || seen.has(key)) continue;
    seen.add(key);
    people.push(author);
  }
  return {
    count: group.replies.length,
    lastTs: group.lastTs,
    people,
    startedAt: group.root?.ts ?? threadStartedAt(group.id),
  };
}

/**
 * `rows` newest first → the conversation as the skins draw it, oldest first,
 * with replies folded into their threads (`groupThreads`). A quote resolves
 * against every loaded row, a reply too.
 */
export function threadedChat(
  rows: MessageRow[],
  t: TFunction,
  fileUrl?: (path: string) => string,
): { messages: ChatMessage[]; threads: Map<string, ThreadGroup> } {
  const { stream, threads } = groupThreads(rows);
  const byId = new Map(toChat(rows, t, fileUrl).map((m) => [m.id, m]));
  const messages: ChatMessage[] = [];
  for (const item of stream) {
    if (item.type === "stub") {
      messages.push({
        id: `thread:${item.thread.id}`,
        ts: item.thread.lastTs,
        author: null,
        stub: true,
        thread: { ...summary(item.thread, byId), id: item.thread.id },
      });
      continue;
    }
    const m = byId.get(item.row.id);
    if (!m) continue;
    messages.push(
      item.thread
        ? {
            ...m,
            thread: { ...summary(item.thread, byId), id: item.thread.id },
          }
        : m,
    );
  }
  return { messages, threads };
}

/**
 * A thread's rows as the conversation has them and as the thread's own read
 * returned them → one list, newest first, each message once (the fetched
 * copy wins: it is the fresher one).
 */
export function mergeThreadRows(
  loaded: MessageRow[],
  fetched: MessageRow[],
): MessageRow[] {
  const byId = new Map<string, MessageRow>();
  for (const m of loaded) byId.set(m.id, m);
  for (const m of fetched) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) =>
    a.ts === b.ts ? (a.id < b.id ? 1 : -1) : a.ts < b.ts ? 1 : -1,
  );
}
