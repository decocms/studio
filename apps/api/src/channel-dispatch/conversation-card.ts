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

/** Prefix of every conversation epic's `external_key`; no import may use it. */
export const CONVERSATION_EPIC_KEY_PREFIX = "channel:";

/**
 * The `external_key` of the epic a conversation's cards are filed under:
 * `channel:<conn>:<conv>`. Connection ids are nanoids and never hold `:`, so
 * the first `:` after the prefix ends the connection id and the conversation
 * id may hold any. Throws on an empty id or a connection id with `:`.
 */
export function conversationEpicKey(
  connectionId: string,
  conversationId: string,
): string {
  if (
    connectionId === "" ||
    connectionId.includes(":") ||
    conversationId === ""
  ) {
    throw new Error("invalid connection or conversation id for an epic key");
  }
  return `${CONVERSATION_EPIC_KEY_PREFIX}${connectionId}:${conversationId}`;
}

/** The ids `conversationEpicKey` built `key` from, or null for any other key. */
export function parseConversationEpicKey(
  key: string,
): { conn: string; conv: string } | null {
  if (!key.startsWith(CONVERSATION_EPIC_KEY_PREFIX)) return null;
  const rest = key.slice(CONVERSATION_EPIC_KEY_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { conn: rest.slice(0, sep), conv: rest.slice(sep + 1) };
}

const ORIGIN_OPEN = "<!-- deco:origin ";
const ORIGIN_CLOSE = " -->";
/** Longest origin, as its marker, whether written into text or the column. */
const MAX_ORIGIN_MARKER = 2048;
const MAX_ORIGIN_FIELD = 1024;

const originField = z.string().min(1).max(MAX_ORIGIN_FIELD);

/** `o`'s fields as the marker writes them. `<` and `>` are JSON escapes, so
 *  no value can close the comment early. */
function originMarker(o: {
  conn: string;
  conv: string;
  msg: string;
  author: string | null;
  thread: string | null;
}): string {
  const { conn, conv, msg, author, thread } = o;
  const json = JSON.stringify({ conn, conv, msg, author, thread })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return `${ORIGIN_OPEN}${json}${ORIGIN_CLOSE}`;
}

export const ChannelOriginSchema = z
  .object({
    conn: originField,
    conv: originField,
    msg: originField,
    author: originField.nullable(),
    thread: originField.nullable(),
  })
  .refine((o) => originMarker(o).length <= MAX_ORIGIN_MARKER, {
    message: `origin is over ${MAX_ORIGIN_MARKER} chars as a marker`,
  });
export type ChannelOrigin = z.infer<typeof ChannelOriginSchema>;

/**
 * `o` as a one-line HTML comment for the end of a card's description. Throws
 * a RangeError when the marker would pass `MAX_ORIGIN_MARKER` (a truncated id
 * would route the answer to the wrong place), and otherwise on anything
 * `ChannelOriginSchema` rejects.
 */
export function formatOrigin(o: ChannelOrigin): string {
  const marker = originMarker(o);
  if (marker.length > MAX_ORIGIN_MARKER) {
    throw new RangeError(
      `origin marker is ${marker.length} chars, over ${MAX_ORIGIN_MARKER}`,
    );
  }
  ChannelOriginSchema.parse(o);
  return marker;
}

/**
 * The origin in the last marker of `text`, or null when that marker is
 * missing, malformed, oversized, or names another conversation than
 * `expected`. An earlier marker never stands in for a bad last one. Anyone who
 * can edit a card can write a marker, so `expected` must come from what no
 * tool can set: the parent epic's `external_key`, via
 * `parseConversationEpicKey`. A marker is only a routing hint within that
 * conversation; where a card's result is posted comes from its
 * `channel_origin` column (`TaskBoardStorage.getChannelOrigin`).
 */
export function parseOrigin(
  text: string,
  expected: { conn: string; conv: string },
): ChannelOrigin | null {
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
  if (!parsed.success) return null;
  const origin = parsed.data;
  return origin.conn === expected.conn && origin.conv === expected.conv
    ? origin
    : null;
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
