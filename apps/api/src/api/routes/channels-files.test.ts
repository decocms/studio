import { describe, expect, it } from "bun:test";
import { rangeOf } from "./channels-files";

describe("rangeOf", () => {
  it("reads one byte range, clamped to the file", () => {
    expect(rangeOf("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(rangeOf("bytes=500-", 1000)).toEqual({ start: 500, end: 999 });
    expect(rangeOf("bytes=900-5000", 1000)).toEqual({ start: 900, end: 999 });
    expect(rangeOf("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(rangeOf("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  it("answers the whole file without a range it understands", () => {
    for (const header of [
      undefined,
      "",
      "bytes=-",
      "items=0-1",
      "bytes=0-1,5-6",
    ]) {
      expect(rangeOf(header, 1000)).toBeNull();
    }
  });

  it("refuses a range outside the file", () => {
    expect(rangeOf("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(rangeOf("bytes=5-2", 1000)).toBe("unsatisfiable");
    expect(rangeOf("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(rangeOf("bytes=0-", 0)).toBe("unsatisfiable");
  });
});
