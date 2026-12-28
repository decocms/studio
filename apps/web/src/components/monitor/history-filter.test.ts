import { describe, expect, test } from "bun:test";
import {
  ALL,
  activeFilters,
  matchesFilter,
  NO_FILTER,
  rangeBounds,
  withChosen,
} from "./history-filter";

/** An alert created at local noon of `day`, clear of any midnight edge. */
const row = (
  day: string,
  part: Partial<Parameters<typeof matchesFilter>[1]> = {},
) => ({
  place: "Loja A",
  rule: "orders_drop",
  severity: "critical" as const,
  createdAt: new Date(`${day}T12:00:00`).toISOString(),
  ...part,
});

describe("matchesFilter", () => {
  test("no filter shows every row", () => {
    expect(matchesFilter(NO_FILTER, row("2026-12-10"))).toBe(true);
  });

  test("place, kind and level each narrow, and combine", () => {
    const f = { ...NO_FILTER, place: "Loja A", severity: "critical" as const };
    expect(matchesFilter(f, row("2026-12-10"))).toBe(true);
    expect(matchesFilter(f, row("2026-12-10", { place: "Loja B" }))).toBe(
      false,
    );
    expect(matchesFilter(f, row("2026-12-10", { severity: "warning" }))).toBe(
      false,
    );
    expect(
      matchesFilter({ ...NO_FILTER, kind: "card_failures" }, row("2026-12-10")),
    ).toBe(false);
  });

  test("a range includes both its days and nothing outside them", () => {
    const f = { ...NO_FILTER, range: { from: "2026-12-07", to: "2026-12-11" } };
    expect(matchesFilter(f, row("2026-12-07"))).toBe(true);
    expect(matchesFilter(f, row("2026-12-11"))).toBe(true);
    expect(matchesFilter(f, row("2026-12-06"))).toBe(false);
    expect(matchesFilter(f, row("2026-12-12"))).toBe(false);
  });

  test("a one-day range is that local day, from midnight to midnight", () => {
    const f = { ...NO_FILTER, range: { from: "2026-12-10", to: "2026-12-10" } };
    const at = (time: string) => ({
      ...row("2026-12-10"),
      createdAt: new Date(`2026-12-10T${time}`).toISOString(),
    });
    expect(matchesFilter(f, at("00:00:00"))).toBe(true);
    expect(matchesFilter(f, at("23:59:59"))).toBe(true);
    expect(
      matchesFilter(f, {
        ...row("2026-12-11"),
        createdAt: new Date("2026-12-11T00:00:00").toISOString(),
      }),
    ).toBe(false);
  });
});

describe("activeFilters", () => {
  test("counts each filter that is not its default", () => {
    expect(activeFilters(NO_FILTER)).toBe(0);
    expect(
      activeFilters({
        place: "Loja A",
        kind: ALL,
        severity: "warning",
        range: { from: "2026-12-01", to: "2026-12-02" },
      }),
    ).toBe(3);
  });
});

describe("withChosen", () => {
  test("keeps a chosen option that no loaded row has any more", () => {
    expect(withChosen(["Loja B"], "Loja A")).toEqual(["Loja B", "Loja A"]);
  });

  test("adds nothing for the default or an option already there", () => {
    expect(withChosen(["Loja A"], ALL)).toEqual(["Loja A"]);
    expect(withChosen(["Loja A"], "Loja A")).toEqual(["Loja A"]);
  });
});

describe("rangeBounds", () => {
  test("runs from the first day's local midnight to the midnight after the last", () => {
    const { since, until } = rangeBounds({
      from: "2026-12-07",
      to: "2026-12-11",
    });
    expect(since).toBe(new Date(2026, 11, 7).toISOString());
    expect(until).toBe(new Date(2026, 11, 12).toISOString());
  });

  test("crosses a month and a year end", () => {
    expect(rangeBounds({ from: "2026-12-31", to: "2026-12-31" }).until).toBe(
      new Date(2027, 0, 1).toISOString(),
    );
  });
});
