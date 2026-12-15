import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { neverStores } from "./channel-event-workflow";

describe("neverStores", () => {
  it("gives up only on what no retry of the same batch passes", () => {
    const pg = (code: string) => Object.assign(new Error(code), { code });
    expect(neverStores(z.string().safeParse(1).error)).toBe(true);
    expect(neverStores(pg("22P02"))).toBe(true); // invalid text representation
    expect(neverStores(pg("23502"))).toBe(true); // not null
    expect(neverStores(pg("42703"))).toBe(true); // undefined column
    expect(neverStores(pg("23505"))).toBe(false); // unique: a concurrent store
    expect(neverStores(pg("40P01"))).toBe(false); // deadlock
    expect(neverStores(pg("57014"))).toBe(false); // statement timeout
    expect(neverStores(pg("ECONNREFUSED"))).toBe(false);
    expect(neverStores(new Error("database down"))).toBe(false);
  });
});
