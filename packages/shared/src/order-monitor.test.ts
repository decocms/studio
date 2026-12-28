import { describe, expect, test } from "bun:test";
import {
  ORDER_MONITOR_RULES,
  type OrderMonitorPlatform,
  orderMonitorPlatformName,
  orderMonitorPlatformNames,
  orderMonitorRules,
  orderMonitorRulesOfAny,
} from "./order-monitor";

describe("orderMonitorRules", () => {
  test("a VTEX store is judged by every rule", () => {
    expect(orderMonitorRules("vtex")).toEqual([...ORDER_MONITOR_RULES]);
  });

  test("a Shopify store is judged by neither failed checkouts, payment denials nor card payments", () => {
    expect(orderMonitorRules("shopify")).toEqual([
      "orders_drop",
      "cancel_spike",
    ]);
  });

  test("a Wake store is judged by every rule but failed checkouts and card payments", () => {
    expect(orderMonitorRules("wake")).toEqual([
      "orders_drop",
      "denied_spike",
      "cancel_spike",
    ]);
  });

  test("a store with no platform, read from an older build, keeps every rule", () => {
    const none = undefined as unknown as OrderMonitorPlatform;
    expect(orderMonitorRules(none)).toEqual([...ORDER_MONITOR_RULES]);
  });
});

describe("orderMonitorRulesOfAny", () => {
  test("keeps every rule while any store is a VTEX one", () => {
    expect(orderMonitorRulesOfAny(["shopify", "vtex"])).toEqual([
      ...ORDER_MONITOR_RULES,
    ]);
    expect(orderMonitorRulesOfAny(["vtex"])).toEqual([...ORDER_MONITOR_RULES]);
  });

  test("drops the rules no store is judged by when every store is a Shopify one", () => {
    expect(orderMonitorRulesOfAny(["shopify", "shopify"])).toEqual([
      "orders_drop",
      "cancel_spike",
    ]);
  });

  test("has no rule without a store", () => {
    expect(orderMonitorRulesOfAny([])).toEqual([]);
  });
});

describe("orderMonitorPlatformNames", () => {
  test("names each platform once, VTEX first", () => {
    expect(orderMonitorPlatformNames(["vtex"])).toBe("VTEX");
    expect(orderMonitorPlatformNames(["shopify", "shopify"])).toBe("Shopify");
    expect(orderMonitorPlatformNames(["shopify", "vtex", "shopify"])).toBe(
      "VTEX + Shopify",
    );
    expect(orderMonitorPlatformNames(["wake", "vtex", "shopify"])).toBe(
      "VTEX + Shopify + Wake",
    );
  });

  test("names nothing for no platform", () => {
    expect(orderMonitorPlatformNames([])).toBe("");
  });

  test("agrees with the single name", () => {
    expect(orderMonitorPlatformNames(["shopify"])).toBe(
      orderMonitorPlatformName("shopify"),
    );
    expect(orderMonitorPlatformNames(["vtex"])).toBe(
      orderMonitorPlatformName("vtex"),
    );
  });
});
