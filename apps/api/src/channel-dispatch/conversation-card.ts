/**
 * Contracts between a channel conversation and the task-board cards its
 * dispatcher files: the epic that groups a conversation's work, the origin
 * marker a card carries so its result can be routed back to the message that
 * asked for it, and where the conversation's memory lives in the org
 * filesystem.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { channelPathSegment } from "../tools/channels/channel-fs-path";

/** The `external_key` of the epic a conversation's cards are filed under. */
export function conversationEpicKey(
  connectionId: string,
  conversationId: string,
): string {
  return `channel:${connectionId}:${conversationId}`;
}

export const ChannelOriginSchema = z.object({
  conn: z.string(),
  conv: z.string(),
  msg: z.string(),
  author: z.string().nullable(),
  thread: z.string().nullable(),
});
export type ChannelOrigin = z.infer<typeof ChannelOriginSchema>;

const ORIGIN_OPEN = "<!-- deco:origin ";
const ORIGIN_CLOSE = " -->";
/** Longest origin marker written or read, whole. */
const MAX_ORIGIN_MARKER = 2048;

/**
 * `o` as a one-line HTML comment for the end of a card's description. `<` and
 * `>` are written as JSON escapes, so no value can close the comment early.
 * Throws when the marker would pass `MAX_ORIGIN_MARKER`: a truncated id would
 * route the answer to the wrong place.
 */
export function formatOrigin(o: ChannelOrigin): string {
  const json = JSON.stringify(ChannelOriginSchema.parse(o))
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  const marker = `${ORIGIN_OPEN}${json}${ORIGIN_CLOSE}`;
  if (marker.length > MAX_ORIGIN_MARKER) {
    throw new RangeError(
      `origin marker is ${marker.length} chars, over ${MAX_ORIGIN_MARKER}`,
    );
  }
  return marker;
}

/**
 * The origin in the last marker of `text`, or null when that marker is
 * missing, malformed or oversized. An earlier marker never stands in for a
 * bad last one.
 */
export function parseOrigin(text: string): ChannelOrigin | null {
  const start = text.lastIndexOf(ORIGIN_OPEN);
  if (start === -1) return null;
  const end = text.indexOf(ORIGIN_CLOSE, start + ORIGIN_OPEN.length);
  if (end === -1) return null;
  if (end + ORIGIN_CLOSE.length - start > MAX_ORIGIN_MARKER) return null;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start + ORIGIN_OPEN.length, end));
  } catch {
    return null;
  }
  const parsed = ChannelOriginSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * `text` with every `<!-- deco:` opener turned into `&lt;!-- deco:`, which
 * renders the same in markdown and is never read as a marker. Run it on
 * model- or user-written text before appending a real marker.
 */
export function stripMarkers(text: string): string {
  return text.replace(/<!--(\s*)deco:/gi, "&lt;!--$1deco:");
}

/** Longest conversation directory name kept readable; past it, a hash. */
const MAX_MEMORY_SEGMENT = 200;

/**
 * The org-filesystem directory for one conversation's memory. Both ids go
 * through `channelPathSegment`, which emits `-` but never `~~` (its `~` is
 * always followed by a hex digit or `h`), so `~~` separates them without two
 * pairs of ids ever meeting in one name.
 */
export function conversationMemoryDir(
  connectionId: string,
  conversationId: string,
): string {
  const conn = channelPathSegment(connectionId);
  const conv = channelPathSegment(conversationId);
  if (conn === null || conv === null) {
    throw new Error(
      "conversation memory needs a connection and conversation id",
    );
  }
  let name = `${conn}~~${conv}`;
  if (name.length > MAX_MEMORY_SEGMENT) {
    name = `~h${createHash("sha256")
      .update(JSON.stringify([connectionId, conversationId]))
      .digest("hex")}`;
  }
  return `dex/conversations/${name}`;
}
