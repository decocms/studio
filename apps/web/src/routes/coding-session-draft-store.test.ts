import { describe, expect, test } from "bun:test";
import type {
  CodingSessionDraft,
  CodingSessionDraftOutcome,
} from "./coding-session-draft.ts";
import { createCodingSessionDraftStore } from "./coding-session-draft-store.ts";

const FAST_RETRY = { minTimeout: 0, maxTimeout: 1, jitter: 0 };

const newStore = (maxEntries = 10) =>
  createCodingSessionDraftStore({ maxEntries, retry: FAST_RETRY });

const wiring = (
  origin: string,
  over: Partial<CodingSessionDraft> = {},
): CodingSessionDraft => {
  const threadId = over.threadId ?? "thread-1";
  const draft = over.draft ?? "dev-abc123";
  const sessionKey = `${threadId}::${draft}`;
  return {
    sessionKey,
    threadId,
    org: "acme",
    site: "store",
    draft,
    key: `${sessionKey}::${origin}`,
    previewServerUrl: origin,
    ...over,
  };
};

const wired: CodingSessionDraftOutcome = { kind: "wired" };

/** Lets queued microtasks and zero-delay retries run. */
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("createCodingSessionDraftStore", () => {
  test("runs a wiring once and keeps its session's draft", async () => {
    const store = newStore();
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    const one = wiring("https://one.example");
    store.claim(one, run);
    store.claim(one, run);
    expect(store.wiredDraft(one.sessionKey)).toBeNull();
    await settle();
    store.claim(one, run);
    expect(runs).toBe(1);
    expect(store.wiredDraft(one.sessionKey)).toBe("dev-abc123");
  });

  test("a new sandbox origin wires again", async () => {
    const store = newStore();
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim(wiring("https://one.example"), run);
    store.claim(wiring("https://two.example"), run);
    await settle();
    expect(runs).toBe(2);
  });

  test("retries a transient failure, then succeeds", async () => {
    const store = newStore();
    const answers: CodingSessionDraftOutcome[] = [
      { kind: "failed", message: "503" },
      wired,
    ];
    let runs = 0;
    const one = wiring("https://one.example");
    store.claim(one, async () => answers[runs++] ?? wired);
    await settle();
    expect(runs).toBe(2);
    expect(store.wiredDraft(one.sessionKey)).toBe("dev-abc123");
  });

  test("retries a thrown error a bounded number of times", async () => {
    const store = newStore();
    const done: string[] = [];
    let runs = 0;
    store.subscribe(() => {});
    store.claim(
      wiring("https://one.example"),
      async () => {
        runs += 1;
        throw new Error("network down");
      },
      (failure) => done.push(`${failure.kind}: ${failure.message}`),
    );
    await settle();
    expect(runs).toBe(3);
    expect(done).toEqual(["failed: network down"]);
  });

  test("does not retry a permanent failure or a refusal", async () => {
    const store = newStore();
    let runs = 0;
    store.claim(wiring("https://one.example"), async () => {
      runs += 1;
      return { kind: "failed", message: "no tool", permanent: true };
    });
    store.claim(
      wiring("https://one.example", { threadId: "thread-2" }),
      async () => {
        runs += 1;
        return { kind: "forbidden", message: "403" };
      },
    );
    await settle();
    expect(runs).toBe(2);
  });

  test("a refusal is remembered for the thread, across sandbox handles", async () => {
    const store = newStore();
    const done: string[] = [];
    let runs = 0;
    store.subscribe(() => {});
    const refuse = async (): Promise<CodingSessionDraftOutcome> => {
      runs += 1;
      return { kind: "forbidden", message: "403" };
    };
    store.claim(wiring("https://one.example"), refuse, (f) =>
      done.push(f.kind),
    );
    await settle();
    store.claim(wiring("https://two.example"), refuse, (f) =>
      done.push(f.kind),
    );
    await settle();
    expect(runs).toBe(1);
    expect(done).toEqual(["forbidden"]);
  });

  test("announces nothing once nobody is subscribed", async () => {
    const store = newStore();
    const done: string[] = [];
    const unsubscribe = store.subscribe(() => {});
    store.claim(
      wiring("https://one.example"),
      async () => ({ kind: "forbidden", message: "403" }),
      (f) => done.push(f.kind),
    );
    unsubscribe();
    await settle();
    expect(done).toEqual([]);
  });

  test("release clears once, keeps the draft, and lets the sandbox wire again", async () => {
    const store = newStore();
    let runs = 0;
    let clears = 0;
    const one = wiring("https://one.example");
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.release(one, async () => {
      clears += 1;
    });
    await settle();
    expect(clears).toBe(0);

    store.claim(one, run);
    await settle();
    store.release(one, async () => {
      clears += 1;
    });
    store.release(one, async () => {
      clears += 1;
    });
    await settle();
    expect(clears).toBe(1);
    expect(store.wiredDraft(one.sessionKey)).toBe("dev-abc123");

    store.claim(one, run);
    await settle();
    expect(runs).toBe(2);
  });

  test("drops the oldest wiring past its size", async () => {
    const store = newStore(2);
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim(wiring("https://a.example"), run);
    store.claim(wiring("https://b.example"), run);
    store.claim(wiring("https://c.example"), run);
    await settle();
    store.claim(wiring("https://a.example"), run);
    await settle();
    expect(runs).toBe(4);
  });

  test("an editor without trustHost is not retried, and told once per thread", async () => {
    const store = newStore();
    const done: string[] = [];
    let runs = 0;
    store.subscribe(() => {});
    const reject = async (): Promise<CodingSessionDraftOutcome> => {
      runs += 1;
      return { kind: "unsupported", message: "invalid_arguments" };
    };
    store.claim(wiring("https://one.example"), reject, (f) =>
      done.push(f.kind),
    );
    await settle();
    store.claim(wiring("https://two.example"), reject, (f) =>
      done.push(f.kind),
    );
    await settle();
    expect(runs).toBe(1);
    expect(done).toEqual(["unsupported"]);
  });

  test("serving again after a stop wires again; staying up does not", async () => {
    const store = newStore();
    let runs = 0;
    const one = wiring("https://one.example");
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.observeServing(one.sessionKey, true);
    store.claim(one, run);
    await settle();
    store.observeServing(one.sessionKey, true);
    store.claim(one, run);
    await settle();
    expect(runs).toBe(1);
    store.observeServing(one.sessionKey, false);
    store.observeServing(one.sessionKey, true);
    store.claim(one, run);
    await settle();
    expect(runs).toBe(2);
    expect(store.wiredDraft(one.sessionKey)).toBe("dev-abc123");
  });

  test("a wiring still running is not dropped by a flap", async () => {
    const store = newStore();
    let runs = 0;
    const one = wiring("https://one.example");
    store.claim(one, async () => {
      runs += 1;
      return wired;
    });
    store.observeServing(one.sessionKey, false);
    store.observeServing(one.sessionKey, true);
    await settle();
    expect(runs).toBe(1);
    expect(store.wiredDraft(one.sessionKey)).toBe("dev-abc123");
  });

  test("rearm lets a finished wiring run again", async () => {
    const store = newStore();
    let runs = 0;
    const one = wiring("https://one.example");
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim(one, run);
    await settle();
    store.rearm(one.sessionKey);
    store.claim(one, run);
    await settle();
    expect(runs).toBe(2);
  });

  test("sweeps once per key in a page session", async () => {
    const store = newStore();
    let runs = 0;
    store.sweepOnce("acme/store/user-1", async () => {
      runs += 1;
    });
    store.sweepOnce("acme/store/user-1", async () => {
      runs += 1;
    });
    store.sweepOnce("acme/other/user-1", async () => {
      runs += 1;
    });
    await settle();
    expect(runs).toBe(2);
  });
});
