import type { CodingSessionDraftOutcome } from "./coding-session-draft.ts";

/**
 * The outcome of each coding-session draft wiring, by key (thread × sandbox
 * origin). A key is claimed once and its calls run once per page session; a
 * new sandbox handle is a new key. Bounded: the oldest key is dropped past
 * `maxEntries`, and a dropped key may run again if it comes back.
 */
export function createCodingSessionDraftStore(maxEntries: number) {
  const outcomes = new Map<string, CodingSessionDraftOutcome | null>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The finished outcome for `key`, or null while unclaimed or running. */
    get(key: string): CodingSessionDraftOutcome | null {
      return outcomes.get(key) ?? null;
    },
    /**
     * Runs `run` for `key` unless it was already claimed. Safe to call during
     * render: the run starts on a microtask and listeners hear only its end.
     */
    claim(
      key: string,
      run: () => Promise<CodingSessionDraftOutcome>,
      onDone?: (outcome: CodingSessionDraftOutcome) => void,
    ): void {
      if (outcomes.has(key)) return;
      outcomes.set(key, null);
      while (outcomes.size > maxEntries) {
        const oldest = outcomes.keys().next().value;
        if (oldest === undefined) break;
        outcomes.delete(oldest);
      }
      queueMicrotask(() => {
        run()
          .catch(
            (error: unknown): CodingSessionDraftOutcome => ({
              kind: "failed",
              message: error instanceof Error ? error.message : String(error),
            }),
          )
          .then((outcome) => {
            if (!outcomes.has(key)) return;
            outcomes.set(key, outcome);
            onDone?.(outcome);
            notify();
          });
      });
    },
  };
}
