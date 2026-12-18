/**
 * `channel_event`: a trigger on one channel connection's event, with the
 * shape of the MCP `event` trigger (`connection_id`, `event_type`,
 * `params`). Each channel provider declares the events it emits and their
 * params. A `channel_message` trigger reads as a `channel_event` on
 * `message`.
 */

/** The event every chat-like channel emits: a new message. */
export const CHANNEL_MESSAGE_EVENT = "message";

/**
 * The one candidate an exclusive event fires: the lowest `rank` (the most
 * specific), ties to the first in order; null ranks don't match. Never two,
 * since two runs on one event would each act on it. Jira's `pickRule` picks a
 * transition rule this way.
 */
export function pickMostSpecific<T>(
  candidates: readonly T[],
  rank: (candidate: T) => number | null,
): T | null {
  let best: { candidate: T; rank: number } | null = null;
  for (const candidate of candidates) {
    const r = rank(candidate);
    if (r === null) continue;
    if (!best || r < best.rank) best = { candidate, rank: r };
  }
  return best?.candidate ?? null;
}

const same = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;

/**
 * Whether an event's `data` has every param a trigger set: a string equal in
 * any case, another value equal, or, for a list, any of its values. A param
 * left out (undefined) takes any value.
 */
export function eventParamsMatch(
  params: Record<string, unknown>,
  data: Record<string, unknown>,
): boolean {
  return Object.entries(params).every(([key, want]) => {
    if (want === undefined) return true;
    const got = data[key];
    return Array.isArray(want)
      ? want.some((w) => same(w, got))
      : same(want, got);
  });
}

/** How many params a trigger set: the more, the more specific it is. */
export const paramsSet = (params: Record<string, unknown>): number =>
  Object.values(params).filter((v) => v !== undefined).length;
