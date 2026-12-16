import { describe, expect, test } from "bun:test";
import { ALERTS_LIST } from "./list";

describe("ALERTS_LIST input", () => {
  const parse = (input: object) =>
    ALERTS_LIST.inputSchema.safeParse(input).success;

  test("takes since and until as ISO instants, with or without an offset", () => {
    expect(parse({})).toBe(true);
    expect(
      parse({
        status: "acked",
        since: "2026-12-01T03:00:00.000Z",
        until: "2026-12-08T00:00:00-03:00",
      }),
    ).toBe(true);
  });

  test("refuses a bound that is not an instant", () => {
    for (const since of ["2026-12-01", "ontem", "", "2026-13-01T00:00:00Z"]) {
      expect(parse({ since })).toBe(false);
    }
    expect(parse({ until: 1765000000000 })).toBe(false);
  });
});
