/**
 * Dex: channels, the dispatcher variant of a `channel_message` segment's
 * turn. Where a person's automation delivers the turn to the segment's
 * thread, this one hands it to the stateless channel dispatcher
 * (`harness.ts`): each debounced turn is one dispatcher call, built from the
 * database, that replies, opens a card for the Super Agent, or follows up on
 * one of the conversation's cards.
 *
 * `prepareDexDispatch` runs inside the pump's delivery step and records the
 * whole call (prompt and context), so a replay reads what the first run saw.
 * `runDexDispatch` then runs the dispatcher with the pump's steps.
 */

import { SUPER_AGENT_ASSIGNEE_ID } from "@decocms/shared/task-board";
import type { StudioContextFactory } from "@/automations/fire";
import type { StudioContext } from "@/core/studio-context";
import type {
  PumpSegment,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import { CHANNELS_MESSAGE_FEED } from "@/tools/channels";
import { TASK_BOARD_ITEM_LIST } from "@/tools/task-board/list";
import { MAX_TASK_TITLE_LENGTH } from "@/tools/task-board/schema";
import { type ContextCard, dispatchContextText } from "./context";
import {
  conversationEpicKey,
  conversationMemoryDir,
} from "./conversation-card";
import { type RunStep, runChannelDispatcher } from "./harness";
import { FALLBACK_PERSONA } from "./prompt";
import { callToolAs } from "./tools";

/** The conversation's latest messages the context carries, in bytes. */
const FEED_BYTES = 6_000;
/** Active cards the context lists, most recently updated first. */
const ACTIVE_CARDS = 10;
/** Characters of a card's last Super Agent comment. */
const CARD_RESULT_CHARS = 400;
/** Characters of the conversation's MEMORY.md. */
const MEMORY_CHARS = 6_000;
/** Characters of Dex's prompt, and of the org's override. */
const PROMPT_CHARS = 32_000;

/** Lanes a card is still being worked in: every one but done and archived. */
const ACTIVE_LANES = [
  "triage",
  "todo",
  "in_progress",
  "in_review",
  "qa",
  "customer_approval",
  "ready_for_deployment",
  "post_deploy_validation",
] as const;

/** One dispatcher call, as the pump's delivery step records it. */
export interface DexDispatch {
  runnerId: string;
  source: string;
  connectionId: string;
  conversationId: string;
  epicId: string;
  system: string;
  contextText: string;
  replyTo: {
    messageId: string;
    authorId: string | null;
    threadId: string | null;
  };
}

/** A file of the org's `home` volume as text, cut; null when it can't be
 *  read or is empty. */
async function homeText(
  ctx: StudioContext,
  path: string,
  limit: number,
): Promise<string | null> {
  if (!ctx.orgFs) return null;
  try {
    const text = new TextDecoder()
      .decode(await ctx.orgFs.read("home", path))
      .trim();
    if (!text) return null;
    return text.length > limit ? `${text.slice(0, limit)}\n[…]` : text;
  } catch {
    return null;
  }
}

/** Dex's voice: `home/dex/prompt.md` and the org's `home/dex/override.md`,
 *  read on every dispatch, so an edit counts from the next message. */
async function dexPrompt(ctx: StudioContext): Promise<string> {
  const [prompt, override] = await Promise.all([
    homeText(ctx, "dex/prompt.md", PROMPT_CHARS),
    homeText(ctx, "dex/override.md", PROMPT_CHARS),
  ]);
  const base = prompt ?? FALLBACK_PERSONA;
  return override
    ? `${base}\n\n## This organization's instructions\n\n${override}`
    : base;
}

/** A comment's text up to its origin marker, which only routes it. */
function plainComment(body: string): string {
  const marker = body.indexOf("<!-- deco:origin ");
  return (marker === -1 ? body : body.slice(0, marker)).trim();
}

async function activeCards(
  ctx: StudioContext,
  organizationId: string,
  epicId: string,
): Promise<ContextCard[]> {
  const { compactItems } = await callToolAs(ctx)(TASK_BOARD_ITEM_LIST, {
    parentId: epicId,
    status: [...ACTIVE_LANES],
    fields: "compact",
  });
  const cards = [...(compactItems ?? [])]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, ACTIVE_CARDS);
  return Promise.all(
    cards.map(async (card) => {
      const [comments, origin] = await Promise.all([
        ctx.storage.taskBoard.listComments(card.id, organizationId),
        ctx.storage.taskBoard.getChannelOrigin(organizationId, card.id),
      ]);
      const last = comments
        .filter((c) => c.authorId === SUPER_AGENT_ASSIGNEE_ID)
        .at(-1);
      const result = last ? plainComment(last.body) : null;
      return {
        id: card.id,
        key: card.key,
        title: card.title,
        status: card.status,
        updatedAt: card.updatedAt,
        askedBy: origin?.author ?? null,
        lastResult:
          result && result.length > CARD_RESULT_CHARS
            ? `${result.slice(0, CARD_RESULT_CHARS)}[…]`
            : result,
      };
    }),
  );
}

function epicTitle(title: string | null, conversationId: string): string {
  const name = `Conversation: ${title ?? conversationId}`;
  return name.length > MAX_TASK_TITLE_LENGTH
    ? name.slice(0, MAX_TASK_TITLE_LENGTH)
    : name;
}

/**
 * The dispatcher call for a segment's turn, run as Dex (`ctx`): the
 * conversation's epic (created on its first dispatch), Dex's prompt, and the
 * context. Skipped when the conversation is gone or its switch went off
 * since the messages arrived.
 */
export async function prepareDexDispatch(
  ctx: StudioContext,
  input: {
    runnerId: string;
    segment: Pick<
      PumpSegment,
      "organizationId" | "connectionId" | "conversationId"
    >;
    messages: UndeliveredMessage[];
  },
): Promise<DexDispatch | { skipped: string }> {
  const { organizationId, connectionId, conversationId } = input.segment;
  const last = input.messages.at(-1);
  if (!last) return { skipped: "nothing_to_deliver" };
  const conversation = await ctx.storage.channels.dispatchConversation(
    organizationId,
    { connectionId, conversationId },
  );
  if (!conversation) return { skipped: "conversation_gone" };
  if (!conversation.dispatcherEnabled) return { skipped: "dispatcher_off" };

  const epic = await ctx.storage.taskBoard.ensureEpicByExternalKey(
    organizationId,
    {
      externalKey: conversationEpicKey(connectionId, conversationId),
      title: epicTitle(conversation.title, conversationId),
      createdBy: input.runnerId,
      assigneeId: input.runnerId,
    },
  );
  const [system, feed, cards, memory] = await Promise.all([
    dexPrompt(ctx),
    callToolAs(ctx)(CHANNELS_MESSAGE_FEED, {
      connection_ids: [connectionId],
      conversation_ids: [conversationId],
      order: "desc",
      limit: 100,
      max_bytes: FEED_BYTES,
    }),
    activeCards(ctx, organizationId, epic.id),
    homeText(
      ctx,
      `${conversationMemoryDir(connectionId, conversationId)}/MEMORY.md`,
      MEMORY_CHARS,
    ),
  ]);
  return {
    runnerId: input.runnerId,
    source: conversation.source,
    connectionId,
    conversationId,
    epicId: epic.id,
    system,
    contextText: dispatchContextText({
      conversationTitle: conversation.title,
      messages: input.messages,
      feed: feed.messages,
      cards,
      memory,
    }),
    replyTo: {
      messageId: last.id,
      authorId: last.authorId,
      threadId: last.threadId,
    },
  };
}

/** Run the prepared dispatcher call as Dex, its model and tool calls as the
 *  caller's steps. Throws what the dispatcher throws. */
export async function runDexDispatch(
  contextFactory: StudioContextFactory,
  organizationId: string,
  dispatch: DexDispatch,
  runStep: RunStep,
): Promise<void> {
  const ctx = await contextFactory(organizationId, dispatch.runnerId);
  if (!ctx) {
    console.log(
      `[channel-dispatch] Dex is no longer a member of ${organizationId}; dispatch skipped`,
    );
    return;
  }
  await runChannelDispatcher(
    ctx,
    {
      organizationId,
      source: dispatch.source,
      connectionId: dispatch.connectionId,
      conversationId: dispatch.conversationId,
      epicId: dispatch.epicId,
      replyTo: dispatch.replyTo,
      system: dispatch.system,
      contextText: dispatch.contextText,
    },
    { runStep },
  );
}
