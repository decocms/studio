import { retry, type RetryOptions } from "@decocms/shared/std";
import type {
  CodingSession,
  CodingSessionDraft,
  CodingSessionDraftOutcome,
} from "./coding-session-draft.ts";

type Failure = Exclude<CodingSessionDraftOutcome, { kind: "wired" }>;

/** A failed wiring worth another attempt. */
class RetriableFailure extends Error {
  constructor(readonly outcome: Failure) {
    super(outcome.message);
  }
}

/** Drops the oldest entries past `max`. */
function cap<K, V>(map: Map<K, V> | Set<K>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * The wirings of coding-session drafts to sandbox origins, for one page
 * session.
 *
 * - A wiring (session × origin) runs once. A failure other than `forbidden`
 *   or `unsupported` is retried a few times with the shared backoff, unless
 *   `permanent`.
 * - Once any wiring of a session succeeds, the session's draft stays named
 *   whatever the sandbox does next (a restart, a reconnect), until
 *   {@link release} or another session. When the sandbox serves again after
 *   it stopped, or the draft's address was cleared elsewhere, the wiring runs
 *   again (`observeServing`, `rearm`).
 * - A refusal (`forbidden`, or `unsupported`: an editor that rejects
 *   `trustHost`) is remembered per thread and never retried: the person is
 *   told once per thread, not once per sandbox handle.
 * - Outcomes reach `onDone` only while someone is subscribed (the Site Editor
 *   is open), so nothing is announced after it closed.
 *
 * Bounded: each map keeps its newest `maxEntries`.
 */
export function createCodingSessionDraftStore({
  maxEntries,
  retry: retryOptions,
}: {
  maxEntries: number;
  retry?: RetryOptions;
}) {
  const wirings = new Map<string, CodingSessionDraftOutcome | null>();
  const wiredDrafts = new Map<string, string>();
  const released = new Set<string>();
  const refusedThreads = new Set<string>();
  const serving = new Map<string, boolean>();
  const swept = new Set<string>();
  const listeners = new Set<() => void>();

  /** Forgets a session's finished wirings, so its next claim runs again. */
  const rearm = (sessionKey: string) => {
    for (const [key, outcome] of [...wirings]) {
      if (outcome !== null && key.startsWith(`${sessionKey}::`)) {
        wirings.delete(key);
      }
    }
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  async function attempt(
    run: () => Promise<CodingSessionDraftOutcome>,
  ): Promise<CodingSessionDraftOutcome> {
    try {
      return await retry(
        async () => {
          const outcome = await run();
          if (outcome.kind === "failed" && !outcome.permanent) {
            throw new RetriableFailure(outcome);
          }
          return outcome;
        },
        { maxAttempts: 3, minTimeout: 1000, maxTimeout: 8000, ...retryOptions },
      );
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof RetriableFailure) return cause.outcome;
      return {
        kind: "failed",
        message: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The session's draft once one of its wirings succeeded, else null. */
    wiredDraft(sessionKey: string): string | null {
      return wiredDrafts.get(sessionKey) ?? null;
    },
    /**
     * Runs `run` for this wiring unless it already ran, or the thread was
     * refused. Safe to call during render: the work starts on a microtask and
     * listeners hear only its end.
     */
    claim(
      wiring: CodingSessionDraft,
      run: () => Promise<CodingSessionDraftOutcome>,
      onDone?: (outcome: Failure) => void,
    ): void {
      if (refusedThreads.has(wiring.threadId)) return;
      if (wirings.has(wiring.key)) return;
      wirings.set(wiring.key, null);
      cap(wirings, maxEntries);
      queueMicrotask(() => {
        void attempt(run).then((outcome) => {
          if (!wirings.has(wiring.key)) return;
          wirings.set(wiring.key, outcome);
          if (outcome.kind === "wired") {
            wiredDrafts.set(wiring.sessionKey, wiring.draft);
            cap(wiredDrafts, maxEntries);
            released.delete(wiring.sessionKey);
          } else {
            if (
              outcome.kind === "forbidden" ||
              outcome.kind === "unsupported"
            ) {
              refusedThreads.add(wiring.threadId);
              cap(refusedThreads, maxEntries);
            }
            if (listeners.size > 0) onDone?.(outcome);
          }
          notify();
        });
      });
    },
    /**
     * Whether the session's own sandbox serves, every render. Coming back
     * (stopped, crashed or reaped, then `running` again, even on the same
     * origin) wires again: the sandbox may have lost the draft's address.
     */
    observeServing(sessionKey: string, isServing: boolean): void {
      const was = serving.get(sessionKey);
      serving.delete(sessionKey);
      serving.set(sessionKey, isServing);
      cap(serving, maxEntries);
      if (was === false && isServing) rearm(sessionKey);
    },
    /** The session's draft lost its address elsewhere: wire it again. */
    rearm,
    /**
     * Runs `run` once per page session for `key` (a person on a site). Safe
     * to call during render: the work starts on a microtask.
     */
    sweepOnce(key: string, run: () => Promise<void>): void {
      if (swept.has(key)) return;
      swept.add(key);
      cap(swept, maxEntries);
      queueMicrotask(() => {
        void run().catch((error: unknown) => {
          console.warn(
            "[coding session] could not clear stale drafts:",
            error instanceof Error ? error.message : error,
          );
        });
      });
    },
    /**
     * The session's sandbox is gone: runs `run` (clearing the draft's preview)
     * once, if the session was wired. Its wirings are forgotten, so the
     * sandbox coming back wires again; the draft itself stays the session's.
     */
    release(session: CodingSession, run: () => Promise<unknown>): void {
      const { sessionKey } = session;
      if (!wiredDrafts.has(sessionKey) || released.has(sessionKey)) return;
      released.add(sessionKey);
      cap(released, maxEntries);
      for (const key of [...wirings.keys()]) {
        if (key.startsWith(`${sessionKey}::`)) wirings.delete(key);
      }
      queueMicrotask(() => {
        void run().catch((error: unknown) => {
          console.warn(
            "[coding session] could not clear the draft's preview:",
            error instanceof Error ? error.message : error,
          );
        });
      });
    },
  };
}

export type CodingSessionDraftStore = ReturnType<
  typeof createCodingSessionDraftStore
>;
