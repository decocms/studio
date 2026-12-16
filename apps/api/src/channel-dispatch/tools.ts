/**
 * The dispatcher's five tools. The model fills only the content; the
 * conversation, the epic, the assignee and the origin come from the scope the
 * code was called with. Each one runs a Studio tool through its `execute`, so
 * access checks, plan gates and spans still apply.
 */

import { mentionMarkdown } from "@decocms/shared/mentions";
import { retry } from "@decocms/shared/std";
import { SUPER_AGENT_ASSIGNEE_ID } from "@decocms/shared/task-board";
import { tool } from "ai";
import { z } from "zod";
import type { Tool } from "@/core/define-tool";
import type { StudioContext } from "@/core/studio-context";
import {
  CHANNELS_ACTION_SEND,
  CHANNELS_MESSAGE_FEED,
  NOT_ITS_CONVERSATION,
  NOT_ITS_MESSAGE,
} from "@/tools/channels";
import { actionOf } from "@/tools/channels/action-binding";
import {
  TASK_BOARD_COMMENT_CREATE,
  TASK_BOARD_COMMENT_LIST,
} from "@/tools/task-board/comments";
import { TASK_BOARD_ITEM_CREATE } from "@/tools/task-board/create";
import { TASK_BOARD_ITEM_LIST } from "@/tools/task-board/list";
import { runCommentParent } from "@/tools/task-board/mention-runs";
import {
  MAX_TASK_TITLE_LENGTH,
  TaskBoardItemStatusSchema,
} from "@/tools/task-board/schema";
import {
  type ChannelOrigin,
  formatOrigin,
  parseOrigin,
  stripMarkers,
} from "./conversation-card";

/** What the code fixes for every tool call of one dispatch. */
export interface DispatchScope {
  /** The channel source (`whatsapp`, `slack`…), which names the send arguments. */
  source: string;
  connectionId: string;
  conversationId: string;
  /** The conversation's epic: every card the dispatcher opens or touches. */
  epicId: string;
  /** The message the dispatcher was called for. */
  replyTo: {
    messageId: string;
    authorId: string | null;
    threadId: string | null;
  };
}

/** Runs one Studio tool. Production runs `execute` as the caller. */
export type CallTool = <TIn extends z.ZodType, TOut extends z.ZodType>(
  tool: Tool<TIn, TOut>,
  input: z.input<TIn>,
) => Promise<z.infer<TOut>>;

export interface ToolDeps {
  callTool: CallTool;
  /** Writes a card's post-back destination once (`setChannelOrigin`) and
   *  returns the stored one, which may be an earlier write's. */
  setOrigin: (
    cardId: string,
    origin: ChannelOrigin,
  ) => Promise<ChannelOrigin | null>;
  getOrigin: (cardId: string) => Promise<ChannelOrigin | null>;
  /** Cards earlier calls in this dispatch opened, so none stands in for
   *  another call's card. */
  opened: readonly string[];
}

export function callToolAs(ctx: StudioContext): CallTool {
  // `execute` trusts its input as MCP-validated; parsing also fills defaults.
  // A fresh access control per call: a grant is sticky, so a shared one would
  // let the first tool's check pass every later tool.
  return (tool, input) =>
    tool.execute(tool.inputSchema.parse(input), {
      ...ctx,
      access: ctx.access.fork(),
    });
}

const MAX_WRITTEN_LENGTH = 20_000;
const FEED_MAX_BYTES = 8_000;

const inputs = {
  reply: z.object({
    text: z.string().trim().min(1).max(4_096),
  }),
  open_card: z.object({
    title: z.string().trim().min(1).max(MAX_TASK_TITLE_LENGTH),
    brief: z
      .string()
      .trim()
      .min(1)
      .max(MAX_WRITTEN_LENGTH)
      .describe(
        "What the Super Agent should do and why, with what it needs from the conversation.",
      ),
  }),
  follow_up: z.object({
    card_id: z.string().min(1).max(200),
    message: z.string().trim().min(1).max(MAX_WRITTEN_LENGTH),
  }),
  list_cards: z.object({
    status: z
      .array(TaskBoardItemStatusSchema)
      .min(1)
      .optional()
      .describe("Only cards in one of these lanes."),
  }),
  read_feed: z.object({
    cursor: z
      .string()
      .max(2_000)
      .optional()
      .describe("`next_cursor` of the previous page, for older messages."),
  }),
};

/** The tool set the model sees. No `execute`: the loop runs each call. */
const DISPATCHER_TOOLS = {
  reply: tool({
    description:
      "Send a message to this conversation, answering the message you were called for.",
    inputSchema: inputs.reply,
  }),
  open_card: tool({
    description:
      "Open a card for the Super Agent under this conversation's epic. It starts working on it right away.",
    inputSchema: inputs.open_card,
  }),
  follow_up: tool({
    description:
      "Send the Super Agent a message on one of this conversation's cards (an id from list_cards or the context). It continues the card's latest run when it can.",
    inputSchema: inputs.follow_up,
  }),
  list_cards: tool({
    description:
      "List this conversation's cards: id, key, title, lane, assignee and last update.",
    inputSchema: inputs.list_cards,
  }),
  read_feed: tool({
    description:
      "Read this conversation's earlier messages, newest first, a page at a time.",
    inputSchema: inputs.read_feed,
  }),
};

/** The send binding's conversation, or null when it can't reach this one:
 *  WhatsApp DMs wait for send_message to take more than groups. */
function replyTarget(scope: DispatchScope) {
  let conversation: ReturnType<typeof actionOf>["conversation"];
  try {
    conversation = actionOf(scope.source, "send_message").conversation;
  } catch {
    return null; // No send_message on this source.
  }
  return conversation &&
    (!conversation.shape || conversation.shape.test(scope.conversationId))
    ? conversation
    : null;
}

/** The tools for `scope`: no `reply` where it could only fail. */
export function dispatcherTools(scope: DispatchScope) {
  if (replyTarget(scope)) return DISPATCHER_TOOLS;
  const { reply: _reply, ...tools } = DISPATCHER_TOOLS;
  return tools;
}

const MENTION_RE = /\[@([^\]]+)\]\(mention:[^)\s]+\)/g;

/**
 * Model-written text as it may land on the board: no `deco:` marker, so it
 * can't forge an origin, and no mention link, so it can't notify members or
 * address the Super Agent itself. Repeated until stable: unwrapping one
 * mention can expose another.
 */
function neutralizeWritten(text: string): string {
  let current = text;
  for (;;) {
    const next = stripMarkers(current.replace(MENTION_RE, "@$1"));
    if (next === current) return next;
    current = next;
  }
}

function expectedOrigin(scope: DispatchScope) {
  return { conn: scope.connectionId, conv: scope.conversationId };
}

function originOf(scope: DispatchScope): ChannelOrigin {
  return {
    conn: scope.connectionId,
    conv: scope.conversationId,
    msg: scope.replyTo.messageId,
    author: scope.replyTo.authorId,
    thread: scope.replyTo.threadId,
  };
}

/** Whether a write tool reached its write: the side effect a cap counts. */
interface WriteAttempt {
  wrote: boolean;
}

const ZWSP = "\u200b";
// Slack `<!…>` (channel, here, user groups) and `<@U…>`; Discord `<@id>`,
// `<@!id>` and `<@&role>`.
const PING_TOKEN = /<([!@])([!&]?)([^>|]*)(?:\|([^>]*))?>/g;
// What the WhatsApp worker turns into a mention (apps/whatsapp outbox.ts).
const WHATSAPP_MENTION = /@(\d{8,15})(?!\d)/g;

/** The phone in a WhatsApp user jid; a `@lid` jid has none. */
function whatsappPhone(jid: string | null): string | null {
  return (
    jid?.match(/^(\d+)(?:[:_]\d+)?@(?:s\.whatsapp\.net|c\.us|hosted)$/)?.[1] ??
    null
  );
}

/** Pings as plain text that notifies no one, except a direct mention of the
 *  author the reply answers. */
function withoutPings(text: string, scope: DispatchScope): string {
  const author = scope.replyTo.authorId;
  const phone = scope.source === "whatsapp" ? whatsappPhone(author) : null;
  // A label can hold a token of its own: repeat until nothing changes.
  for (;;) {
    let next = text
      .replace(PING_TOKEN, (_, sigil, kind, id, label) =>
        sigil === "@" && kind !== "&" && author !== null && id === author
          ? `<@${id}>`
          : `@${ZWSP}${label ?? id}`,
      )
      .replace(/@(everyone|here|channel)/gi, `@${ZWSP}$1`);
    if (scope.source === "whatsapp") {
      next = next.replace(WHATSAPP_MENTION, (mention, digits) =>
        digits === phone ? mention : `@${ZWSP}${digits}`,
      );
    }
    if (next === text) return text;
    text = next;
  }
}

/** The longest message each source's send takes. */
const REPLY_LIMIT: Record<string, number> = {
  discord: 2_000,
  slack: 4_000,
  whatsapp: 4_096,
};

async function reply(
  args: z.infer<typeof inputs.reply>,
  scope: DispatchScope,
  callTool: CallTool,
  attempt: WriteAttempt,
) {
  const conversation = replyTarget(scope);
  if (!conversation) {
    throw new Error(
      `${scope.source} can't send a reply into this conversation.`,
    );
  }
  const text = withoutPings(args.text, scope);
  const max = REPLY_LIMIT[scope.source] ?? 2_000;
  if (text.length > max) {
    throw new Error(
      `The reply is ${text.length} characters and ${scope.source} takes ${max}: shorten it.`,
    );
  }
  const sendArgs: Record<string, unknown> = {
    [conversation.arg]: scope.conversationId,
    text,
  };
  // Only the message the dispatcher was called for is answered: a quote
  // notifies its writer. A `thread` argument answers in its thread instead.
  if (conversation.replyTo === "thread") {
    sendArgs.thread = scope.replyTo.threadId ?? scope.replyTo.messageId;
  } else if (conversation.replyTo) {
    sendArgs[conversation.replyTo] = scope.replyTo.messageId;
  }
  attempt.wrote = true;
  try {
    await callTool(CHANNELS_ACTION_SEND, {
      connection_id: scope.connectionId,
      tool: "send_message",
      arguments: sendArgs,
    });
  } catch (err) {
    // Refused before reaching the channel, which happens while the message is
    // not yet in Studio's copy of the conversation: nothing was sent.
    if (
      err instanceof Error &&
      (err.message === NOT_ITS_CONVERSATION || err.message === NOT_ITS_MESSAGE)
    ) {
      attempt.wrote = false;
    }
    throw err;
  }
  return { sent: true };
}

async function openCard(
  args: z.infer<typeof inputs.open_card>,
  scope: DispatchScope,
  { callTool, setOrigin, getOrigin, opened }: ToolDeps,
  attempt: WriteAttempt,
) {
  const title = cutTitle(neutralizeWritten(args.title));
  const origin = originOf(scope);
  const description = `${neutralizeWritten(args.brief)}\n\n${formatOrigin(origin)}`;
  // On replay, the cut-off step's card (the one from this message no earlier
  // call opened) stands in for a second: found by its column, or by title and
  // assignee while the column is empty. It may sit In Progress with no run.
  const { items } = await callTool(TASK_BOARD_ITEM_LIST, {
    parentId: scope.epicId,
  });
  const candidates = items.filter(
    (item) =>
      !opened.includes(item.id) &&
      parseOrigin(item.description ?? "", expectedOrigin(scope))?.msg ===
        origin.msg,
  );
  attempt.wrote = true;
  const ours = (card: { id: string; title: string; status: string }) => ({
    card_id: card.id,
    title: card.title,
    status: card.status,
  });
  for (const candidate of candidates) {
    if (sameOrigin(await getOrigin(candidate.id), origin)) {
      return ours(candidate);
    }
  }
  for (const candidate of candidates) {
    if (
      candidate.title === title &&
      candidate.assigneeId === SUPER_AGENT_ASSIGNEE_ID &&
      sameOrigin(await setOrigin(candidate.id, origin), origin)
    ) {
      return ours(candidate);
    }
  }
  const { item } = await callTool(TASK_BOARD_ITEM_CREATE, {
    title,
    description,
    assigneeId: SUPER_AGENT_ASSIGNEE_ID,
    parentId: scope.epicId,
  });
  // The write is idempotent (only an empty column is set), so it is retried.
  // The card exists either way: until its column is set it posts nothing back.
  await retry(() => setOrigin(item.id, origin), SET_ORIGIN_RETRY).catch((err) =>
    console.error("[channel-dispatch] setChannelOrigin failed", item.id, err),
  );
  return { card_id: item.id, title: item.title, status: item.status };
}

const SET_ORIGIN_RETRY = { maxAttempts: 3, minTimeout: 100, maxTimeout: 500 };

/** `text` within the board's title limit (UTF-16 units, as its schema
 *  counts), never splitting a character in two. */
function cutTitle(text: string): string {
  let title = "";
  for (const char of text) {
    if (title.length + char.length > MAX_TASK_TITLE_LENGTH) break;
    title += char;
  }
  return title;
}

function sameOrigin(a: ChannelOrigin | null, b: ChannelOrigin): boolean {
  return !!a && a.conn === b.conn && a.conv === b.conv && a.msg === b.msg;
}

async function followUp(
  args: z.infer<typeof inputs.follow_up>,
  scope: DispatchScope,
  { callTool, getOrigin }: ToolDeps,
  attempt: WriteAttempt,
) {
  const { items } = await callTool(TASK_BOARD_ITEM_LIST, {
    parentId: scope.epicId,
  });
  const card = items.find((item) => item.id === args.card_id);
  // A card's parent is editable: one moved here from another conversation
  // still posts its result there, so this message must not reach it.
  const posts = card && (await getOrigin(card.id));
  if (
    !card ||
    (posts &&
      (posts.conn !== scope.connectionId ||
        posts.conv !== scope.conversationId))
  ) {
    throw new Error(
      "That card isn't one of this conversation's cards: pick one from list_cards.",
    );
  }
  const body = `${mentionMarkdown(SUPER_AGENT_ASSIGNEE_ID, "Super Agent")} ${neutralizeWritten(args.message)}\n\n${formatOrigin(originOf(scope))}`;
  const { comments } = await callTool(TASK_BOARD_COMMENT_LIST, {
    taskBoardItemId: card.id,
  });
  // As in open_card: the comment a re-run step already posted stands in.
  // Delivery to the agent is at most once: cut off between creating the
  // comment and firing its mention, the mention is lost.
  const posted = comments.find(
    (c) =>
      c.body === body &&
      parseOrigin(c.body, expectedOrigin(scope))?.msg ===
        scope.replyTo.messageId,
  );
  attempt.wrote = true;
  if (posted) return { comment_id: posted.id, card_id: card.id };
  // A reply under the root comment of the card's latest run resumes that run;
  // a top-level mention goes to a working run or starts a new one.
  const latest = [...card.threads].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  )[0];
  const root = latest
    ? runCommentParent(
        comments.map((c) => ({ ...c, threadId: c.threadId ?? null })),
        latest.threadId,
      )
    : null;
  const { comment } = await callTool(TASK_BOARD_COMMENT_CREATE, {
    taskBoardItemId: card.id,
    body,
    parentId: root?.id ?? null,
  });
  return { comment_id: comment.id, card_id: card.id };
}

async function listCards(
  args: z.infer<typeof inputs.list_cards>,
  scope: DispatchScope,
  callTool: CallTool,
) {
  const { compactItems } = await callTool(TASK_BOARD_ITEM_LIST, {
    parentId: scope.epicId,
    status: args.status,
    fields: "compact",
  });
  return { cards: compactItems ?? [] };
}

async function readFeed(
  args: z.infer<typeof inputs.read_feed>,
  scope: DispatchScope,
  callTool: CallTool,
) {
  const { messages, next_cursor } = await callTool(CHANNELS_MESSAGE_FEED, {
    connection_ids: [scope.connectionId],
    conversation_ids: [scope.conversationId],
    order: "desc",
    max_bytes: FEED_MAX_BYTES,
    cursor: args.cursor,
  });
  return { messages, next_cursor };
}

/** The tools that only read: safe to retry, and never capped. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "list_cards",
  "read_feed",
]);

/**
 * Run one model tool call in `scope`. Throws what the model should be told; a
 * write tool sets `attempt.wrote` once it reaches its write.
 */
export async function runDispatcherTool(
  call: { toolName: string; input: unknown },
  scope: DispatchScope,
  deps: ToolDeps,
  attempt: WriteAttempt,
): Promise<unknown> {
  const { callTool } = deps;
  switch (call.toolName) {
    case "reply":
      return reply(inputs.reply.parse(call.input), scope, callTool, attempt);
    case "open_card":
      return openCard(inputs.open_card.parse(call.input), scope, deps, attempt);
    case "follow_up":
      return followUp(inputs.follow_up.parse(call.input), scope, deps, attempt);
    case "list_cards":
      return listCards(inputs.list_cards.parse(call.input), scope, callTool);
    case "read_feed":
      return readFeed(inputs.read_feed.parse(call.input), scope, callTool);
    default:
      throw new Error(`There is no tool named ${call.toolName}.`);
  }
}
