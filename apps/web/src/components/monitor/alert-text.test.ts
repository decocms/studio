import { describe, expect, test } from "bun:test";
import { belowPct, readAlert } from "./alert-text";

describe("readAlert", () => {
  test("orders drop", () => {
    expect(
      readAlert(
        "Orders at Test Store are 90 % below expected since 14:00",
        "Orders: 4 between 14:00 and 15:00 vs 40 expected.",
      ),
    ).toEqual({
      place: "Test Store",
      observed: 4,
      expected: 40,
      from: "14:00",
      to: "15:00",
    });
  });

  test("spike rules, with a store name holding a colon-free comma", () => {
    expect(
      readAlert(
        "Failed checkouts at Loja A, B: 1,021 in an hour vs 7 expected, since 14:30",
        "Failed checkouts: 1,021 between 14:30 and 15:30 vs 7 expected.",
      ),
    ).toEqual({
      place: "Loja A, B",
      observed: 1021,
      expected: 7,
      from: "14:30",
      to: "15:30",
    });
  });

  test("card failures", () => {
    expect(
      readAlert(
        "Card payments at Store are failing: 3 of 40 customers got through since 10:00",
        "Card payments: 3 of 40 customers who paid by card between 10:00 and 10:45 had an order not declined.",
      ),
    ).toEqual({
      place: "Store",
      observed: 3,
      expected: 40,
      from: "10:00",
      to: "10:45",
    });
  });

  test("site traffic", () => {
    expect(
      readAlert(
        "Pageviews on faststore-site are 75 % below expected since 03:00",
        "Pageviews: 1,305 between 03:00 and 04:00 vs 5,220 expected.",
      ),
    ).toEqual({
      place: "faststore-site",
      observed: 1305,
      expected: 5220,
      from: "03:00",
      to: "04:00",
    });
  });

  test("anything else is left as written", () => {
    expect(readAlert("Something new happened", "Details.")).toBeNull();
    expect(
      readAlert("Orders at X are 90 % below expected since 14:00", ""),
    ).toBeNull();
    expect(readAlert("", "")).toBeNull();
  });
});

describe("belowPct", () => {
  test("rounds, floors at zero, and treats nothing expected as all gone", () => {
    const f = { place: "x", from: "00:00", to: null };
    expect(belowPct({ ...f, observed: 4, expected: 40 })).toBe(90);
    expect(belowPct({ ...f, observed: 50, expected: 40 })).toBe(0);
    expect(belowPct({ ...f, observed: 0, expected: 0 })).toBe(100);
  });
});
