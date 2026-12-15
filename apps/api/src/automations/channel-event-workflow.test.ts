import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { neverStores } from "./channel-event-workflow";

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
