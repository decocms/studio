import { describe, expect, test } from "bun:test";
import type { CodingSessionDraftOutcome } from "./coding-session-draft.ts";
import { createCodingSessionDraftStore } from "./coding-session-draft-store.ts";

const wired: CodingSessionDraftOutcome = { kind: "wired" };

/** Settles every queued microtask and the run's promise chain. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createCodingSessionDraftStore", () => {
  test("runs a key once, and records its outcome", async () => {
    const store = createCodingSessionDraftStore(10);
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim("a", run);
    store.claim("a", run);
    expect(store.get("a")).toBeNull();
    await settle();
    store.claim("a", run);
    expect(runs).toBe(1);
    expect(store.get("a")).toEqual(wired);
  });

  test("a new key runs again", async () => {
    const store = createCodingSessionDraftStore(10);
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim("thread::https://one.example", run);
    store.claim("thread::https://two.example", run);
    await settle();
    expect(runs).toBe(2);
  });

  test("notifies listeners and onDone once the run ends", async () => {
    const store = createCodingSessionDraftStore(10);
    let notified = 0;
    const done: CodingSessionDraftOutcome[] = [];
    store.subscribe(() => {
      notified += 1;
    });
    store.claim(
      "a",
      async () => ({ kind: "forbidden", message: "no" }),
      (outcome) => done.push(outcome),
    );
    expect(notified).toBe(0);
    await settle();
    expect(notified).toBe(1);
    expect(done).toEqual([{ kind: "forbidden", message: "no" }]);
  });

  test("a thrown run is a failed outcome", async () => {
    const store = createCodingSessionDraftStore(10);
    store.claim("a", async () => {
      throw new Error("network down");
    });
    await settle();
    expect(store.get("a")).toEqual({ kind: "failed", message: "network down" });
  });

  test("drops the oldest key past its size", async () => {
    const store = createCodingSessionDraftStore(2);
    let runs = 0;
    const run = async () => {
      runs += 1;
      return wired;
    };
    store.claim("a", run);
    store.claim("b", run);
    store.claim("c", run);
    await settle();
    expect(store.get("a")).toBeNull();
    expect(store.get("c")).toEqual(wired);
    store.claim("a", run);
    await settle();
    expect(runs).toBe(4);
  });
});
