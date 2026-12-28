import { describe, expect, test } from "bun:test";
import type { OrgFsEntry } from "../storage/org-fs";
import { waitForEntry } from "./wait-for-entry";

const ENTRY = { path: "a.png", kind: "file" } as OrgFsEntry;

/** An fs whose `stat` answers `answers` in turn, then keeps the last one. */
function fsAnswering(...answers: (OrgFsEntry | null | Error)[]) {
  const calls: string[] = [];
  return {
    calls,
    fs: {
      stat: async (volume: string, path: string) => {
        calls.push(`${volume}:${path}`);
        const answer = answers[Math.min(calls.length, answers.length) - 1];
        if (answer instanceof Error) throw answer;
        return answer ?? null;
      },
    },
  };
}

const FAST = { timeoutMs: 50, pollMs: 10 };

describe("waitForEntry", () => {
  test("returns an entry that is there without waiting", async () => {
    const { fs, calls } = fsAnswering(ENTRY);
    const start = performance.now();
    expect(await waitForEntry(fs, "home", "a.png")).toBe(ENTRY);
    expect(performance.now() - start).toBeLessThan(50);
    expect(calls).toEqual(["home:a.png"]);
  });

  test("waits for an entry that shows up", async () => {
    const { fs, calls } = fsAnswering(null, null, ENTRY);
    expect(await waitForEntry(fs, "home", "a.png", FAST)).toBe(ENTRY);
    expect(calls).toHaveLength(3);
  });

  test("gives up with null once the bound passes", async () => {
    const { fs, calls } = fsAnswering(null);
    const start = performance.now();
    expect(await waitForEntry(fs, "home", "a.png", FAST)).toBeNull();
    expect(performance.now() - start).toBeGreaterThanOrEqual(45);
    // One look, then one every pollMs until timeoutMs.
    expect(calls).toHaveLength(6);
  });

  test("looks once when there is no time to wait", async () => {
    const { fs, calls } = fsAnswering(null);
    expect(await waitForEntry(fs, "home", "a.png", { timeoutMs: 0 })).toBe(
      null,
    );
    expect(calls).toHaveLength(1);
  });

  test("throws any other error at once, without waiting", async () => {
    const denied = new Error("denied");
    const { fs, calls } = fsAnswering(denied);
    await expect(waitForEntry(fs, "home", "a.png", FAST)).rejects.toBe(denied);
    expect(calls).toHaveLength(1);
  });
});
