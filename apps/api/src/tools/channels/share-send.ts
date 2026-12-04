/**
 * What a share key that may send can ask a channel worker for. A worker's MCP
 * trusts Studio's token for every account and conversation it holds, so a
 * share key's call is never forwarded as it came: Studio names the one
 * conversation it verified and copies over only the message itself.
 */

/** How each worker's `send_message` names the conversation and the message. */
const SEND_MESSAGE: Record<
  string,
  { conversation: string; replyTo: string; content: readonly string[] }
> = {
  whatsapp: {
    conversation: "group_jid",
    replyTo: "reply_to",
    content: ["text", "image", "mimetype"],
  },
  discord: {
    conversation: "channel_id",
    replyTo: "reply_to",
    content: ["text"],
  },
  slack: {
    conversation: "conversation_id",
    replyTo: "thread",
    content: ["text"],
  },
};

export interface ShareSend {
  /** The conversation to verify, as `channels.conversations` names it. */
  conversationId: string;
  /** A message of that conversation to verify, when the send answers one. */
  replyTo: string | null;
  /** The worker's arguments once both are verified. */
  arguments: Record<string, unknown>;
}

/**
 * The send a share key asked for, or the refusal. Only `send_message` is
 * taken: `list_outbox` answers with every conversation's queue, and
 * `update_message` and `cancel_message` name a message by an id whose
 * conversation Studio can't check. Any argument other than the conversation,
 * the message and what it answers is refused, so the key can't pick the
 * sending account or another target (a Discord `user_id`).
 */
export function shareSendOf(
  source: string,
  tool: string,
  args: Record<string, unknown>,
  /** Who is refused, in the caller's terms. */
  who = "A shared channels key",
): ShareSend {
  if (tool !== "send_message") {
    throw new Error(`${who} can only run send_message, not '${tool}'.`);
  }
  const spec = SEND_MESSAGE[source];
  if (!spec) {
    throw new Error(`${who} can't send through ${source}.`);
  }
  const allowed = [spec.conversation, spec.replyTo, ...spec.content];
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw new Error(
      `${who} can't set ${extra.map((k) => `'${k}'`).join(", ")}: only ${allowed.join(", ")}.`,
    );
  }
  const conversationId = args[spec.conversation];
  if (typeof conversationId !== "string" || conversationId.length === 0) {
    throw new Error(`'${spec.conversation}' must name the conversation.`);
  }
  const replyTo = args[spec.replyTo];
  if (replyTo !== undefined && (typeof replyTo !== "string" || !replyTo)) {
    throw new Error(`'${spec.replyTo}' must be a message id.`);
  }
  const forward: Record<string, unknown> = {
    [spec.conversation]: conversationId,
  };
  for (const key of spec.content) {
    if (args[key] !== undefined) forward[key] = args[key];
  }
  if (replyTo !== undefined) forward[spec.replyTo] = replyTo;
  return { conversationId, replyTo: replyTo ?? null, arguments: forward };
}

/** What a share key learns of a send: its outcome, never the sending account. */
export function shareSendResult(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) return {};
  const { id, status, eta_seconds }: Record<string, unknown> = { ...result };
  return {
    ...(typeof id === "number" || typeof id === "string" ? { id } : {}),
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof eta_seconds === "number" ? { eta_seconds } : {}),
  };
}
