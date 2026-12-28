/**
 * Order-flow rules, pure. Each one compares the last 60 minutes of a store's
 * 15-minute buckets with a baseline: the median of D-1 and W-1..W-4, those of
 * them the lake fully holds.
 *
 * `orders_drop`'s thresholds are the vtex-monitoring worker's old alerts.ts,
 * calibrated on 28 days of one tenant with a mean baseline and a whole-day
 * level: 0 false alerts, ~1 warning a week, a full outage warns in ~45 min and
 * alerts in ~60 min. The median and the weighted level only resist outliers
 * better; the backtest re-checks them. The spike thresholds are not calibrated yet.
 */

import {
  ORDER_MONITOR_DEFAULT_THRESHOLDS,
  type OrderMonitorThresholds,
} from "@decocms/shared/order-monitor";
import type {
  OrderMonitorDay,
  OrderMonitorForecast,
  OrderMonitorPlatform,
  OrderMonitorRule as Rule,
  OrderMonitorSales,
  OrderMonitorSeries,
  OrderMonitorStatus as Status,
  OrderMonitorVerdict,
} from "@decocms/shared/order-monitor";

export { ORDER_MONITOR_RULES as RULES } from "@decocms/shared/order-monitor";
export type { Rule, Status };

const WINDOW = 4; // 15-minute buckets = last 60 minutes
export const BUCKETS_PER_DAY = 96;
const WARN_BELOW = 0.3; // warning when the hour brings < 30% of expected
const MIN_LEVEL_BASE = 30; // orders the reference days need before today's level is trusted
// What alerts is the org's (`ORDER_MONITOR_DEFAULT_THRESHOLDS` until it sets
// its own); the warning band is only drawn, so it stays fixed.
const SPIKE_WARN_TIMES = 3;
/** `card_failures` warns while under this share of card customers get through. */
const CARD_WARN_BELOW = 0.3;

/**
 * `card_failures` judges card orders created over CARD_WINDOW buckets that
 * ended CARD_SETTLE buckets before `done`: a declined card cancels its order
 * within minutes, so an order needs that long before it counts as through.
 */
export const CARD_WINDOW = 3;
export const CARD_SETTLE = 1;
/** A card order canceled this soon after its creation was declined, not canceled later. */
export const CARD_DECLINE_MIN = 15;

/** Days back from the evaluated day. D-1 and W-1..W-4 are the baseline; Y-1 is shown, never judged. */
const BASELINE_DAYS = [1, 7, 14, 21, 28] as const;
// The day before each judged day: a window in the first hour reaches back into it.
export const DAYS_AGO = [0, 1, 2, 7, 8, 14, 15, 21, 22, 28, 29, 364] as const;
export type DayAgo = (typeof DAYS_AGO)[number];

/** Per 15-minute bucket of one local day. */
export interface DaySeries {
  placed: number[];
  /** What the placed orders total, in the store's currency, and their items. Only the sales status reads them. */
  revenue: number[];
  items: number[];
  canceled: number[];
  denied: number[];
  /** Orders VTEX left incomplete (`source_status = ''`), by creation: checkouts that failed at creation or never finished. Never in `placed`. */
  incomplete: number[];
}

export interface StoreDay {
  timezone: string;
  /** The orders' currency; null when the day has none. */
  currency?: string | null;
  /** Fully elapsed buckets of day 0 (ingest grace included): what the rules judge. */
  done: number;
  /** Buckets of day 0 up to the read's instant, to the minute (`done` plus the grace and the bucket under way): what the sales status counts. */
  now: number;
  days: Record<DayAgo, DaySeries>;
  /** Buckets of day 0 a DST switch skipped or repeated; a window over them isn't judged. */
  dstBuckets?: number[];
  /** Local day of the store's first `order_events` row, in days before day 0; null when there is none. */
  firstEventDaysAgo: number | null;
  /** Chart only: cancellations by `orders.updated_at`, for reference days before the first event. */
  approximate?: Partial<Record<DayAgo, Pick<DaySeries, "canceled" | "denied">>>;
  /** The install's history backfill: hours still queued, of all it queued, the days (back from day 0) those hours fall on, and the oldest day it queued, absent when it queued none. */
  backfill?: {
    pending: number;
    total: number;
    days: number[];
    oldest?: number;
  };
  /**
   * Customers who placed a card order in `card_failures`' window, and those
   * with one not canceled within CARD_DECLINE_MIN; absent when not read.
   */
  cards?: { tried: number; approved: number };
  /** Chart only: orders placed per sales channel on day 0 and D-1. */
  channels?: {
    id: string;
    name: string | null;
    today: number[];
    d1: number[];
  }[];
}

/** `from`/`to` are bucket indexes of day 0, `to` exclusive; `from` is negative while the window reaches into the day before. */
export type Verdict = Omit<OrderMonitorVerdict, "timezone">;

const sum = (a: number[], from = 0, to = a.length) =>
  a.slice(Math.max(0, from), to).reduce((s, v) => s + v, 0);

/** `a` over [from, to), `to` whole: a `from` inside a bucket takes the share of it still to come. */
const sumFrom = (a: number[], from: number, to: number) => {
  if (from >= to) return 0;
  const b = Math.floor(from);
  return (b + 1 - from) * (a[b] ?? 0) + sum(a, b + 1, to);
};

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** The baseline over [from, to): the median of the reference days, so one promo or holiday among them doesn't move it. */
const baseSum = (refs: number[][], from: number, to: number) =>
  median(refs.map((r) => sum(r, from, to)));

type Kind = keyof DaySeries;

/** Day `d`'s buckets with the previous day's last hour in front: index i is bucket i - WINDOW. */
const withEve = (
  day: StoreDay,
  d: 0 | (typeof BASELINE_DAYS)[number],
  kind: Kind,
) => [
  ...day.days[(d + 1) as DayAgo][kind].slice(-WINDOW),
  ...day.days[d][kind],
];

/** A reference day under this share of the others' median is one the lake holds only part of. */
const PARTIAL_DAY = 0.2;

/**
 * The reference days the lake holds: not still backfilling, and with orders.
 * A day without a single order is one the ingest never saw, and as a zero it
 * would drag the median down to nothing. A day the backfill's edge cut short
 * is as wrong, and as M-1 it reads as +700%.
 */
const referenceDays = (day: StoreDay) => {
  const seen = BASELINE_DAYS.filter(
    (d) => !day.backfill?.days.includes(d) && sum(day.days[d].placed) > 0,
  );
  const totals = new Map(seen.map((d) => [d, sum(day.days[d].placed)]));
  return seen.filter(
    (d) =>
      totals.get(d)! >=
      PARTIAL_DAY *
        median(seen.filter((o) => o !== d).map((o) => totals.get(o)!)),
  );
};

function series(day: StoreDay, kind: Kind) {
  return {
    today: withEve(day, 0, kind),
    refs: referenceDays(day).map((d) => withEve(day, d, kind)),
  };
}

/**
 * How today is running vs the baseline before `from`: the median of the
 * hourly ratios, weighted by the baseline's volume, so a launch or live-sale
 * hour doesn't inflate what the hours after it are expected to bring.
 */
function level(today: number[], refs: number[][], from: number): number {
  const hours: { base: number; today: number }[] = [];
  for (let to = from; to > 0; to -= WINDOW) {
    const a = Math.max(0, to - WINDOW);
    hours.push({ base: baseSum(refs, a, to), today: sum(today, a, to) });
  }
  const total = hours.reduce((s, h) => s + h.base, 0);
  if (total < MIN_LEVEL_BASE) return 1;
  const ranked = hours
    .filter((h) => h.base > 0)
    .sort((x, y) => x.today / x.base - y.today / y.base);
  let acc = 0;
  for (const h of ranked) {
    acc += h.base;
    if (acc >= total / 2) return Math.min(2, Math.max(0.5, h.today / h.base));
  }
  return 1;
}

/**
 * Orders over [from - WINDOW, to) vs the baseline's: cancellations and denials
 * trail the orders they belong to by up to an hour, so a campaign hour raises
 * what the next one may cancel. `fallback` when the baseline is too thin.
 */
function recentLevel(
  today: number[],
  refs: number[][],
  from: number,
  to: number,
  fallback: number,
): number {
  const base = baseSum(refs, from - WINDOW, to);
  return base >= MIN_LEVEL_BASE
    ? sum(today, from - WINDOW, to) / base
    : fallback;
}

function spike(
  observed: number,
  expected: number,
  window: { from: number; to: number; level: number },
  judged: boolean,
  { threshold, minVolume }: { threshold: number; minVolume: number },
): Verdict {
  const warnAt = Math.max(minVolume, SPIKE_WARN_TIMES * expected);
  const alertAt = Math.max(minVolume, threshold * expected);
  const status: Status = !judged
    ? "low-volume"
    : observed >= alertAt
      ? "alert"
      : observed >= warnAt
        ? "warning"
        : "ok";
  return { status, ...window, observed, expected, warnAt, alertAt };
}

/**
 * The local day a store's `order_events` go back to, in days before day 0;
 * null when it has none to count by yet.
 *
 * VTEX's start at the install, since its backfill writes only `orders`: the
 * day of its first event. Shopify's and Wake's backfills write the
 * cancellations (and Shopify's expiries) of the history they load, so once all
 * of it is in, its oldest day is where the events start, even for a store that
 * never had one. While it still loads, the events of the days it reaches are
 * partial, and none count.
 */
function eventHistoryDaysAgo(
  day: StoreDay,
  platform: OrderMonitorPlatform,
): number | null {
  const oldest = day.backfill?.oldest;
  if (platform === "vtex" || !day.backfill || oldest === undefined) {
    return day.firstEventDaysAgo;
  }
  if (day.backfill.pending > 0) return null;
  return Math.max(oldest, day.firstEventDaysAgo ?? oldest);
}

// Cancellations count by when they happened: until the events cover the
// oldest baseline day in full, a spike can't be judged.
function hasEventHistory(day: StoreDay, platform: OrderMonitorPlatform) {
  const start = eventHistoryDaysAgo(day, platform);
  return start !== null && start > BASELINE_DAYS[BASELINE_DAYS.length - 1]!;
}

/** Every rule's verdict for one store, over the hour that ended at `day.done`. */
export function evaluateStore(
  day: StoreDay,
  thresholds: OrderMonitorThresholds = ORDER_MONITOR_DEFAULT_THRESHOLDS,
  platform: OrderMonitorPlatform = "vtex",
): Record<Rule, Verdict> {
  const placed = series(day, "placed");
  // Indexes into the series with the eve in front.
  const to = day.done + WINDOW;
  const from = to - WINDOW;
  const lv = level(placed.today, placed.refs, from);
  const window = { from: from - WINDOW, to: to - WINDOW, level: lv };
  const dst = (day.dstBuckets ?? []).some(
    (b) => b >= window.from && b < window.to,
  );

  const expected = lv * baseSum(placed.refs, from, to);
  const observed = sum(placed.today, from, to);
  const warnAt = WARN_BELOW * expected;
  const alertAt = (thresholds.orders_drop.threshold / 100) * expected;
  const drop: Verdict = {
    status:
      dst || expected < thresholds.orders_drop.minVolume
        ? "low-volume"
        : observed < alertAt
          ? "alert"
          : observed < warnAt
            ? "warning"
            : "ok",
    ...window,
    observed,
    expected,
    warnAt,
    alertAt,
  };

  const recent = recentLevel(placed.today, placed.refs, from, to, lv);
  const judged = !dst && hasEventHistory(day, platform);
  const rate = (kind: "canceled" | "denied", rule: Rule) => {
    const s = series(day, kind);
    return spike(
      sum(s.today, from, to),
      recent * baseSum(s.refs, from, to),
      window,
      judged,
      thresholds[rule],
    );
  };
  const cardWindow = {
    from: day.done - CARD_SETTLE - CARD_WINDOW,
    to: day.done - CARD_SETTLE,
    level: 1,
  };
  const cards = day.cards ?? { tried: 0, approved: 0 };
  const cardAlertAt = (thresholds.card_failures.threshold / 100) * cards.tried;
  const cardWarnAt = Math.max(cardAlertAt, CARD_WARN_BELOW * cards.tried);
  // A decline is only seen through its cancellation event.
  const cardsJudged =
    day.cards !== undefined &&
    day.firstEventDaysAgo !== null &&
    cards.tried >= thresholds.card_failures.minVolume &&
    !(day.dstBuckets ?? []).some(
      (b) => b >= cardWindow.from && b < cardWindow.to,
    );
  const cardFailures: Verdict = {
    status: !cardsJudged
      ? "low-volume"
      : cards.approved < cardAlertAt
        ? "alert"
        : cards.approved < cardWarnAt
          ? "warning"
          : "ok",
    ...cardWindow,
    observed: cards.approved,
    expected: cards.tried,
    warnAt: cardWarnAt,
    alertAt: cardAlertAt,
  };
  // Incomplete orders come from the ingest's listing, not the hook, so they
  // need no event history: the reference days the orders have are theirs too.
  const failures = series(day, "incomplete");
  return {
    orders_drop: drop,
    denied_spike: rate("denied", "denied_spike"),
    cancel_spike: rate("canceled", "cancel_spike"),
    checkout_failures: spike(
      sum(failures.today, from, to),
      recent * baseSum(failures.refs, from, to),
      window,
      !dst && failures.refs.length > 0,
      thresholds.checkout_failures,
    ),
    card_failures: cardFailures,
  };
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourly = (a: number[], h: number) => sum(a, h * 4, h * 4 + 4);

type Measure = "placed" | "revenue";

/** Day 0 before bucket position `cut`: the lake holds no order from the read's instant on, so the bucket under way counts whole. */
const capturedTo = (a: number[], cut: number) => sum(a, 0, Math.ceil(cut));

/**
 * The day's projection from bucket position `from` on (`now` for the day
 * view, `done` for the sweep): the monitor's baseline scaled by today's level,
 * per clock hour still to come, its close (what's in before `from` plus the
 * rest), and the baseline's own whole day, which is what the day was projected
 * at before its first order.
 */
function projection(
  day: StoreDay,
  lv: number,
  from: number,
): OrderMonitorForecast | null {
  const refs = {
    placed: series(day, "placed").refs,
    revenue: series(day, "revenue").refs,
  };
  if (refs.placed.length === 0) return null;
  // ponytail: revenue rides the orders' level, so a day with a bigger ticket
  // shows it only in what's already in; give revenue its own level if that misleads.
  const ahead = (m: Measure, a: number, b: number) =>
    lv * median(refs[m].map((r) => sumFrom(r, a + WINDOW, b + WINDOW)));
  const rest = (m: Measure) =>
    HOURS.map((h) => ahead(m, Math.max(from, h * 4), h * 4 + 4));
  const close = (m: Measure) =>
    capturedTo(day.days[0][m], from) + ahead(m, from, BUCKETS_PER_DAY);
  const initial = (m: Measure) =>
    baseSum(refs[m], WINDOW, BUCKETS_PER_DAY + WINDOW);
  // The cloud around it: what each reference day brought from now on, at
  // today's level, summed up to the end of each hour.
  const path = (r: number[]) =>
    HOURS.map(
      (h) => lv * sumFrom(r, from + WINDOW, Math.max(from, h * 4 + 4) + WINDOW),
    );
  return {
    orders: rest("placed"),
    revenue: rest("revenue"),
    close: { orders: close("placed"), revenue: close("revenue") },
    initial: { orders: initial("placed"), revenue: initial("revenue") },
    paths: referenceDays(day).map((daysAgo, i) => ({
      daysAgo,
      orders: path(refs.placed[i]!),
      revenue: path(refs.revenue[i]!),
    })),
  };
}

/** The baseline projection's close from `done` on, beside the sweep's so far; null without reference days. */
export function baselineClose(
  day: StoreDay,
  verdicts: Record<Rule, Verdict>,
): { orders: number; revenue: number } | null {
  const close = projection(day, verdicts.orders_drop.level, day.done)?.close;
  return close ? { orders: close.orders, revenue: close.revenue } : null;
}

/**
 * Day 0 up to `now`, and day `d` up to the same minute; null when the lake has
 * no order of `d`. Today's bucket under way holds only what came in before
 * `now`, so a reference day's counts for the share of it gone.
 */
function salesSoFar(day: StoreDay, d: DayAgo): OrderMonitorSales | null {
  const s = day.days[d];
  const partial =
    (BASELINE_DAYS as readonly number[]).includes(d) &&
    !referenceDays(day).includes(d as (typeof BASELINE_DAYS)[number]);
  if (
    d !== 0 &&
    (sum(s.placed) === 0 || day.backfill?.days.includes(d) || partial)
  ) {
    return null;
  }
  const upTo = (a: number[]) =>
    d === 0
      ? capturedTo(a, day.now)
      : sum(a, 0, Math.floor(day.now)) +
        (day.now % 1) * (a[Math.floor(day.now)] ?? 0);
  return {
    orders: upTo(s.placed),
    revenue: upTo(s.revenue),
    items: upTo(s.items),
  };
}

/**
 * The Monitor chart's view of one store day, per clock hour. Expected is the
 * baseline scaled by the verdict's level; past `done` it is the day's
 * projection. Thresholds mirror the rules', per hour instead of per window.
 */
export function buildDayView(
  day: StoreDay,
  at: Date,
  thresholds: OrderMonitorThresholds = ORDER_MONITOR_DEFAULT_THRESHOLDS,
  platform: OrderMonitorPlatform = "vtex",
): OrderMonitorDay {
  const today = day.days[0];
  const placed = series(day, "placed");
  const canceled = series(day, "canceled");
  const verdicts = evaluateStore(day, thresholds, platform);
  // The level the verdict used: the hours before its window, so an outage
  // hour doesn't pull the expected line down with it.
  const lv = verdicts.orders_drop.level;
  const hasHistory = hasEventHistory(day, platform);
  const eventsFrom = eventHistoryDaysAgo(day, platform);
  // Hour h in the series with the eve in front.
  const span = (h: number) => [h * 4 + WINDOW, h * 4 + 4 + WINDOW] as const;
  const baseHour = (refs: number[][], h: number) => baseSum(refs, ...span(h));

  const soFar = (a: number[], h: number) =>
    h * 4 < day.done ? sum(a, h * 4, Math.min(h * 4 + 4, day.done)) : null;
  // A reference day before the events start has none; the chart falls back
  // to the approximation, the rules never do.
  const preInstall = (d: DayAgo) => eventsFrom === null || d > eventsFrom;
  const cancels = (d: DayAgo, kind: "canceled" | "denied") =>
    (preInstall(d) ? day.approximate?.[d]?.[kind] : undefined) ??
    day.days[d][kind];
  // The sales status counts up to `now`, the hour under way so far included.
  const captured = (a: number[], h: number) =>
    h * 4 < day.now
      ? sum(a, h * 4, Math.min(h * 4 + 4, Math.ceil(day.now)))
      : null;
  const hourSeries = (
    pick: (d: DayAgo) => number[],
    cut = soFar,
  ): OrderMonitorSeries => ({
    today: HOURS.map((h) => cut(pick(0), h)),
    d1: HOURS.map((h) => hourly(pick(1), h)),
    w1: HOURS.map((h) => hourly(pick(7), h)),
    y1: HOURS.map((h) => hourly(pick(364), h)),
  });
  const sales = projection(day, lv, day.now);

  const expected = HOURS.map((h) => lv * baseHour(placed.refs, h));
  const judged = (e: number, share: number) =>
    e < thresholds.orders_drop.minVolume ? null : share * e;
  // Elapsed hours scale by the orders around them, as the rule does.
  const cancelLevel = HOURS.map((h) =>
    h * 4 + 4 <= day.done
      ? recentLevel(placed.today, placed.refs, ...span(h), lv)
      : lv,
  );
  const cancelBand = (times: number) =>
    HOURS.map((h) =>
      hasHistory
        ? Math.max(
            thresholds.cancel_spike.minVolume,
            times * cancelLevel[h]! * baseHour(canceled.refs, h),
          )
        : null,
    );
  const withZone = (v: Verdict): OrderMonitorVerdict => ({
    ...v,
    timezone: day.timezone,
  });

  return {
    at: at.toISOString(),
    timezone: day.timezone,
    platform,
    // en-CA formats as YYYY-MM-DD.
    date: at.toLocaleDateString("en-CA", { timeZone: day.timezone }),
    done: day.done,
    now: day.now,
    orders: {
      ...hourSeries((d) => day.days[d].placed),
      expected,
      warnAt: expected.map((e) => judged(e, WARN_BELOW)),
      alertAt: expected.map((e) =>
        judged(e, thresholds.orders_drop.threshold / 100),
      ),
    },
    cancellations: {
      canceled: hourSeries((d) => cancels(d, "canceled")),
      denied: hourSeries((d) => cancels(d, "denied")),
      approximate: {
        d1: preInstall(1) && !!day.approximate?.[1],
        w1: preInstall(7) && !!day.approximate?.[7],
        y1: preInstall(364) && !!day.approximate?.[364],
      },
      canceledWarnAt: cancelBand(SPIKE_WARN_TIMES),
      canceledAlertAt: cancelBand(thresholds.cancel_spike.threshold),
    },
    headline: {
      projected: sales?.close.orders ?? capturedTo(today.placed, day.now),
      d1: sum(day.days[1].placed),
      w1: sum(day.days[7].placed),
      y1: sum(day.days[364].placed),
    },
    forecast: {
      currency: day.currency ?? null,
      orders: hourSeries((d) => day.days[d].placed, captured),
      revenue: hourSeries((d) => day.days[d].revenue, captured),
      soFar: {
        today: salesSoFar(day, 0)!,
        w1: salesSoFar(day, 7),
        m1: salesSoFar(day, 28),
        y1: salesSoFar(day, 364),
      },
      projection: sales,
    },
    verdicts: {
      orders_drop: withZone(verdicts.orders_drop),
      denied_spike: withZone(verdicts.denied_spike),
      cancel_spike: withZone(verdicts.cancel_spike),
      checkout_failures: withZone(verdicts.checkout_failures),
      card_failures: withZone(verdicts.card_failures),
    },
    backfill:
      day.backfill && day.backfill.pending > 0
        ? { pending: day.backfill.pending, total: day.backfill.total }
        : null,
    channels: [...(day.channels ?? [])]
      .sort((a, b) => sum(b.d1) - sum(a.d1) || a.id.localeCompare(b.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        today: HOURS.map((h) => soFar(c.today, h)),
        d1: HOURS.map((h) => hourly(c.d1, h)),
        soFar: sum(c.today, 0, day.done),
        d1SoFar: sum(c.d1, 0, day.done),
      })),
  };
}
