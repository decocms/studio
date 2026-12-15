import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { passes } from "./channel-event-workflow";

describe("passes", () => {
  it("retries only what is known to be transient", () => {
    const coded = (code: string) => Object.assign(new Error(code), { code });
    expect(passes(coded("23505"))).toBe(true); // unique: a concurrent store
    expect(passes(coded("40P01"))).toBe(true); // deadlock
    expect(passes(coded("40001"))).toBe(true); // serialization
    expect(passes(coded("57014"))).toBe(true); // statement timeout
    expect(passes(coded("55P03"))).toBe(true); // lock timeout
    expect(passes(coded("57P01"))).toBe(true); // admin shutdown
    expect(passes(coded("08006"))).toBe(true); // connection failure
    expect(passes(coded("53300"))).toBe(true); // too many connections
    expect(passes(coded("ECONNREFUSED"))).toBe(true);
    expect(passes(coded("ECONNRESET"))).toBe(true);
    expect(passes(new Error("timeout exceeded when trying to connect"))).toBe(
      true,
    );
    expect(passes(new Error("Connection terminated unexpectedly"))).toBe(true);

    expect(passes(z.string().safeParse(1).error)).toBe(false);
    expect(passes(coded("22P02"))).toBe(false); // invalid text representation
    expect(passes(coded("23502"))).toBe(false); // not null
    expect(passes(coded("42703"))).toBe(false); // undefined column
    expect(passes(coded("57P04"))).toBe(false); // not one of 57P01-57P03
    expect(passes(new TypeError("cannot read properties of undefined"))).toBe(
      false,
    );
    expect(passes(new Error("database down"))).toBe(false);
    expect(passes("a string")).toBe(false);
  });
});
