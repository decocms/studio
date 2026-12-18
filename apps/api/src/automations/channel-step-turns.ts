/**
 * Turns placed inside a DBOS step, which can start no workflow: the step
 * records them (`placingTurns`), and its workflow debounces them
 * (`debounceTurns`). Apart from `channel-segment-turn.ts` so Jira and the
 * hub forwarder import it without that file's imports.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { SegmentDebounce } from "./channel-message";

/** The turns the running step placed; unset outside `placingTurns`. */
export const stepTurns = new AsyncLocalStorage<SegmentDebounce[]>();

/** A step's function that stores channel messages, returning with its
 *  result the turns it placed, for the workflow to `debounceTurns`. */
export function placingTurns<T>(
  fn: () => Promise<T>,
): () => Promise<{ result: T; turns: SegmentDebounce[] }> {
  return async () => {
    const turns: SegmentDebounce[] = [];
    const result = await stepTurns.run(turns, fn);
    return { result, turns };
  };
}

/** Debounce, from a workflow, the turns its steps placed. */
export async function debounceTurns(turns: SegmentDebounce[]): Promise<void> {
  if (turns.length === 0) return;
  const { debounceSegmentTurn } = await import("./channel-segment-turn");
  for (const turn of turns) await debounceSegmentTurn(turn);
}
