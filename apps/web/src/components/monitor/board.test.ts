import { describe, expect, it } from "bun:test";
import type { OrderMonitorStore } from "@decocms/shared/order-monitor";
import {
  connectSteps,
  countsAsShopifyStore,
  measureDeploy,
  ordersByPlatform,
  ordersPlatforms,
  ordersSource,
  ordersSourceState,
  type SourceRow,
  splitUnreadStores,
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
  const none = { vtex: 0, shopify: 0, wake: 0 };

  it("is VTEX without the Shopify monitor, whatever is connected", () => {
    expect(ordersPlatforms([], none, false)).toEqual(["vtex"]);
    expect(
      ordersPlatforms([], { vtex: 0, shopify: 2, wake: 0 }, false),
    ).toEqual(["vtex"]);
    expect(
      ordersPlatforms(["vtex"], { vtex: 1, shopify: 1, wake: 0 }, false),
    ).toEqual(["vtex"]);
  });

  it("goes by the stores even without the monitor: another org's, looked into", () => {
    expect(ordersPlatforms(["shopify"], none, false)).toEqual(["shopify"]);
  });

  it("is the stores' platforms once any is monitored, VTEX first", () => {
    expect(
      ordersPlatforms(["shopify"], { vtex: 1, shopify: 1, wake: 0 }, true),
    ).toEqual(["shopify"]);
    expect(ordersPlatforms(["shopify", "vtex", "shopify"], none, true)).toEqual(
      ["vtex", "shopify"],
    );
  });

  it("is the store connections' platforms while no store is monitored", () => {
    expect(ordersPlatforms([], { vtex: 0, shopify: 1, wake: 0 }, true)).toEqual(
      ["shopify"],
    );
    expect(ordersPlatforms([], { vtex: 2, shopify: 1, wake: 0 }, true)).toEqual(
      ["vtex", "shopify"],
    );
  });

  it("is everything that can be connected, with nothing connected yet", () => {
    expect(ordersPlatforms([], none, true)).toEqual(["vtex", "shopify"]);
    expect(ordersPlatforms([], none, false)).toEqual(["vtex"]);
  });
});

describe("ordersByPlatform", () => {
  const none = { vtex: 0, shopify: 0, wake: 0 };
  const states = (
    stores: Parameters<typeof ordersByPlatform>[0],
    connections = none,
    storesConfirmed = true,
  ) =>
    Object.fromEntries(
      ordersByPlatform(stores, connections, storesConfirmed).map((row) => [
        row.platform,
        row.state,
      ]),
    );

  it("offers both, VTEX first, with nothing connected", () => {
    expect(ordersByPlatform([], none, true)).toEqual([
      { platform: "vtex", state: "off" },
      { platform: "shopify", state: "off" },
    ]);
  });

  it("judges each platform on its own stores and connections", () => {
    expect(states(["vtex"])).toEqual({ vtex: "live", shopify: "off" });
    expect(states(["shopify", "shopify"])).toEqual({
      vtex: "off",
      shopify: "live",
    });
    expect(states(["shopify", "vtex"])).toEqual({
      vtex: "live",
      shopify: "live",
    });
    // A store connection with no store in the monitor yet still has to be finished.
    expect(states([], { vtex: 1, shopify: 0, wake: 0 })).toEqual({
      vtex: "partial",
      shopify: "off",
    });
    expect(states([], { vtex: 0, shopify: 1, wake: 0 })).toEqual({
      vtex: "off",
      shopify: "partial",
    });
    expect(states(["vtex"], { vtex: 1, shopify: 1, wake: 0 })).toEqual({
      vtex: "live",
      shopify: "partial",
    });
  });

  it("doesn't nag a connected store while the store list hasn't answered", () => {
    expect(states([], { vtex: 1, shopify: 1, wake: 0 }, false)).toEqual({
      vtex: "live",
      shopify: "live",
    });
    expect(states([], none, false)).toEqual({ vtex: "off", shopify: "off" });
  });

  it("counts a store with no platform, from an older build, as a VTEX one", () => {
    const stale = [undefined] as unknown as Parameters<
      typeof ordersByPlatform
    >[0];
    expect(states(stale)).toEqual({ vtex: "live", shopify: "off" });
  });
});

describe("ordersSource", () => {
  const vtex = { app_name: "vtex", app_id: "deco/vtex", icon: "/vtex.png" };
  const shopify = {
    app_name: "shopify",
    app_id: "deco/shopify",
    icon: "/shopify.png",
    configuration_state: { storeDomain: "store.myshopify.com" },
  };
  /** Signed in through OAuth: no store domain. */
  const shopifyOAuth = { ...shopify, configuration_state: null };
  const other = { app_name: "google-analytics", app_id: null };
  const source = (
    args: Partial<Parameters<typeof ordersSource>[0]> & {
      shopifyMonitor: boolean;
    },
  ) =>
    ordersSource({
      stores: [],
      connections: [],
      storesConfirmed: true,
      ...args,
    });

  describe("without the Shopify monitor", () => {
    it("is off and VTEX's with nothing connected, with no line per platform", () => {
      expect(source({ shopifyMonitor: false })).toEqual({
        id: "orders",
        state: "off",
        platforms: ["vtex"],
        detail: null,
        lastEventAt: null,
        lakeRows: null,
        icon: null,
      });
    });

    it("is partial with a VTEX connection and no store", () => {
      expect(
        source({ shopifyMonitor: false, connections: [other, vtex] }),
      ).toEqual({
        id: "orders",
        state: "partial",
        platforms: ["vtex"],
        detail: { provider: "VTEX", count: 1 },
        lastEventAt: null,
        lakeRows: null,
        icon: "/vtex.png",
      });
    });

    it("still counts any Shopify connection toward VTEX's line, as before", () => {
      for (const connection of [shopify, shopifyOAuth]) {
        expect(
          source({ shopifyMonitor: false, connections: [connection] }),
        ).toMatchObject({
          state: "partial",
          platforms: ["vtex"],
          detail: { provider: "VTEX", count: 1 },
          icon: "/shopify.png",
        });
      }
      expect(
        "byPlatform" in
          source({ shopifyMonitor: false, connections: [vtex, shopify] }),
      ).toBe(false);
    });

    it("is live with a store, named by the stores", () => {
      expect(
        source({
          shopifyMonitor: false,
          stores: ["vtex"],
          connections: [vtex],
          lastEvaluated: "2026-12-03T17:29:00.000Z",
        }),
      ).toEqual({
        id: "orders",
        state: "live",
        platforms: ["vtex"],
        detail: { provider: "VTEX", count: 1 },
        lastEventAt: "2026-12-03T17:29:00.000Z",
        lakeRows: null,
        icon: "/vtex.png",
      });
    });
  });

  describe("with the Shopify monitor", () => {
    const lines = (row: SourceRow) =>
      row.byPlatform?.map((p) => [p.platform, p.state, p.icon]);

    it("offers VTEX and Shopify with nothing connected", () => {
      const row = source({ shopifyMonitor: true });
      expect(row).toMatchObject({
        state: "off",
        platforms: ["vtex", "shopify"],
        detail: null,
        icon: null,
      });
      expect(lines(row)).toEqual([
        ["vtex", "off", null],
        ["shopify", "off", null],
      ]);
    });

    it("has VTEX to finish and Shopify to connect, with a VTEX connection only", () => {
      const row = source({ shopifyMonitor: true, connections: [vtex] });
      expect(row).toMatchObject({ state: "partial", platforms: ["vtex"] });
      expect(lines(row)).toEqual([
        ["vtex", "partial", "/vtex.png"],
        ["shopify", "off", null],
      ]);
    });

    it("has Shopify to finish and VTEX to connect, with a Shopify connection that names its store", () => {
      const row = source({ shopifyMonitor: true, connections: [shopify] });
      expect(row).toMatchObject({
        state: "partial",
        platforms: ["shopify"],
        detail: { provider: "Shopify", count: 1 },
        icon: "/shopify.png",
      });
      expect(lines(row)).toEqual([
        ["vtex", "off", null],
        ["shopify", "partial", "/shopify.png"],
      ]);
    });

    it("doesn't count a Shopify connection with no store domain", () => {
      const row = source({ shopifyMonitor: true, connections: [shopifyOAuth] });
      expect(row).toMatchObject({ state: "off", detail: null });
      expect(lines(row)).toEqual([
        ["vtex", "off", null],
        ["shopify", "off", null],
      ]);
    });

    it("has both to finish with both connected and no store", () => {
      const row = source({
        shopifyMonitor: true,
        connections: [shopify, vtex],
      });
      expect(row).toMatchObject({
        state: "partial",
        platforms: ["vtex", "shopify"],
        detail: { provider: "VTEX + Shopify", count: 2 },
      });
      expect(lines(row)).toEqual([
        ["vtex", "partial", "/vtex.png"],
        ["shopify", "partial", "/shopify.png"],
      ]);
    });

    it("keeps offering the other platform once one has a store", () => {
      const vtexLive = source({
        shopifyMonitor: true,
        stores: ["vtex"],
        connections: [vtex],
      });
      expect(vtexLive.state).toBe("live");
      expect(lines(vtexLive)).toEqual([
        ["vtex", "live", "/vtex.png"],
        ["shopify", "off", null],
      ]);

      const shopifyLive = source({
        shopifyMonitor: true,
        stores: ["shopify"],
        connections: [shopify],
      });
      expect(shopifyLive).toMatchObject({
        state: "live",
        platforms: ["shopify"],
      });
      expect(lines(shopifyLive)).toEqual([
        ["vtex", "off", null],
        ["shopify", "live", "/shopify.png"],
      ]);
    });
  });
});

describe("connectSteps", () => {
  const off = (id: SourceRow["id"]): SourceRow => ({
    id,
    state: "off",
    detail: null,
    lastEventAt: null,
    lakeRows: null,
  });

  it("is one line per source, in the order asked, off for a source the board lacks", () => {
    const orders: SourceRow = {
      ...off("orders"),
      state: "partial",
      platforms: ["vtex"],
      icon: "/vtex.png",
    };
    expect(
      connectSteps(
        [{ ...off("site"), state: "live" }, orders],
        ["orders", "analytics", "site"],
      ),
    ).toEqual([
      {
        source: "orders",
        state: "partial",
        platforms: ["vtex"],
        icon: "/vtex.png",
      },
      {
        source: "analytics",
        state: "off",
        platforms: undefined,
        icon: undefined,
      },
      { source: "site", state: "live", platforms: undefined, icon: undefined },
    ]);
  });

  it("is one line per platform for an orders source that comes platform by platform", () => {
    const orders: SourceRow = {
      ...off("orders"),
      platforms: ["vtex", "shopify"],
      byPlatform: [
        { platform: "vtex", state: "live", icon: "/vtex.png" },
        { platform: "shopify", state: "off", icon: null },
      ],
    };
    expect(
      connectSteps([orders, off("deploys")], ["orders", "deploys"]),
    ).toEqual([
      { source: "orders", state: "live", platform: "vtex", icon: "/vtex.png" },
      { source: "orders", state: "off", platform: "shopify", icon: null },
      {
        source: "deploys",
        state: "off",
        platforms: undefined,
        icon: undefined,
      },
    ]);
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

describe("splitUnreadStores", () => {
  const shop = (connectionId: string): OrderMonitorStore => ({
    connectionId,
    title: connectionId,
    platform: "vtex",
    agentIds: [],
    rules: [],
  });
  const ok = { error: null };
  const failed = (message: string) => ({ error: new Error(message) });
  // 23:30 on Nov 10 in São Paulo, already Nov 11 in UTC.
  const now = new Date("2026-11-11T02:30:00Z");
  const readOn = (date: string) => ({ date, timezone: "America/Sao_Paulo" });

  it("keeps the stores that read when one fails", () => {
    const { readable, unread } = splitUnreadStores(
      [shop("a"), shop("b"), shop("c")],
      [ok, failed("timeout"), ok],
      now,
    );
    expect(readable.map((s) => s.connectionId)).toEqual(["a", "c"]);
    expect(unread).toEqual([{ store: shop("b"), message: "timeout" }]);
  });

  it("marks every store unread when all fail", () => {
    const { readable, unread } = splitUnreadStores(
      [shop("a"), shop("b")],
      [failed("x"), failed("y")],
      now,
    );
    expect(readable).toEqual([]);
    expect(unread.map((u) => u.message)).toEqual(["x", "y"]);
  });

  it("keeps a store still loading readable", () => {
    const { readable, unread } = splitUnreadStores(
      [shop("a"), shop("b")],
      [ok, undefined],
      now,
    );
    expect(readable.map((s) => s.connectionId)).toEqual(["a", "b"]);
    expect(unread).toEqual([]);
  });

  it("keeps a store whose refresh failed after its day was read", () => {
    const { readable, unread } = splitUnreadStores(
      [shop("a"), shop("b")],
      [{ ...failed("timeout"), data: readOn("2026-11-10") }, ok],
      now,
    );
    expect(readable.map((s) => s.connectionId)).toEqual(["a", "b"]);
    expect(unread).toEqual([]);
  });

  it("drops a failed refresh's day once midnight passed in the store", () => {
    const reads = [{ ...failed("timeout"), data: readOn("2026-11-09") }];
    expect(splitUnreadStores([shop("a")], reads, now).unread).toHaveLength(1);
    // A past day on screen is still that day.
    expect(splitUnreadStores([shop("a")], reads, null).unread).toEqual([]);
  });

  it("returns nothing for no stores", () => {
    expect(splitUnreadStores([], [], now)).toEqual({
      readable: [],
      unread: [],
    });
  });
});
