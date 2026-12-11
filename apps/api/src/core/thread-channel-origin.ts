/**
 * The channel conversation a thread belongs to (`metadata.channel_origin`):
 * set once, from a message the org's channels bot sent with a conversation
 * Studio checked it reads, and the source of every later run's conversation
 * scope on the thread.
 */

import { z } from "zod";

/** The thread metadata field the origin is stored under. */
export const THREAD_CHANNEL_ORIGIN_FIELD = "channel_origin";

/**
 * A Studio channel connection id and a conversation id as its storage keys it
 * (`channels.conversations.external_id`). Connection ids never hold `:`, which
 * a run scope uses to join the two.
 */
export const ThreadChannelOriginSchema = z
  .object({
    connection: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[^:]+$/),
    conversation: z.string().min(1).max(1024),
  })
  .strict();

export type ThreadChannelOrigin = z.infer<typeof ThreadChannelOriginSchema>;

/**
 * The origin stored on a thread: undefined when none is, null when one is
 * stored in a shape that can't be read (it still scopes the thread).
 */
export function storedChannelOrigin(
  metadata: Record<string, unknown> | null | undefined,
): ThreadChannelOrigin | null | undefined {
  const raw = metadata?.[THREAD_CHANNEL_ORIGIN_FIELD];
  if (raw === undefined || raw === null) return undefined;
  const parsed = ThreadChannelOriginSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The same conversation. */
export function sameChannelOrigin(
  a: ThreadChannelOrigin,
  b: ThreadChannelOrigin,
): boolean {
  return a.connection === b.connection && a.conversation === b.conversation;
}
