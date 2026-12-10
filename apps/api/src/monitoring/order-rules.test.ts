import { describe, expect, it } from "bun:test";
import { ORDER_MONITOR_DEFAULT_THRESHOLDS } from "@decocms/shared/order-monitor";
import {
  dstBuckets,
  doneBuckets,
  localBucketStart,
  localDayStart,
} from "./order-lake";
import {
  baselineClose,
  buildDayView,
  BUCKETS_PER_DAY,
  DAYS_AGO,
  type DayAgo,
  type DaySeries,
  evaluateStore,
  type StoreDay,
} from "./order-rules";

const flat = (n: number) => new Array<number>(BUCKETS_PER_DAY).fill(n);

function store(
  today: Partial<DaySeries>,
  ref: Partial<DaySeries> = {},
  overrides: Partial<StoreDay> = {},
): StoreDay {
  const day = (s: Partial<DaySeries>): DaySeries => ({
    placed: s.placed ?? flat(10),
    revenue: s.revenue ?? flat(1000),
    items: s.items ?? flat(20),
    canceled: s.canceled ?? flat(0.5),
    denied: s.denied ?? flat(0.2),
    incomplete: s.incomplete ?? flat(2),
  });
  const days = Object.fromEntries(
    DAYS_AGO.map((d) => [d, d === 0 ? day(today) : day(ref)]),
  ) as Record<DayAgo, DaySeries>;
  return {
    timezone: "UTC",
    done: 48,
    now: 48,
    days,
    firstEventDaysAgo: 60,
    ...overrides,
  };
}

/** `series` with buckets [from, to) replaced by `n`. */
const withDip = (series: number[], from: number, to: number, n: number) =>
  series.map((v, i) => (i >= from && i < to ? n : v));

describe("evaluateStore", () => {
  it("is ok on a normal day", () => {
    const v = evaluateStore(store({}));
    expect(v.orders_drop.status).toBe("ok");
    expect(v.orders_drop.expected).toBe(40);
    expect(v.denied_spike.status).toBe("ok");
    expect(v.cancel_spike.status).toBe("ok");
  });

  it("alerts when checkouts start failing, scaled by today's orders", () => {
    expect(evaluateStore(store({})).checkout_failures.status).toBe("ok");
    // 2 per bucket is 8 an hour; the last hour brought 40.
    const incomplete = withDip(flat(2), 44, 48, 10);
    const v = evaluateStore(store({ incomplete }));
    expect(v.checkout_failures).toMatchObject({
      status: "alert",
      observed: 40,
      expected: 8,
      alertAt: 24,
    });
    // 20 failures in the hour: within normal on a usual day (alert at 24), an
    // alert on a day with half the orders, where 4 were expected.
    const twenty = withDip(flat(2), 44, 48, 5);
    expect(
      evaluateStore(store({ incomplete: twenty })).checkout_failures.status,
    ).toBe("ok");
    const quiet = evaluateStore(store({ placed: flat(5), incomplete: twenty }));
    expect(quiet.checkout_failures).toMatchObject({
      status: "alert",
      expected: 4,
    });
  });

  it("judges failed checkouts on a store whose reference days had none", () => {
    // A quiet store: no incomplete orders on any reference day, then 40 in an hour.
    const incomplete = withDip(flat(0), 44, 48, 10);
    const v = evaluateStore(store({ incomplete }, { incomplete: flat(0) }));
    expect(v.checkout_failures).toMatchObject({ status: "alert", expected: 0 });
  });

  it("alerts when card customers stop getting through, over the 45 minutes settled before `done`", () => {
    // A gateway outage: 12 customers paid by card, every order declined.
    const v = evaluateStore(
      store({}, {}, { cards: { tried: 12, approved: 0 } }),
    );
    expect(v.card_failures).toMatchObject({
      status: "alert",
      observed: 0,
      expected: 12,
      from: 44,
      to: 47,
    });
    // A store-wide verdict on cards says nothing of the order flow's.
    expect(v.orders_drop.status).toBe("ok");
  });

  it("warns while a card wave lets few through, and is ok on a normal window", () => {
    const at = (approved: number) =>
      evaluateStore(store({}, {}, { cards: { tried: 20, approved } }))
        .card_failures.status;
    expect(at(17)).toBe("ok");
    expect(at(6)).toBe("ok");
    expect(at(5)).toBe("warning");
    expect(at(1)).toBe("warning");
    expect(at(0)).toBe("alert");
  });

  it("doesn't judge card payments below the minimum of customers, unread, without events or across DST", () => {
    const status = (o: Partial<StoreDay>) =>
      evaluateStore(store({}, {}, o)).card_failures.status;
    expect(status({ cards: { tried: 7, approved: 0 } })).toBe("low-volume");
    expect(status({})).toBe("low-volume");
    expect(
      status({ cards: { tried: 12, approved: 0 }, firstEventDaysAgo: null }),
    ).toBe("low-volume");
    expect(
      status({ cards: { tried: 12, approved: 0 }, dstBuckets: [45] }),
    ).toBe("low-volume");
    // The window ending at 47 leaves the last settled bucket out.
    expect(
      status({ cards: { tried: 12, approved: 0 }, dstBuckets: [47] }),
    ).toBe("alert");
  });

  it("alerts on card payments at the org's own share and minimum", () => {
    const thresholds = {
      ...ORDER_MONITOR_DEFAULT_THRESHOLDS,
      card_failures: { threshold: 30, minVolume: 20 },
    };
    const v = (tried: number, approved: number) =>
      evaluateStore(store({}, {}, { cards: { tried, approved } }), thresholds)
        .card_failures.status;
    expect(v(20, 5)).toBe("alert");
    expect(v(20, 6)).toBe("ok");
    expect(v(19, 0)).toBe("low-volume");
  });

  it("judges the first hour against the evening before", () => {
    const s = store({});
    // Yesterday's last hour went dark; the reference days' eves did not.
    s.days[1].placed = withDip(flat(10), 92, 96, 0);
    const v = evaluateStore({ ...s, done: 0 });
    expect(v.orders_drop).toMatchObject({ status: "alert", from: -4, to: 0 });
  });

  it("doesn't let a launch hour inflate the hours after it", () => {
    // A 10× hour at 09:00, then a lull at 60 % of normal.
    const placed = withDip(withDip(flat(10), 36, 40, 100), 44, 48, 6);
    const v = evaluateStore(store({ placed }));
    expect(v.orders_drop.level).toBe(1);
    expect(v.orders_drop.status).toBe("ok");
  });

  it("doesn't let one promo day among the references move the baseline", () => {
    const s = store({ placed: withDip(flat(10), 44, 48, 2.5) });
    s.days[7].placed = flat(200);
    const v = evaluateStore(s);
    expect(v.orders_drop.expected).toBe(40);
    expect(v.orders_drop.status).toBe("warning");
  });

  it("doesn't judge a window a DST switch skipped or repeated", () => {
    const v = evaluateStore(
      store({ placed: withDip(flat(10), 44, 48, 0) }, {}, { dstBuckets: [45] }),
    );
    expect(v.orders_drop.status).toBe("low-volume");
    expect(v.cancel_spike.status).toBe("low-volume");
  });

  it("warns, then alerts, as the last hour's orders fall away", () => {
    const warn = evaluateStore(
      store({ placed: withDip(flat(10), 44, 48, 2.5) }),
    );
    expect(warn.orders_drop.status).toBe("warning");
    const outage = evaluateStore(
      store({ placed: withDip(flat(10), 44, 48, 0) }),
    );
    expect(outage.orders_drop.status).toBe("alert");
  });

  it("alerts at the org's own thresholds", () => {
    const thresholds = {
      ...ORDER_MONITOR_DEFAULT_THRESHOLDS,
      orders_drop: { threshold: 30, minVolume: 20 },
      denied_spike: { threshold: 30, minVolume: 10 },
    };
    // 10 of 40 expected: 25 %, a warning by default, an alert under 30 %.
    const dip = store({ placed: withDip(flat(10), 44, 48, 2.5) });
    expect(evaluateStore(dip, thresholds).orders_drop).toMatchObject({
      status: "alert",
      alertAt: 12,
    });
    // An hour expecting fewer orders than the org's minimum isn't judged.
    expect(
      evaluateStore(dip, {
        ...thresholds,
        orders_drop: { threshold: 30, minVolume: 100 },
      }).orders_drop.status,
    ).toBe("low-volume");
    // 20 denials vs 0.8 expected: alerts by default, warns at 30×.
    const wave = store({ denied: withDip(flat(0.2), 44, 48, 5) });
    expect(evaluateStore(wave).denied_spike.status).toBe("alert");
    expect(evaluateStore(wave, thresholds).denied_spike.status).toBe("warning");
    // The chart's bands are the same thresholds.
    expect(buildDayView(dip, new Date(0), thresholds).orders.alertAt[0]).toBe(
      12,
    );
  });

  it("does not judge a quiet hour", () => {
    const v = evaluateStore(store({ placed: flat(1) }, { placed: flat(1) }));
    expect(v.orders_drop.status).toBe("low-volume");
  });

  it("flags a denial wave against the baseline's denials", () => {
    const v = evaluateStore(store({ denied: withDip(flat(0.2), 44, 48, 5) }));
    // 0.2 a bucket = 0.8 expected; 20 observed.
    expect(v.denied_spike.expected).toBeCloseTo(0.8);
    expect(v.denied_spike.status).toBe("alert");
    expect(v.orders_drop.status).toBe("ok");
  });

  it("expects more cancellations after a campaign hour", () => {
    // 4× the orders at 10:00, and 4× the cancellations an hour later.
    const v = evaluateStore(
      store(
        {
          placed: withDip(flat(10), 40, 44, 40),
          canceled: withDip(flat(2), 44, 48, 8),
        },
        { canceled: flat(2) },
      ),
    );
    expect(v.cancel_spike.expected).toBe(20);
    expect(v.cancel_spike.status).toBe("ok");
  });

  it("never calls fewer than MIN_SPIKE cancellations a spike", () => {
    const v = evaluateStore(
      store({ canceled: withDip(flat(0), 44, 48, 2) }, { canceled: flat(0) }),
    );
    expect(v.cancel_spike.status).toBe("ok");
  });

  it("keeps spikes low-volume until the oldest baseline day has event history", () => {
    const wave = { canceled: withDip(flat(0.5), 44, 48, 10) };
    expect(evaluateStore(store(wave)).cancel_spike.status).toBe("alert");
    for (const firstEventDaysAgo of [null, 28]) {
      const v = evaluateStore(store(wave, {}, { firstEventDaysAgo }));
      expect(v.cancel_spike.status).toBe("low-volume");
      expect(v.denied_spike.status).toBe("low-volume");
    }
  });

  describe("event history by platform", () => {
    const wave = { canceled: withDip(flat(0.5), 44, 48, 10) };
    const thresholds = ORDER_MONITOR_DEFAULT_THRESHOLDS;
    /** A backfill that is all in, back to `oldest` days ago. */
    const loaded = (oldest: number) => ({
      pending: 0,
      total: oldest * 24,
      days: [],
      oldest,
    });
    const cancelSpike = (
      overrides: Partial<StoreDay>,
      platform: "vtex" | "shopify",
    ) =>
      evaluateStore(store(wave, {}, overrides), thresholds, platform)
        .cancel_spike.status;

    it("judges a Shopify store with no event at all once its backfill is all in", () => {
      // A store that never had a cancellation: no row in `order_events`.
      expect(
        cancelSpike(
          { firstEventDaysAgo: null, backfill: loaded(140) },
          "shopify",
        ),
      ).toBe("alert");
      // Its first event is recent: the backfill's reach still counts.
      expect(
        cancelSpike({ firstEventDaysAgo: 3, backfill: loaded(140) }, "shopify"),
      ).toBe("alert");
    });

    it("doesn't judge a Shopify store whose backfill stops short of the baseline", () => {
      for (const oldest of [0, 27, 28]) {
        expect(
          cancelSpike(
            { firstEventDaysAgo: null, backfill: loaded(oldest) },
            "shopify",
          ),
        ).toBe("low-volume");
      }
      expect(
        cancelSpike(
          { firstEventDaysAgo: null, backfill: loaded(29) },
          "shopify",
        ),
      ).toBe("alert");
    });

    it("doesn't judge a Shopify store while its backfill still loads, whatever events are in", () => {
      const loading = { pending: 12, total: 3360, days: [100], oldest: 140 };
      expect(
        cancelSpike({ firstEventDaysAgo: null, backfill: loading }, "shopify"),
      ).toBe("low-volume");
      expect(
        cancelSpike({ firstEventDaysAgo: 120, backfill: loading }, "shopify"),
      ).toBe("low-volume");
    });

    it("goes by a Shopify store's first event when no backfill was queued", () => {
      const none = { pending: 0, total: 0, days: [] };
      expect(
        cancelSpike({ firstEventDaysAgo: 60, backfill: none }, "shopify"),
      ).toBe("alert");
      expect(
        cancelSpike({ firstEventDaysAgo: null, backfill: none }, "shopify"),
      ).toBe("low-volume");
      expect(
        cancelSpike({ firstEventDaysAgo: 28, backfill: undefined }, "shopify"),
      ).toBe("low-volume");
    });

    it("keeps a VTEX store on its first event, backfill or not", () => {
      // The same loaded backfill that lets a Shopify store be judged.
      for (const firstEventDaysAgo of [null, 28]) {
        expect(
          cancelSpike({ firstEventDaysAgo, backfill: loaded(140) }, "vtex"),
        ).toBe("low-volume");
        expect(
          evaluateStore(
            store(wave, {}, { firstEventDaysAgo, backfill: loaded(140) }),
          ).cancel_spike.status,
        ).toBe("low-volume");
      }
      expect(
        cancelSpike({ firstEventDaysAgo: 60, backfill: loaded(140) }, "vtex"),
      ).toBe("alert");
      // Still loading doesn't hold a VTEX store back: its events never came from the backfill.
      expect(
        cancelSpike(
          {
            firstEventDaysAgo: 60,
            backfill: { pending: 12, total: 3360, days: [100], oldest: 140 },
          },
          "vtex",
        ),
      ).toBe("alert");
    });
  });
});

describe("doneBuckets", () => {
  it("counts buckets that ended at least 5 minutes ago, in the store's zone", () => {
    // 15:04 UTC = 12:04 in São Paulo: 11:45–12:00 ended only 4 min ago.
    expect(
      doneBuckets(new Date("2026-10-19T15:04:00Z"), "America/Sao_Paulo"),
    ).toBe(47);
    expect(
      doneBuckets(new Date("2026-10-19T15:05:00Z"), "America/Sao_Paulo"),
    ).toBe(48);
    expect(
      doneBuckets(new Date("2026-10-19T03:02:00Z"), "America/Sao_Paulo"),
    ).toBe(0);
  });
});

describe("DST", () => {
  it("finds the buckets a switch skipped or repeated today", () => {
    // New York springs forward 02:00 → 03:00 and falls back 02:00 → 01:00.
    expect(
      dstBuckets(new Date("2026-03-08T12:00:00Z"), "America/New_York"),
    ).toEqual([8, 9, 10, 11]);
    expect(
      dstBuckets(new Date("2026-11-01T15:00:00Z"), "America/New_York"),
    ).toEqual([4, 5, 6, 7]);
    expect(
      dstBuckets(new Date("2026-10-19T15:00:00Z"), "America/Sao_Paulo"),
    ).toEqual([]);
  });

  it("starts a 25-hour day at its local midnight", () => {
    expect(
      localDayStart(
        new Date("2026-11-01T15:00:00Z"),
        "America/New_York",
      ).toISOString(),
    ).toBe("2026-11-01T04:00:00.000Z");
  });

  it("agrees with localDayStart on bucket 0 across a switch", () => {
    expect(
      localBucketStart(
        new Date("2026-03-08T12:00:00Z"),
        "America/New_York",
        0,
      ).toISOString(),
    ).toBe(
      localDayStart(
        new Date("2026-03-08T12:00:00Z"),
        "America/New_York",
      ).toISOString(),
    );
  });
});

describe("buildDayView", () => {
  const at = new Date("2026-10-19T12:05:00Z");

  it("projects the rest of the day from today's level", () => {
    // Today runs at 1.5× the baseline; 48 of 96 buckets are done.
    const v = buildDayView(store({ placed: flat(15) }), at);
    expect(v.date).toBe("2026-10-19");
    expect(v.orders.today[11]).toBe(60);
    expect(v.orders.today[12]).toBeNull();
    expect(v.orders.expected[0]).toBe(60);
    expect(v.headline.projected).toBe(48 * 15 + 1.5 * 48 * 10);
    expect(v.headline.d1).toBe(960);
    expect(v.orders.warnAt[0]).toBeCloseTo(18);
    expect(v.verdicts?.orders_drop.timezone).toBe("UTC");
  });

  it("reports the sales so far beside the same time on W-1, M-1 and Y-1, and projects the close", () => {
    // Today: 1.5× the usual orders, R$ 100 a bucket so far; Y-1 never reached the lake.
    const s = store({ placed: flat(15), revenue: flat(100) });
    s.days[364] = { ...s.days[364], placed: flat(0) };
    const { forecast } = buildDayView(s, at);
    expect(forecast.soFar.today).toEqual({
      orders: 720,
      revenue: 4800,
      items: 960,
    });
    expect(forecast.soFar.w1).toEqual({
      orders: 480,
      revenue: 48000,
      items: 960,
    });
    expect(forecast.soFar.y1).toBeNull();
    expect(forecast.revenue.today[11]).toBe(400);
    expect(forecast.revenue.today[12]).toBeNull();
    expect(forecast.revenue.w1[20]).toBe(4000);
    const p = forecast.projection!;
    expect(p.close.orders).toBe(48 * 15 + 1.5 * 48 * 10);
    expect(p.orders[11]).toBe(0);
    expect(p.orders[12]).toBe(60);
    expect(p.revenue[12]).toBe(1.5 * 4 * 1000);
    expect(p.initial).toEqual({ orders: 960, revenue: 96000 });
    // Flat reference days agree, so every path lands on the projection.
    expect(p.paths.map((x) => x.daysAgo)).toEqual([1, 7, 14, 21, 28]);
    for (const x of p.paths) {
      expect(x.orders[23]).toBe(1.5 * 48 * 10);
      expect(x.orders[11]).toBe(0);
      expect(x.orders[12]).toBe(60);
    }
  });

  it("captures every order up to now, the bucket past `done` included, and prorates the reference days' bucket under way", () => {
    // 12:03: the grace keeps `done` at 47 (11:45); bucket 48 has 2 orders so far.
    const placed = flat(10).map((n, b) => (b < 48 ? n : b === 48 ? 2 : 0));
    const s = store({ placed }, {}, { done: 47, now: 723 / 15 });
    const v = buildDayView(s, at);
    expect(v.now).toBe(723 / 15);
    expect(v.forecast.soFar.today.orders).toBe(48 * 10 + 2);
    // W-1 up to 12:03: 48 whole buckets and a fifth of the one under way.
    expect(v.forecast.soFar.w1!.orders).toBeCloseTo(48 * 10 + 0.2 * 10);
    expect(v.forecast.soFar.w1!.revenue).toBeCloseTo(48 * 1000 + 0.2 * 1000);
    expect(v.forecast.orders.today[11]).toBe(40);
    expect(v.forecast.orders.today[12]).toBe(2);
    expect(v.forecast.orders.today[13]).toBeNull();
    // The alert chart and the rules still stop at `done`.
    expect(v.orders.today[11]).toBe(30);
    expect(v.orders.today[12]).toBeNull();
    expect(v.done).toBe(47);
    expect(v.verdicts.orders_drop).toMatchObject(evaluateStore(s).orders_drop);
  });

  it("counts the first minutes after midnight instead of an empty day", () => {
    // 00:08: no bucket is done yet, but 6 orders are in.
    const placed = withDip(flat(0), 0, 1, 6);
    const revenue = withDip(flat(0), 0, 1, 600);
    const items = withDip(flat(0), 0, 1, 9);
    const s = store({ placed, revenue, items }, {}, { done: 0, now: 8 / 15 });
    const v = buildDayView(s, at);
    expect(v.forecast.soFar.today).toEqual({
      orders: 6,
      revenue: 600,
      items: 9,
    });
    expect(v.forecast.soFar.w1!.orders).toBeCloseTo((8 / 15) * 10);
    expect(v.forecast.orders.today[0]).toBe(6);
    expect(v.forecast.revenue.today[0]).toBe(600);
    const p = v.forecast.projection!;
    // The rest of bucket 0 and the 95 after it, at level 1.
    expect(p.orders[0]).toBeCloseTo((4 - 8 / 15) * 10);
    expect(p.close.orders).toBeCloseTo(6 + (96 - 8 / 15) * 10);
    for (const x of p.paths)
      expect(x.orders[23]).toBeCloseTo((96 - 8 / 15) * 10);
  });

  it("closes the day at what's captured plus what's still to come after it, counting nothing twice", () => {
    const placed = flat(12).map((n, b) => (b < 48 ? n : b === 48 ? 3 : 0));
    const revenue = placed.map((n) => n * 90);
    const s = store({ placed, revenue }, {}, { done: 47, now: 723 / 15 });
    const v = buildDayView(s, at);
    const p = v.forecast.projection!;
    const rest = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    expect(p.close.orders).toBeCloseTo(
      v.forecast.soFar.today.orders + rest(p.orders),
    );
    expect(p.close.revenue).toBeCloseTo(
      v.forecast.soFar.today.revenue + rest(p.revenue),
    );
    expect(v.headline.projected).toBe(p.close.orders);
    // The sweep keeps its own cut at `done`.
    expect(baselineClose(s, evaluateStore(s))!.orders).toBeCloseTo(
      47 * 12 + 49 * evaluateStore(s).orders_drop.level * 10,
    );
  });

  it("spreads the projection between the quietest and busiest reference day", () => {
    const s = store({ placed: flat(10) });
    s.days[7] = { ...s.days[7], placed: flat(5) };
    s.days[14] = { ...s.days[14], placed: flat(20) };
    const p = buildDayView(s, at).forecast.projection!;
    // Level 1; the rest of the day is 48 buckets.
    const close = (d: number) =>
      p.paths.find((x) => x.daysAgo === d)!.orders[23];
    expect(close(7)).toBe(48 * 5);
    expect(close(14)).toBe(48 * 20);
    expect(p.close.orders).toBe(48 * 10 + 48 * 10);
  });

  it("gives the sweep the baseline close the day view shows when cut at the same bucket", () => {
    const s = store({ placed: flat(10) });
    s.days[7] = { ...s.days[7], placed: flat(5) };
    const p = buildDayView(s, at).forecast.projection!;
    expect(baselineClose(s, evaluateStore(s))).toEqual(p.close);
  });

  it("leaves a reference day the lake holds only part of out of the baseline and M-1", () => {
    // M-1 sits at the backfill's edge: a few orders of a whole day.
    const s = store({});
    s.days[28] = { ...s.days[28], placed: withDip(flat(0), 90, 96, 1) };
    const v = buildDayView(s, at);
    expect(v.forecast.soFar.m1).toBeNull();
    expect(v.forecast.projection!.paths.map((x) => x.daysAgo)).toEqual([
      1, 7, 14, 21,
    ]);
    expect(v.orders.expected[20]).toBe(40);
  });

  it("projects from the reference days the lake holds while history loads", () => {
    // Only D-1 is in; W-1..W-4 are empty, which as zeros made the median 0.
    const s = store({});
    for (const d of [7, 14, 21, 28] as const) s.days[d].placed = flat(0);
    const v = buildDayView(s, at);
    expect(v.orders.expected[20]).toBe(40);
    expect(v.headline.projected).toBe(48 * 10 + 48 * 10);
    expect(v.backfill).toBeNull();
  });

  it("leaves days still backfilling out of the baseline", () => {
    // W-1..W-4 have a stray order or two from a half-listed day.
    const s = store(
      {},
      {},
      {
        backfill: { pending: 30, total: 100, days: [7, 14, 21, 28] },
      },
    );
    for (const d of [7, 14, 21, 28] as const) s.days[d].placed = flat(1);
    const v = buildDayView(s, at);
    expect(v.orders.expected[20]).toBe(40);
    expect(v.backfill).toEqual({ pending: 30, total: 100 });
  });

  it("draws no band where the hour is too quiet to judge", () => {
    const v = buildDayView(store({ placed: flat(1) }, { placed: flat(1) }), at);
    expect(v.orders.warnAt.every((b) => b === null)).toBe(true);
  });

  it("falls back to the approximation only for reference days before the install", () => {
    const approximate = Object.fromEntries(
      DAYS_AGO.map((d) => [d, { canceled: flat(2), denied: flat(0) }]),
    );
    const v = buildDayView(
      store({}, {}, { firstEventDaysAgo: 3, approximate }),
      at,
    );
    expect(v.cancellations.approximate).toEqual({
      d1: false,
      w1: true,
      y1: true,
    });
    expect(v.cancellations.canceled.d1[0]).toBe(2); // events: 0.5 × 4
    expect(v.cancellations.canceled.w1[0]).toBe(8); // approximation: 2 × 4
    // No 28 days of history, so no spike band.
    expect(v.cancellations.canceledWarnAt[0]).toBeNull();
  });

  it("draws a Shopify store's reference days from its events once the backfill is all in", () => {
    const approximate = Object.fromEntries(
      DAYS_AGO.map((d) => [d, { canceled: flat(2), denied: flat(0) }]),
    );
    const day = store(
      {},
      {},
      {
        firstEventDaysAgo: null,
        approximate,
        backfill: { pending: 0, total: 3360, days: [], oldest: 140 },
      },
    );
    const shopify = buildDayView(day, at, undefined, "shopify");
    // Within the backfill's reach: the events, and the band the rule judges by.
    expect(shopify.cancellations.approximate).toEqual({
      d1: false,
      w1: false,
      y1: true,
    });
    expect(shopify.cancellations.canceled.w1[0]).toBe(2); // events: 0.5 × 4
    expect(shopify.cancellations.canceled.y1[0]).toBe(8); // approximation: 2 × 4
    expect(shopify.cancellations.canceledWarnAt[0]).not.toBeNull();
    expect(shopify.platform).toBe("shopify");

    // The same day for a VTEX store: no event, so every reference is approximate.
    const vtex = buildDayView(day, at);
    expect(vtex.cancellations.approximate).toEqual({
      d1: true,
      w1: true,
      y1: true,
    });
    expect(vtex.cancellations.canceledWarnAt[0]).toBeNull();
    expect(vtex.platform).toBe("vtex");
  });

  it("splits orders by channel, busiest on D-1 first, so far vs D-1 at the same time", () => {
    const channels = [
      { id: "1", name: null, today: flat(2), d1: flat(1) },
      // The app went dark at 06:00 today; D-1 was its busiest.
      {
        id: "10",
        name: "App",
        today: withDip(flat(3), 24, 96, 0),
        d1: flat(3),
      },
    ];
    const v = buildDayView(store({}, {}, { channels }), at);
    expect(v.channels.map((c) => c.id)).toEqual(["10", "1"]);
    expect(v.channels[0]).toMatchObject({
      name: "App",
      soFar: 72,
      d1SoFar: 144,
    });
    expect(v.channels[0]?.today[5]).toBe(12);
    expect(v.channels[0]?.today[6]).toBe(0);
    expect(v.channels[0]?.today[12]).toBeNull();
    expect(v.channels[1]).toMatchObject({ name: null, soFar: 96, d1SoFar: 48 });
    expect(buildDayView(store({}), at).channels).toEqual([]);
  });
});

it("buildDayView's expected matches the verdict's during an outage", () => {
  const v = buildDayView(
    store({ placed: flat(10).map((n, i) => (i >= 44 && i < 48 ? 0 : n)) }),
    new Date("2026-10-19T12:05:00Z"),
  );
  expect(v.verdicts?.orders_drop.level).toBe(1);
  expect(v.orders.expected[11]).toBe(v.verdicts?.orders_drop.expected);
});
