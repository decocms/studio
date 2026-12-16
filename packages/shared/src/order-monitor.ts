/**
 * Wire contract of the order monitor: the sweep's verdicts and the Monitor UI's
 * reads (`/api/:org/order-monitor/...`). The rules themselves live in
 * `apps/api/src/monitoring/order-rules.ts`.
 */

/** Org-scoped SSE event: a store's verdicts changed. `subject` is the store's connection id. */
export const ORDER_MONITOR_EVALUATED_EVENT = "order-monitor.store.evaluated";

export const ORDER_MONITOR_RULES = [
  "orders_drop",
  "denied_spike",
  "cancel_spike",
  "checkout_failures",
  "card_failures",
] as const;
export type OrderMonitorRule = (typeof ORDER_MONITOR_RULES)[number];
export type OrderMonitorStatus = "ok" | "warning" | "alert" | "low-volume";

/** The commerce platform a store's orders are ingested from. */
export type OrderMonitorPlatform = "vtex" | "shopify" | "wake";

/**
 * The rules a platform's stores are not judged by: what they count never
 * reaches the lake for it, so they would only ever read zero. Such a rule is
 * neither written nor alerted by the sweep, nor shown.
 */
const RULES_NOT_JUDGED: Record<
  OrderMonitorPlatform,
  readonly OrderMonitorRule[]
> = {
  vtex: [],
  // A checkout that fails creates no Shopify order, so there are no incomplete
  // orders to count. A declined payment is too rare a cancellation there to
  // judge, so the ingest writes none as a denial; an expired payment arrives
  // as a cancellation, which `cancel_spike` judges.
  // A declined card creates no Shopify order either, so a gateway outage
  // leaves no card orders to see fail.
  shopify: ["checkout_failures", "denied_spike", "card_failures"],
  // Wake's order list has no incomplete orders: a checkout that fails creates
  // none. Its declined cards are not known to cancel within minutes as VTEX's do.
  wake: ["checkout_failures", "card_failures"],
};

const RULES_JUDGED = new Map(
  Object.entries(RULES_NOT_JUDGED).map(([platform, hidden]) => [
    platform,
    ORDER_MONITOR_RULES.filter((rule) => !hidden.includes(rule)),
  ]),
);

/**
 * The rules a store of `platform` is judged by. Every rule for a store read
 * from a build that knew no platform, which was a VTEX one.
 */
export function orderMonitorRules(
  platform: OrderMonitorPlatform,
): readonly OrderMonitorRule[] {
  return RULES_JUDGED.get(platform) ?? ORDER_MONITOR_RULES;
}

/** The rules any of `platforms` is judged by, in the rules' own order: a table's columns across stores. */
export function orderMonitorRulesOfAny(
  platforms: readonly OrderMonitorPlatform[],
): OrderMonitorRule[] {
  return ORDER_MONITOR_RULES.filter((rule) =>
    platforms.some((platform) => orderMonitorRules(platform).includes(rule)),
  );
}

/** The platform by its own name, which is the same in every language. */
export function orderMonitorPlatformName(
  platform: OrderMonitorPlatform,
): string {
  switch (platform) {
    case "shopify":
      return "Shopify";
    case "wake":
      return "Wake";
    default:
      return "VTEX";
  }
}

const PLATFORM_ORDER: readonly OrderMonitorPlatform[] = [
  "vtex",
  "shopify",
  "wake",
];

/**
 * The platforms among `platforms`, each named once, VTEX first: "VTEX",
 * "Shopify", "VTEX + Shopify + Wake". A store with no platform comes from a
 * build that knew only VTEX.
 */
export function orderMonitorPlatformNames(
  platforms: readonly OrderMonitorPlatform[],
): string {
  return PLATFORM_ORDER.filter((platform) =>
    platforms.some((p) => (p ?? "vtex") === platform),
  )
    .map(orderMonitorPlatformName)
    .join(" + ");
}

/**
 * The org flag a platform's monitor waits on; a platform with none (VTEX) is
 * monitored wherever the plan includes it.
 */
export const ORDER_MONITOR_PLATFORM_FLAG = {
  shopify: "order_monitor_shopify",
  wake: "order_monitor_wake",
} as const satisfies Partial<Record<OrderMonitorPlatform, string>>;

/** `warnAt`/`alertAt` are below expected for a drop, above it for a spike. Buckets are 15 minutes of the store's local day; `from` is negative while the window reaches into the day before. */
export interface OrderMonitorVerdict {
  status: OrderMonitorStatus;
  from: number;
  to: number;
  observed: number;
  expected: number;
  warnAt: number;
  alertAt: number;
  level: number;
  timezone: string;
}

/**
 * What makes a rule alert, per org. `orders_drop`: the hour brought less than
 * `threshold` % of expected, judged once `minVolume` orders were expected.
 * The spikes (`checkout_failures` included: orders VTEX left incomplete, which
 * never reach the order flow; VTEX stores only): `threshold` times expected,
 * and at least `minVolume` in the hour. `card_failures` (VTEX stores only):
 * of the customers who paid by card in the 45 minutes judged, less than
 * `threshold` % got a card order through, judged once `minVolume` customers
 * tried.
 */
export interface OrderMonitorThreshold {
  threshold: number;
  minVolume: number;
}
export type OrderMonitorThresholds = Record<
  OrderMonitorRule,
  OrderMonitorThreshold
>;

export const ORDER_MONITOR_DEFAULT_THRESHOLDS: OrderMonitorThresholds = {
  orders_drop: { threshold: 15, minVolume: 20 },
  denied_spike: { threshold: 5, minVolume: 10 },
  cancel_spike: { threshold: 5, minVolume: 10 },
  // ponytail: from one incident (2026-12-01, a gift promo whose split packages
  // failed at creation: ~4× expected for hours); backtest once the ingest has
  // a few weeks of incomplete orders.
  checkout_failures: { threshold: 3, minVolume: 20 },
  // Backtested on one store's 7 weeks (Black Friday included): a gateway
  // outage alerted ~65 min after it began, and no other window alerted.
  // Without one, the median window lets ~85 % of card customers through.
  card_failures: { threshold: 5, minVolume: 8 },
};

export interface OrderMonitorRuleState {
  rule: OrderMonitorRule;
  status: OrderMonitorStatus;
  since: string;
  evaluatedAt: string;
  verdict: OrderMonitorVerdict;
}

export interface OrderMonitorStore {
  connectionId: string;
  title: string;
  platform: OrderMonitorPlatform;
  /** Agents that aggregate the platform connection this store's ingest is bound to. */
  agentIds: string[];
  /** The states of `orderMonitorRules(platform)`. */
  rules: OrderMonitorRuleState[];
}

/** Per clock hour of the store's local day (24 entries). Null = not happened yet. */
export interface OrderMonitorSeries {
  today: (number | null)[];
  d1: number[];
  w1: number[];
  y1: number[];
}

/** One sales channel's orders (`orders.sales_channel`), per clock hour like `OrderMonitorDay.orders`. */
export interface OrderMonitorChannel {
  id: string;
  /** The store's name for the channel; null until the ingest has written one. */
  name: string | null;
  today: (number | null)[];
  d1: number[];
  /** Orders today so far, and on D-1 up to the same time of day. */
  soFar: number;
  d1SoFar: number;
}

export interface OrderMonitorDay {
  at: string;
  timezone: string;
  platform: OrderMonitorPlatform;
  /** The local day, `YYYY-MM-DD`. */
  date: string;
  /** Fully elapsed 15-minute buckets (ingest grace included): what the rules judge. */
  done: number;
  /** Buckets of the local day up to `at`, to the minute (fractional): what `forecast` counts as captured. */
  now: number;
  orders: OrderMonitorSeries & {
    /** Baseline × today's level, for the whole day; past `done` it is the projection. */
    expected: number[];
    /** Null where the hour is too quiet to judge. */
    warnAt: (number | null)[];
    alertAt: (number | null)[];
  };
  cancellations: {
    canceled: OrderMonitorSeries;
    denied: OrderMonitorSeries;
    /** Reference days before the install's first hook event: counted by `orders.updated_at`, drawn dashed. */
    approximate: { d1: boolean; w1: boolean; y1: boolean };
    /** Null before the rules have 28 days of hook history. */
    canceledWarnAt: (number | null)[];
    canceledAlertAt: (number | null)[];
  };
  headline: {
    /** Where the day closes, as `forecast.projection.close.orders`; today up to `now` without a projection. */
    projected: number;
    d1: number;
    w1: number;
    y1: number;
  };
  /** The day's sales status: what's in so far beside the same time of day on W-1, M-1 (4 weeks back) and Y-1, and where the day is heading. */
  forecast: {
    /** The orders' currency (ISO 4217); null when the day has no orders yet. */
    currency: string | null;
    /** Orders and revenue per clock hour; today's up to `now`, the hour under way so far included. */
    orders: OrderMonitorSeries;
    revenue: OrderMonitorSeries;
    /** Today up to `now`, each reference day up to the same minute; a reference day is null when the lake has no order of it. */
    soFar: {
      today: OrderMonitorSales;
      w1: OrderMonitorSales | null;
      m1: OrderMonitorSales | null;
      y1: OrderMonitorSales | null;
    };
    /** The baseline × today's level, as `headline.projected`; null without reference days. */
    projection: OrderMonitorForecast | null;
  };
  /** Every rule's verdict; the store is judged by `orderMonitorRules(platform)` only. */
  verdicts: Record<OrderMonitorRule, OrderMonitorVerdict>;
  /** Hours of history the ingest still has queued; null once it's all in. Days not in yet are left out of the baseline. */
  backfill: { pending: number; total: number } | null;
  /** Busiest on D-1 first, so a channel keeps its place and color through the day. */
  channels: OrderMonitorChannel[];
}

export interface OrderMonitorSales {
  orders: number;
  /** In the store's currency. */
  revenue: number;
  items: number;
}

/** What the rest of a store's day should bring. */
export interface OrderMonitorForecast {
  /** Per clock hour, what is still to come of it after `now`; 0 for hours gone. */
  orders: number[];
  revenue: number[];
  /** Where the day closes: so far plus the rest. */
  close: { orders: number; revenue: number };
  /** The projection before the day's first order: the baseline's whole day. */
  initial: { orders: number; revenue: number };
  /**
   * How far the rest could go: what each reference day (`daysAgo`) brought
   * from `now` up to each clock hour's end, at today's level. Cumulative,
   * unlike `orders`; 0 for hours gone. The UI draws its quantiles as bands,
   * after adding stores up day by day.
   */
  paths: { daysAgo: number; orders: number[]; revenue: number[] }[];
}

/** The org's sites' traffic (Deco Analytics, read from the data lake), per clock hour of the local day. */
export interface SiteTrafficDay {
  /** Unique visitors in each hour. */
  visitors: OrderMonitorSeries;
  pageviews: OrderMonitorSeries;
  /** Purchases the sites reported to the collector. */
  conversions: OrderMonitorSeries;
  /** Today so far, and each reference day up to the same hour. Visitors are
   *  the day's uniques, not the hours summed. */
  headline: {
    visitors: { today: number; d1: number; w1: number; y1: number };
    pageviews: { today: number; d1: number; w1: number; y1: number };
    conversions: { today: number; d1: number; w1: number; y1: number };
  } /** Today's purchases and their revenue per clock hour, by the device the sites saw them on. */;
  devices: { id: string; conversions: number[]; revenue: number[] }[];
}

export interface OrderMonitorPush {
  /** First bucket of the local day (15 minutes) the commits fall in. */
  bucket: number;
  /** Committer date of the earliest commit in the bucket. */
  time: string;
  commits: { sha: string; message: string; author: string }[];
}

export interface OrderMonitorPushes {
  repos: {
    repositoryId: string;
    name: string;
    markers: OrderMonitorPush[];
  }[];
}

/** What an `order_incident` notification carries (`notifications.data.incident`). */
export interface OrderIncidentNotice {
  connectionId: string;
  store: string;
  rule: OrderMonitorRule;
  /** `ok` = recovered. */
  status: OrderMonitorStatus;
  observed: number;
  expected: number;
  since: string;
  /** The store's zone, to render `since` in local time. */
  timezone: string;
  /** The chart instant the notice links to (`?at=`). */
  at: string;
}

/** The org Monitoring page's Stores tab, opened on one store at one instant. */
export function orderMonitorChartPath(
  orgSlug: string,
  connectionId: string,
  at: string,
): string {
  const search = new URLSearchParams({
    tab: "stores",
    store: connectionId,
    at,
  });
  return `/${encodeURIComponent(orgSlug)}/settings/monitor?${search}`;
}
