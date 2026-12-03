/**
 * Path segments for what channels keep in the org's filesystem
 * (`channels/media/…`, `channels/avatars/…`): an id at the source, or a file
 * name, as one segment that addresses the same file every time.
 */

import { createHash } from "node:crypto";

/** Longest encoded value kept readable; past it the segment is a hash. */
const MAX_SEGMENT = 200;

/** A channel's name as the path segment it already is, or null. */
export const channelSourceSegment = (source: string): string | null =>
  /^[a-z0-9_-]{1,64}$/.test(source) ? source : null;

/**
 * `value` as one path segment, or null for an empty one. Every byte outside
 * `[A-Za-z0-9_.-]` becomes `~XX` (not `%XX`, which the org filesystem decodes
 * back into slashes), and a leading dot is escaped so no segment is `.`, `..`
 * or a hidden file. A value too long for a segment becomes `~h<sha256>`.
 */
export function channelPathSegment(value: string): string | null {
  if (value === "") return null;
  let segment = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    segment +=
      /[A-Za-z0-9_-]/.test(char) || (char === "." && segment !== "")
        ? char
        : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (segment.length > MAX_SEGMENT) {
    segment = `~h${createHash("sha256").update(value).digest("hex")}`;
  }
  return segment;
}
