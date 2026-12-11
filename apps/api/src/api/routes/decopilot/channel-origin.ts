/**
 * The channel conversation a message says it comes from
 * (`metadata.channel.origin`, sent by the channels worker), bound to its
 * thread so every run there is scoped to that conversation
 * (`resolveRunAccess`).
 *
 * Only the org's channels bot can bind one: from anyone else the field is
 * ignored, and their run uses their own access as before. From the bot, the
 * conversation must be one it reads in this org; anything else is refused,
 * never run unscoped or with an empty scope nobody asked for.
 */

import { hasBotRole } from "@decocms/shared/auth/roles";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { HTTPException } from "hono/http-exception";
import type { StudioContext } from "@/core/studio-context";
import {
  sameChannelOrigin,
  storedChannelOrigin,
  THREAD_CHANNEL_ORIGIN_FIELD,
  type ThreadChannelOrigin,
  ThreadChannelOriginSchema,
} from "@/core/thread-channel-origin";
import { readScopeOf } from "@/tools/channels";

const MALFORMED =
  "metadata.channel.origin must be { connection, conversation }: a channel connection id and one of its conversation ids";
const UNREADABLE =
  "metadata.channel.origin names a conversation this caller can't read in this organization";
const ANOTHER =
  "This chat belongs to another channel conversation than metadata.channel.origin names";

/** undefined: the message names none; null: it names one unreadably. */
function claimedOrigin(
  metadata: unknown,
): ThreadChannelOrigin | null | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const channel = (metadata as { channel?: unknown }).channel;
  if (typeof channel !== "object" || channel === null) return undefined;
  const origin = (channel as { origin?: unknown }).origin;
  if (origin === undefined) return undefined;
  const parsed = ThreadChannelOriginSchema.safeParse(origin);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether the caller reads this conversation, as the channels read tools
 * decide it: their permission (`can`, which grants nothing on the shared
 * context), the product flag, and the conversation held by an org's
 * connection under the caller's own narrowing.
 */
async function readsConversation(
  ctx: StudioContext,
  organizationId: string,
  origin: ThreadChannelOrigin,
): Promise<boolean> {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) return false;
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return false;
  return ctx.storage.channels.holdsConversation(
    organizationId,
    { connectionId: origin.connection, conversationId: origin.conversation },
    readScopeOf(ctx),
  );
}

/**
 * Bind the message's channel origin to its thread, when the org's bot sent
 * one. A thread keeps the first origin it got: another one is refused, and a
 * message without one keeps it. Throws a 400 for an origin that can't be
 * bound. Returns whether this message bound it.
 */
export async function bindMessageChannelOrigin(
  ctx: StudioContext,
  args: {
    organizationId: string;
    thread: { id: string; metadata?: Record<string, unknown> | null };
    messageMetadata: unknown;
  },
): Promise<boolean> {
  if (!hasBotRole(ctx.organization?.role)) return false;
  const claimed = claimedOrigin(args.messageMetadata);
  if (claimed === undefined) return false;
  if (claimed === null) throw new HTTPException(400, { message: MALFORMED });
  const stored = storedChannelOrigin(args.thread.metadata);
  if (stored !== undefined) {
    if (stored && sameChannelOrigin(stored, claimed)) return false;
    throw new HTTPException(400, { message: ANOTHER });
  }
  if (!(await readsConversation(ctx, args.organizationId, claimed))) {
    throw new HTTPException(400, { message: UNREADABLE });
  }
  const bound = storedChannelOrigin({
    [THREAD_CHANNEL_ORIGIN_FIELD]: await ctx.storage.threads.bindChannelOrigin(
      args.thread.id,
      claimed,
    ),
  });
  // Another message bound it first.
  if (!bound || !sameChannelOrigin(bound, claimed)) {
    throw new HTTPException(400, { message: ANOTHER });
  }
  return true;
}
