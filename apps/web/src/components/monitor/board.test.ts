import { describe, expect, it } from "bun:test";
import {
  countsAsShopifyStore,
  measureDeploy,
  ordersPlatforms,
  ordersSourceState,
  type StoreHours,
} from "./board";

describe("ordersSourceState", () => {
  it("is live when a store came back", () => {
    expect(ordersSourceState(1, 1, true)).toBe("live");
  });
  it("is off with no VTEX connection", () => {
    expect(ordersSourceState(0, 0, true)).toBe("off");
  });
  it("is partial only when a confirmed-empty read has no store", () => {
    expect(ordersSourceState(0, 1, true)).toBe("partial");
  });
  it("fails open to live when the store read hasn't answered (the bug)", () => {
    expect(ordersSourceState(0, 1, false)).toBe("live");
  });
});

describe("ordersPlatforms", () => {
  const none = { vtex: 0, shopify: 0 };

  it("is VTEX without the Shopify monitor, whatever is connected", () => {
    expect(ordersPlatforms([], none, false)).toEqual(["vtex"]);
    expect(ordersPlatforms([], { vtex: 0, shopify: 2 }, false)).toEqual([
      "vtex",
    ]);
    expect(ordersPlatforms(["vtex"], { vtex: 1, shopify: 1 }, false)).toEqual([
      "vtex",
    ]);
  });

  it("goes by the stores even without the monitor: another org's, looked into", () => {
    expect(ordersPlatforms(["shopify"], none, false)).toEqual(["shopify"]);
  });

  it("is the stores' platforms once any is monitored, VTEX first", () => {
    expect(ordersPlatforms(["shopify"], { vtex: 1, shopify: 1 }, true)).toEqual(
      ["shopify"],
    );
    expect(ordersPlatforms(["shopify", "vtex", "shopify"], none, true)).toEqual(
      ["vtex", "shopify"],
    );
  });

  it("is the store connections' platforms while no store is monitored", () => {
    expect(ordersPlatforms([], { vtex: 0, shopify: 1 }, true)).toEqual([
      "shopify",
    ]);
    expect(ordersPlatforms([], { vtex: 2, shopify: 1 }, true)).toEqual([
      "vtex",
      "shopify",
    ]);
  });

  it("is VTEX with nothing connected, the one the Monitor connects in place", () => {
    expect(ordersPlatforms([], none, true)).toEqual(["vtex"]);
  });
});

describe("countsAsShopifyStore", () => {
  it("counts a connection that names its store", () => {
    expect(
      countsAsShopifyStore({ storeDomain: "store.myshopify.com" }, true),
    ).toBe(true);
  });

  it("doesn't count one without a store domain, as an OAuth connection is", () => {
    expect(countsAsShopifyStore(null, true)).toBe(false);
    expect(countsAsShopifyStore(undefined, true)).toBe(false);
    expect(countsAsShopifyStore({}, true)).toBe(false);
    expect(countsAsShopifyStore({ storeDomain: "  " }, true)).toBe(false);
    expect(countsAsShopifyStore({ storeDomain: 42 }, true)).toBe(false);
    expect(countsAsShopifyStore({ apiVersion: "2026-07" }, true)).toBe(false);
  });

  it("counts every Shopify connection without the monitor, as before it existed", () => {
    expect(countsAsShopifyStore(null, false)).toBe(true);
    expect(countsAsShopifyStore({}, false)).toBe(true);
  });
});

const HOUR = 3_600_000;
const START = Date.parse("2026-10-20T03:00:00.000Z");

/** A flat week-earlier day of 100 orders an hour; today as given. */
function store(today: (number | null)[], done = 96): StoreHours {
  return { start: START, done, today, w1: Array(24).fill(100) };
}
const flat = (overrides: Record<number, number>) =>
  Array.from({ length: 24 }, (_, h) => overrides[h] ?? 100);

describe("measureDeploy", () => {
  const at = START + 10.5 * HOUR;

  it("is unmeasured without a store", () => {
    expect(measureDeploy(at, []).verdict).toBe("unmeasured");
  });

  it("is unmeasured off the day shown or at its edges", () => {
    const s = store(flat({}));
    expect(measureDeploy(START - HOUR, [s]).verdict).toBe("unmeasured");
    expect(measureDeploy(START + 0.5 * HOUR, [s]).verdict).toBe("unmeasured");
    expect(measureDeploy(START + 23.5 * HOUR, [s]).verdict).toBe("unmeasured");
  });

  it("settles until the hour after is fully in", () => {
    const result = measureDeploy(at, [store(flat({}), 11 * 4)]);
    expect(result.verdict).toBe("settling");
    expect(result.settlesAt).toBe(new Date(START + 12 * HOUR).toISOString());
  });

  it("reads a drop in the hour after as a regression", () => {
    const result = measureDeploy(at, [store(flat({ 11: 50 }))]);
    expect(result.verdict).toBe("regression");
    expect(result.impact[0]?.change).toBeCloseTo(-0.5);
  });

  it("discounts the day's own curve with the week before", () => {
    const s = { ...store(flat({ 11: 200 })), w1: flat({ 11: 200 }) };
    expect(measureDeploy(at, [s]).verdict).toBe("neutral");
  });

  it("calls a rise an improvement and sums stores", () => {
    const result = measureDeploy(at, [
      store(flat({ 11: 150 })),
      store(flat({ 11: 150 })),
    ]);
    expect(result.verdict).toBe("improvement");
  });

  it("is unmeasured when the hour before is too quiet to judge", () => {
    expect(measureDeploy(at, [store(flat({ 9: 3 }))]).verdict).toBe(
      "unmeasured",
    );
  });
});
