import { describe, expect, it } from "bun:test";
import {
  elementCtr,
  frameUrl,
  gateViews,
  parseHeatmap,
  pickView,
  rampCss,
  rangeQuery,
  reachAt,
  readViewMessage,
  renderWidth,
  rootName,
  siteOrigin,
  viewData,
} from "./analytics-heatmap-model.ts";

const payload = {
  hmPages: [
    { page_key: "/", device: "mobile", views: "30" },
    { page_key: "/", device: "desktop", views: "20" },
    { page_key: "/:product/p", device: "mobile", views: "40" },
  ],
  hmSummary: [
    {
      views: "50",
      scale: 4,
      clicks: "12",
      rage: "1",
      dead: "2",
      error: "0",
      avg_depth: 32,
      avg_fold: 11,
      active_s: 41,
      small_sample: 1,
    },
  ],
  hmDevices: [
    { device: "desktop", views: "20", mean_vw: 1366 },
    { device: "watch", views: "1" },
  ],
  hmElements: [
    {
      root: "fs:hero#0",
      el: "123",
      clicks: "10",
      views: "8",
      rage: "1",
      dead: "0",
      error: "0",
      first: "4",
      cells: { "9": "6", "10": "4" },
    },
    {
      root: "",
      el: "456",
      clicks: "2",
      views: "2",
      rage: "0",
      dead: "2",
      error: "0",
      first: "0",
      cells: {},
    },
  ],
  hmValueSummary: [
    {
      visitors: "50",
      conv_visitors: "5",
      conv_views: "6",
      orders: "6",
      revenue: 1000,
      cvr_pct: 10,
      rev_per_visitor: 20,
      small_sample: 0,
    },
  ],
  hmValue: [
    {
      root: "fs:hero#0",
      el: "123",
      clicks: "10",
      click_visitors: "8",
      conv_visitors: "4",
      orders: "4",
      revenue: 800,
      cvr_pct: 50,
      rev_per_visitor: 100,
      cvr_index: 5,
      rpv_index: 5,
      small_sample: 1,
    },
  ],
  hmValueLeaks: [
    {
      root: "",
      el: "456",
      clicks: "2",
      click_visitors: "40",
      conv_visitors: "0",
      orders: "0",
      revenue: 0,
      cvr_pct: 0,
      rev_per_visitor: 0,
      cvr_index: 0,
      rpv_index: 0,
      small_sample: 0,
      rev_gap: 577.78,
    },
  ],
  heatmapValue: {
    goal: "purchase",
    unit: "visitor",
    attribution: "associative",
    windowMinutes: 30,
    minSample: 30,
    summable: false,
    sampled: true,
    causal: false,
    currency: "BRL",
    supported: true,
  },
  hmGrid: [{ fixed: 1, xb: 3, yb: 4, clicks: "5" }],
  hmScroll: [
    { depth: 10, views: "20", reach_pct: 100 },
    { depth: 50, views: "20", reach_pct: 60 },
    { depth: 90, views: "10", reach_pct: 20 },
  ],
};

describe("parseHeatmap", () => {
  const m = parseHeatmap(payload);

  it("reads ClickHouse strings as numbers", () => {
    expect(m.views).toBe(50);
    expect(m.scale).toBe(4);
    expect(m.smallSample).toBe(true);
    expect(m.elements[0]).toMatchObject({
      key: "fs:hero#0|123",
      clicks: 10,
      cells: { "9": 6, "10": 4 },
    });
    expect(m.grid[0]).toEqual({ fixed: true, xb: 3, yb: 4, clicks: 5 });
  });

  it("sums pages over devices, busiest first, and drops unknown devices", () => {
    expect(m.pages).toEqual([
      { page: "/", views: 50 },
      { page: "/:product/p", views: 40 },
    ]);
    expect(m.devices).toEqual([{ device: "desktop", views: 20, meanVw: 1366 }]);
  });

  it("reads absent panels as empty and no views as unknown averages", () => {
    const empty = parseHeatmap({});
    expect(empty.views).toBe(0);
    expect(empty.scale).toBe(1);
    expect(empty.avgDepth).toBeNull();
    expect(empty.elements).toEqual([]);
    expect(empty.failed).toBe(false);
  });

  it("marks the model failed only when a panel the map draws from failed", () => {
    expect(parseHeatmap({ failedPanels: ["hmSummary"] }).failed).toBe(true);
    expect(parseHeatmap({ failedPanels: ["hmGrid", "hmPages"] }).failed).toBe(
      true,
    );
    expect(parseHeatmap({ failedPanels: ["hmFunnel"] }).failed).toBe(false);
    expect(parseHeatmap({ failedPanels: "hmSummary" }).failed).toBe(false);
  });

  it("keys element money by the same key the element list uses", () => {
    expect(m.value.get("fs:hero#0|123")).toMatchObject({
      clickVisitors: 8,
      convVisitors: 4,
      revenue: 800,
      rpvIndex: 5,
      smallSample: true,
    });
    expect(m.valueSummary).toMatchObject({ visitors: 50, revenue: 1000 });
    expect(m.valueLeaks[0]).toMatchObject({ key: "|456", clickVisitors: 40 });
  });

  it("carries the caveats, and assumes the unsafe reading when they are absent", () => {
    expect(m.valueModel).toMatchObject({
      unit: "visitor",
      attribution: "associative",
      summable: false,
      currency: "BRL",
      supported: true,
    });
    // A payload from before `heatmapValue` existed must not be read as "this is
    // summable, exact and causal" — the defaults are the cautious ones.
    const old = parseHeatmap({ heatmapValue: {} }).valueModel;
    expect(old).toMatchObject({
      summable: false,
      sampled: true,
      causal: false,
    });
    expect(parseHeatmap({}).valueModel).toBeNull();
  });

  it("has no baseline when the page sold nothing, rather than a zeroed one", () => {
    // All-zero would render as "this page converts nobody", which is a claim
    // about the site; absent renders as "nothing to compare against".
    expect(
      parseHeatmap({ hmValueSummary: [{ visitors: "0" }] }).valueSummary,
    ).toBeNull();
    expect(parseHeatmap({}).value.size).toBe(0);
    expect(parseHeatmap({}).valueLeaks).toEqual([]);
  });
});

describe("reachAt", () => {
  const { scroll } = parseHeatmap(payload);
  it("is the reach of the next measured depth", () => {
    expect(reachAt(scroll, 0)).toBe(1);
    expect(reachAt(scroll, 30)).toBe(0.6);
    expect(reachAt(scroll, 90)).toBe(0.2);
    expect(reachAt(scroll, 95)).toBe(0);
  });
});

describe("viewData", () => {
  const m = parseHeatmap(payload);
  it("weights by the click type and keeps the grid for 'all' only", () => {
    const all = viewData(m, {
      mode: "clicks",
      type: "all",
      ramp: "thermal",
      opacity: 0.8,
      device: "mobile",
    });
    expect(all.elements.map((e) => e.clicks)).toEqual([10, 2]);
    expect(all.grid).toHaveLength(1);
    expect(all.radius).toBe(36);
    const dead = viewData(m, {
      mode: "clicks",
      type: "dead",
      ramp: "thermal",
      opacity: 0.8,
      device: "desktop",
    });
    expect(dead.elements).toEqual([
      { root: "", el: "456", clicks: 2, cells: {} },
    ]);
    expect(dead.grid).toEqual([]);
    expect(dead.radius).toBe(28);
  });
});

describe("renderWidth", () => {
  it("snaps to the device bucket", () => {
    expect(renderWidth("mobile", 412)).toBe(390);
    expect(renderWidth("tablet", null)).toBe(820);
    expect(renderWidth("tablet", 800)).toBe(800);
    expect(renderWidth("desktop", 1500)).toBe(1536);
    expect(renderWidth("desktop", null)).toBe(1440);
  });
});

describe("siteOrigin / frameUrl", () => {
  it("accepts a bare host or URL, https only", () => {
    expect(siteOrigin("www.example.com")).toBe("https://www.example.com");
    expect(siteOrigin("https://www.example.com/path")).toBe(
      "https://www.example.com",
    );
    expect(siteOrigin("http://www.example.com")).toBeNull();
    expect(siteOrigin("")).toBeNull();
  });

  it("frames a concrete path on the site's origin in view mode", () => {
    expect(frameUrl("https://www.example.com", "/a/p?x=1")).toBe(
      "https://www.example.com/a/p?x=1&dq_view=1",
    );
    expect(frameUrl("https://www.example.com", "/:product/p")).toBeNull();
    expect(frameUrl("https://www.example.com", "//evil.example/")).toBeNull();
    expect(frameUrl("https://www.example.com", "relative")).toBeNull();
  });
});

describe("readViewMessage", () => {
  const frame = {};
  const origin = "https://www.example.com";
  const origins = ["https://example.com", origin];
  const msg = (data: unknown, o = origin, source: unknown = frame) => ({
    source,
    origin: o,
    data,
  });

  it("accepts the frame's window on any registered origin with the protocol tag", () => {
    expect(
      readViewMessage(
        msg({ dq: "hm", v: 1, t: "select", key: "a|1" }, origins[0]),
        frame,
        origins,
      ),
    ).toEqual({ t: "select", key: "a|1" });
    expect(
      readViewMessage(
        msg({ dq: "hm", v: 1, t: "ready", anchors: 3 }),
        frame,
        origins,
      ),
    ).toMatchObject({ t: "ready", anchors: 3, features: [] });
    expect(
      readViewMessage(
        msg({ dq: "hm", v: 1, t: "ready", features: ["interact", 7, null] }),
        frame,
        origins,
      ),
    ).toMatchObject({ features: ["interact"] });
    expect(
      readViewMessage(msg({ dq: "hm", v: 1, t: "leave" }), frame, origins),
    ).toEqual({ t: "leave" });
  });

  it("refuses another window, another origin, another protocol or a malformed body", () => {
    const ok = { dq: "hm", v: 1, t: "select", key: "a|1" };
    expect(readViewMessage(msg(ok, origin, {}), frame, origins)).toBeNull();
    expect(
      readViewMessage(msg(ok, "https://evil.example"), frame, origins),
    ).toBeNull();
    expect(readViewMessage(msg({ ...ok, v: 2 }), frame, origins)).toBeNull();
    expect(readViewMessage(msg({ ...ok, dq: "x" }), frame, origins)).toBeNull();
    expect(
      readViewMessage(msg({ dq: "hm", v: 1, t: "select" }), frame, origins),
    ).toBeNull();
    expect(
      readViewMessage(
        msg({ dq: "hm", v: 1, t: "placed", items: "x" }),
        frame,
        origins,
      ),
    ).toBeNull();
    expect(readViewMessage(msg(ok), null, origins)).toBeNull();
  });
});

describe("rootName / rampCss", () => {
  it("names roots for the list", () => {
    expect(rootName("fs:hero-slideshow#0")).toBe("Hero slideshow");
    expect(rootName("site/sections/Product/Shelf.tsx#1")).toBe("Shelf 2");
    expect(rootName("#footer")).toBe("#footer");
    expect(rootName("")).toBeNull();
  });

  it("is transparent when cold and red when hot", () => {
    expect(rampCss("thermal", 0)).toBe("rgba(0,40,255,0)");
    expect(rampCss("thermal", 1)).toBe("rgba(225,18,30,0.9)");
    expect(rampCss("inferno", 2, 1)).toBe("rgba(252,255,164,1)");
  });
});

describe("heatmap tab gating", () => {
  const views = [
    { view: "overview" },
    { view: "vitals" },
    { view: "heatmap" },
    { view: "quality" },
  ];

  it("offers the Heatmap tab only to a site with the heatmap module", () => {
    expect(gateViews(views, ["core", "vitals"]).map((v) => v.view)).toEqual([
      "overview",
      "vitals",
      "quality",
    ]);
    expect(gateViews(views, ["core", "heatmap"])).toEqual(views);
  });

  it("lands a view the site isn't offered on Overview", () => {
    const without = gateViews(views, ["core"]);
    expect(pickView("heatmap", without)).toBe("overview");
    expect(pickView("bogus", without)).toBe("overview");
    expect(pickView(undefined, without)).toBe("overview");
    expect(pickView("vitals", without)).toBe("vitals");
    expect(pickView("heatmap", gateViews(views, ["heatmap"]))).toBe("heatmap");
  });
});

describe("elementCtr", () => {
  const m = parseHeatmap({
    hmSummary: [{ views: "1000" }],
    hmSections: [{ root: "fs:hero#0", seen_views: "400", reach_pct: 40 }],
    hmElements: [
      { root: "fs:hero#0", el: "1", clicks: "90", views: "60" },
      { root: "", el: "2", clicks: "5", views: "5" },
    ],
  });

  it("divides by the views that SAW the element's section, not by the page", () => {
    const hero = m.elements.find((e) => e.el === "1");
    expect(hero && elementCtr(m, hero)).toEqual({ ctr: 0.15, seen: 400 });
  });

  it("falls back to page views outside any section", () => {
    const loose = m.elements.find((e) => e.el === "2");
    expect(loose && elementCtr(m, loose)).toEqual({ ctr: 0.005, seen: 1000 });
  });
});

describe("hmFunnel", () => {
  it("splits the page baseline from the element rows", () => {
    const m = parseHeatmap({
      hmFunnel: [
        {
          root: "",
          el: "0",
          visitors: "50",
          viewed: "20",
          carted: "5",
          checkout: "2",
          bought: "1",
        },
        {
          root: "fs:hero#0",
          el: "1",
          visitors: "10",
          viewed: "8",
          carted: "3",
          checkout: "1",
          bought: "1",
        },
      ],
    });
    expect(m.pageFunnel).toEqual({
      visitors: 50,
      viewed: 20,
      carted: 5,
      checkout: 2,
      bought: 1,
    });
    expect(m.funnel.get("fs:hero#0|1")?.carted).toBe(3);
    expect(m.funnel.size).toBe(1);
  });

  it("has no baseline when the panel is absent", () => {
    expect(parseHeatmap({}).pageFunnel).toBeNull();
  });
});

describe("rangeQuery", () => {
  const w = { from: "2026-10-01", to: "2026-10-07" };
  it("sends a preset as the range and a custom window as its days", () => {
    expect(rangeQuery("7d", w)).toBe("range=7d");
    expect(rangeQuery("custom", w)).toBe("from=2026-10-01&to=2026-10-07");
    expect(rangeQuery("custom", { from: w.from, to: w.from })).toBe(
      "from=2026-10-01&to=2026-10-01",
    );
  });

  it("refuses a window the read surface would refuse", () => {
    expect(rangeQuery("custom", { from: "", to: w.to })).toBeNull();
    expect(rangeQuery("custom", { from: w.to, to: w.from })).toBeNull();
    expect(
      rangeQuery("custom", { from: "2026-10-01", to: "2026-11-01" }),
    ).toBeNull();
    expect(rangeQuery("custom", { from: "2026-10-01", to: "2026-10-31" })).toBe(
      "from=2026-10-01&to=2026-10-31",
    );
  });
});
