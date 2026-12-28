const TRUNCATION_MARKER = "... [TRUNCATED]";
const MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

/**
 * Truncate a string to fit within maxBytes (UTF-8).
 *
 * If the string exceeds maxBytes, it is cut at a safe character
 * boundary and a truncation marker is appended.
 *
 * The result is NOT valid JSON — it's a raw truncated string with
 * a human-readable marker. This is fine because the ClickHouse
 * `output` column is a plain String, not a JSON column.
 *
 * @param value - The string to truncate
 * @param maxBytes - Maximum byte length (default: 64 KB)
 */
export function truncateString(value: string, maxBytes = 65_536): string {
  // Fast path: for ASCII-only strings (common case), string length equals byte length.
  // For mixed content, check actual byte length only if string length exceeds budget.
  if (
    value.length <= maxBytes &&
    Buffer.byteLength(value, "utf8") <= maxBytes
  ) {
    return value;
  }
  return cutWithMarker(value, maxBytes);
}

/**
 * JSON.stringify that stops adding to its output once it has about maxBytes,
 * then truncates like truncateString. Serializing a tool result of hundreds
 * of MB whole, only to keep 64 KB of it, ran the API container out of memory.
 */
export function stringifyTruncated(
  value: unknown,
  replacer?: (key: string, value: unknown) => unknown,
  maxBytes = 65_536,
): string {
  let remaining = maxBytes;
  let cut = false;
  const json =
    JSON.stringify(value, (key, raw) => {
      const v = replacer ? replacer(key, raw) : raw;
      if (remaining <= 0) {
        cut = true;
        return undefined;
      }
      remaining -= key.length;
      if (typeof v === "string") {
        if (v.length > remaining) {
          cut = true;
          const kept = v.slice(0, Math.max(remaining, 0));
          remaining = 0;
          return kept;
        }
        remaining -= v.length;
        return v;
      }
      if (Array.isArray(v) && v.length > remaining) {
        cut = true;
        return v.slice(0, Math.max(remaining, 0));
      }
      remaining -=
        typeof v === "number" || typeof v === "boolean" ? String(v).length : 4;
      return v;
    }) ?? "";
  return cut ? cutWithMarker(json, maxBytes) : truncateString(json, maxBytes);
}

function cutWithMarker(value: string, maxBytes: number): string {
  const budget = maxBytes - MARKER_BYTES;
  if (budget <= 0) {
    return TRUNCATION_MARKER.slice(0, maxBytes);
  }

  // Walk characters to find the safe cut point.
  // This avoids splitting multi-byte UTF-8 characters.
  let bytes = 0;
  let cutIndex = 0;
  for (const char of value) {
    const charBytes =
      char.charCodeAt(0) <= 0x7f ? 1 : Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > budget) break;
    bytes += charBytes;
    cutIndex += char.length; // surrogate pairs have length 2
  }

  return value.slice(0, cutIndex) + TRUNCATION_MARKER;
}
