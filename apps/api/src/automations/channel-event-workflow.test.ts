import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { SourceUnavailableError } from "@/tools/channels/native/webhook";
import { neverStores, nextTry } from "./channel-event-workflow";

describe("neverStores", () => {
  it("gives up only on what no retry of the same batch passes", () => {
    const coded = (code: string) => Object.assign(new Error(code), { code });
    expect(neverStores(new TypeError("cannot read properties"))).toBe(true);
    expect(neverStores(new ReferenceError("x is not defined"))).toBe(true);
    expect(neverStores(new SyntaxError("Unexpected token"))).toBe(true);
    expect(neverStores(z.string().safeParse(1).error)).toBe(true);
    expect(neverStores(coded("22P02"))).toBe(true); // invalid text representation
    expect(neverStores(coded("23502"))).toBe(true); // not null
    expect(neverStores(coded("42703"))).toBe(true); // undefined column

    expect(neverStores(coded("23505"))).toBe(false); // unique: a concurrent store
    expect(neverStores(coded("40P01"))).toBe(false); // deadlock
    expect(neverStores(coded("57014"))).toBe(false); // statement timeout
    expect(neverStores(coded("08006"))).toBe(false); // connection failure
    expect(neverStores(coded("ECONNREFUSED"))).toBe(false);
    // A lost connection, as the rollback reports it: no code.
    expect(
      neverStores(
        new Error(
          "Client has encountered a connection error and is not queryable",
        ),
      ),
    ).toBe(false);
    expect(neverStores(new Error("an object store error"))).toBe(false);
  });
});

describe("nextTry", () => {
  const run = { attempt: 1, waited: 0, ahead: 0 };
  const unavailable = (retryAfterMs: number) =>
    new SourceUnavailableError(retryAfterMs, null);

  it("waits a minute or more for the source, never less than it asked, and not the same for every run", () => {
    for (const [asked, least] of [
      [0, 60_000],
      [300_000, 300_000],
    ] as const) {
      const waits = Array.from({ length: 50 }, () => {
        const next = nextTry(unavailable(asked), run);
        return "wait" in next ? next.wait : 0;
      });
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(least);
      expect(Math.max(...waits)).toBeLessThanOrEqual(least * 1.5);
      expect(new Set(waits).size).toBeGreaterThan(1);
    }
  });

  it("doesn't come once the time is spent, or while 500 runs of the connection wait", () => {
    const err = unavailable(0);
    expect(nextTry(err, { ...run, ahead: 499 })).toHaveProperty("wait");
    expect(nextTry(err, { ...run, ahead: 500 })).toHaveProperty("stop");
    expect(nextTry(err, { ...run, waited: 135 * 60_000 })).toHaveProperty(
      "stop",
    );
  });
});
