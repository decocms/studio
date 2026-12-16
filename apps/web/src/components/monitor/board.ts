/**
 * What the Monitor page reads, at org or project scope: the business pulse
 * (KPIs), the stores the order monitor watches (the day chart with each push
 * marked on it), what was deployed and what it did, the signals that need a
 * person, the projects side by side, experiments, and the sources feeding
 * the data lake. Sample and live builds fill the same shape, so a section
 * changes source, never component.
 */

import {
  type OrderMonitorChannel,
  type OrderMonitorDay,
  type OrderMonitorPlatform,
  orderMonitorPlatformNames,
  type OrderMonitorStatus,
  type OrderMonitorStore,
  type SiteTrafficDay,
} from "@decocms/shared/order-monitor";

export type MonitorStatus = OrderMonitorStatus;

/** Where a number comes from, and what must be connected for it to exist. */
export type SourceId = "orders" | "site" | "deploys" | "analytics" | "search";

export type KpiId =
  | "orders"
  | "conversion"
  | "audience"
  | "pageviews"
  | "latency"
  | "errors"
  | "cancellations";

/** What today is compared with: yesterday, a week ago, a year ago. */
export type Comparison = "d1" | "w1" | "y1";
/** One 5-minute bucket of the local day, and the same bucket on each reference day. */
export interface MetricPoint {
  /** Bucket index, 0 = 00:00 to 00:05. */
  bucket: number;
  value: number | null;
  d1: number | null;
  w1: number | null;
  y1: number | null;
  /** The order monitor's warning and alert levels for this bucket, when it judges it. */
  band?: [number, number] | null;
}

export interface Kpi {
  id: KpiId;
  source: SourceId;
  /** Null when its source isn't connected. Orders: projected for the day. */
  value: number | null;
  /** The same figure on each reference day. */
  references: Record<Comparison, number | null>;
  /** Orders so far, next to the projection. */
  soFar?: number;
  /** Share of the stores' order history in the lake, 0..1; absent once all of it is. */
  historyLoaded?: number;
  /** The day in 5-minute buckets, up to now; null while it loads. */
  points: MetricPoint[] | null;
  /**
   * The rest of the day, after `points`: `value` is what is projected for
   * each bucket, the references are those days' same buckets.
   */
  projection?: MetricPoint[];
  /** A target the metric should stay under, drawn as a threshold. */
  threshold?: number;
}

export interface MonitoredStore {
  store: OrderMonitorStore;
  /** The store's day on screen, once read. */
  day?: OrderMonitorDay;
}

export interface UnreadStore {
  store: OrderMonitorStore;
  /** Why its day couldn't be read. */
  message: string;
}

/**
 * Splits stores by whether their day is missing because its read failed. Such a
 * store leaves the totals and gets its own notice, so one broken store never
 * blanks the others; one still loading stays readable. A failed refresh keeps
 * the day already read, unless midnight passed: that day isn't today's anymore.
 */
export function splitUnreadStores(
  stores: readonly OrderMonitorStore[],
  reads: readonly (
    | {
        error: Error | null;
        data?: Pick<OrderMonitorDay, "date" | "timezone">;
      }
    | undefined
  )[],
  /** The instant "today" is read at; null on a past day, which doesn't move. */
  now: Date | null,
): { readable: OrderMonitorStore[]; unread: UnreadStore[] } {
  const readable: OrderMonitorStore[] = [];
  const unread: UnreadStore[] = [];
  stores.forEach((store, i) => {
    const { error, data } = reads[i] ?? {};
    const kept =
      data &&
      (!now ||
        data.date ===
          now.toLocaleDateString("en-CA", { timeZone: data.timezone }));
    if (error && !kept) unread.push({ store, message: error.message });
    else readable.push(store);
  });
  return { readable, unread };
}

export type ImpactMetric = "orders" | "errors" | "latency";
export interface Impact {
  metric: ImpactMetric;
  /** Relative change, the hour after vs the hour before. */
  change: number;
}

export type DeployVerdict =
  | "regression"
  | "improvement"
  | "neutral"
  | "settling"
  /** Nothing to measure it against: no store behind it, or not on the day shown. */
  | "unmeasured";

/** A deploy ships a version; a rollout moves traffic between versions. */
export type ChangeKind = "deploy" | "rollout";

export interface Deploy {
  id: string;
  kind: ChangeKind;
  /** Null for a repository no project works in. */
  projectId: string | null;
  projectTitle: string;
  at: string;
  message: string;
  author: string;
  impact: Impact[];
  verdict: DeployVerdict;
  task: { keySeq: number } | null;
  /** Orders per 5 minutes from an hour before to an hour after. */
  around: number[] | null;
  /** When a settling deploy's hour after is in, when that isn't an hour after `at`. */
  settlesAt?: string;
}

export type Signal =
  | {
      /** An open alert: it stays until someone acks it. */
      kind: "alert";
      id: string;
      severity: "alert";
      since: string;
      projectId: string | null;
      /** The store it is about, when it is about one of the monitored stores. */
      storeId: string | null;
      title: string;
      /** Where to look when it isn't one of the stores: a Studio path. */
      link: string | null;
    }
  | {
      kind: "deploy";
      id: string;
      severity: "alert" | "warning";
      since: string;
      projectId: string;
      projectTitle: string;
      deployId: string;
      message: string;
      metric: ImpactMetric;
      change: number;
      task: { keySeq: number } | null;
    }
  | {
      kind: "experiment";
      id: string;
      severity: "ready";
      since: string;
      projectId: string;
      title: string;
      probability: number;
      participants: number;
    }
  | {
      kind: "source";
      id: string;
      severity: "warning";
      since: string;
      projectId: string | null;
      title: string;
      minutes: number;
    };

export type SignalSeverity = Signal["severity"];

export interface ProjectRow {
  id: string;
  title: string;
  status: MonitorStatus;
  orders: number | null;
  ordersPrevious: number | null;
  ordersSeries: (number | null)[] | null;
  conversion: number | null;
  errorRate: number | null;
  lastDeploy: { at: string; message: string } | null;
  signals: number;
}

export type ExperimentState = "ready" | "running" | "low-traffic";

export interface ExperimentRow {
  id: string;
  projectId: string;
  title: string;
  state: ExperimentState;
  participants: number;
  sampleSize: number;
  /** 0..1, chance the variant beats control. */
  probability: number;
  /** Relative conversion lift of the variant. */
  lift: number;
}

export type SourceState = "live" | "partial" | "off";

/**
 * The orders source's state. `storesConfirmed` is false while the store list is
 * still loading or came back an error — then an empty list is NOT authoritative,
 * so a VTEX connection whose ingest store simply wasn't fetched is not mistaken
 * for one that was never installed. Fail open to "live" in that case rather than
 * nag a connected store to reconnect; only a confirmed-empty read is "partial".
 */
export function ordersSourceState(
  storeCount: number,
  vtexCount: number,
  storesConfirmed: boolean,
): SourceState {
  if (storeCount > 0) return "live";
  if (vtexCount === 0) return "off";
  return storesConfirmed ? "partial" : "live";
}

/** The platforms the Monitor can connect a store through, each with its own line. */
const PLATFORMS: readonly OrderMonitorPlatform[] = ["vtex", "shopify"];

/**
 * The platforms behind the orders source: the monitored stores', else, while
 * there is none, the store connections'. A Shopify or Wake connection counts
 * only with the org's monitor of that platform on. With nothing to go by, the
 * source is whatever can be connected here: VTEX, and Shopify too with its
 * monitor on. Wake has no connect line yet, so it never stands in for nothing.
 */
export function ordersPlatforms(
  stores: readonly OrderMonitorPlatform[],
  connections: Record<OrderMonitorPlatform, number>,
  shopifyMonitor: boolean,
  wakeMonitor = false,
): OrderMonitorPlatform[] {
  const monitored = { vtex: true, shopify: shopifyMonitor, wake: wakeMonitor };
  const platforms = (["vtex", "shopify", "wake"] as const).filter((platform) =>
    stores.length > 0
      ? stores.some((s) => (s ?? "vtex") === platform)
      : connections[platform] > 0 && monitored[platform],
  );
  if (platforms.length > 0) return platforms;
  return shopifyMonitor ? [...PLATFORMS] : ["vtex"];
}

/** The orders source for one platform it can be connected through. */
export interface OrdersPlatformRow {
  platform: OrderMonitorPlatform;
  state: SourceState;
  /** The icon of the platform's store connection; null falls back to the platform's own. */
  icon: string | null;
}

/**
 * The orders source platform by platform, for an org with the Shopify monitor
 * on: each in its own state, so one can be connected while the other already
 * is. Live with a store in the monitor, partial with a store connection that
 * has none there yet, off with neither. A store with no platform comes from a
 * build that knew only VTEX.
 */
export function ordersByPlatform(
  stores: readonly OrderMonitorPlatform[],
  connections: Record<OrderMonitorPlatform, number>,
  storesConfirmed: boolean,
): Pick<OrdersPlatformRow, "platform" | "state">[] {
  return PLATFORMS.map((platform) => ({
    platform,
    state: ordersSourceState(
      stores.filter((s) => (s ?? "vtex") === platform).length,
      connections[platform],
      storesConfirmed,
    ),
  }));
}

/**
 * Whether a Shopify connection counts toward the orders source. With the
 * Shopify monitor on, only one that names its store, as the install requires:
 * a connection signed in through OAuth carries no store domain and never gets
 * an ingest, so counting it would leave a store pending that never arrives.
 * Without the monitor every Shopify connection counts, as before it existed.
 */
export function countsAsShopifyStore(
  configurationState: Record<string, unknown> | null | undefined,
  shopifyMonitor: boolean,
): boolean {
  if (!shopifyMonitor) return true;
  const domain = configurationState?.storeDomain;
  return typeof domain === "string" && domain.trim() !== "";
}

export interface SourceRow {
  id: SourceId;
  state: SourceState;
  /** Orders only: the platforms behind it (`ordersPlatforms`). */
  platforms?: OrderMonitorPlatform[];
  /** Orders only, with the Shopify monitor on: the source platform by platform. */
  byPlatform?: OrdersPlatformRow[];
  /** Who provides it and how many of them, e.g. VTEX, 3 stores. */
  detail: { provider: string; count: number } | null;
  lastEventAt: string | null;
  /** Rows kept in the lake, when it lands there. */
  lakeRows: number | null;
  /** The connected connection's own icon; null falls back to the registry's. */
  icon?: string | null;
}

/** What the orders source reads of a connection: which app it is of, and whether it names a store. */
interface StoreConnection {
  app_name: string | null;
  app_id: string | null;
  icon?: string | null;
  configuration_state?: Record<string, unknown> | null;
}

const isOf = (connection: StoreConnection, app: string) =>
  (connection.app_name ?? "").includes(app) ||
  (connection.app_id ?? "").includes(app);

/**
 * The orders source: the stores in the monitor, else the store connections
 * that could become one. A store connected without the order ingest isn't in
 * the lake yet, which is the source's partial state.
 */
export function ordersSource({
  stores,
  connections,
  storesConfirmed,
  shopifyMonitor,
  wakeMonitor = false,
  lastEvaluated,
}: {
  /** The platform of each store in the monitor. */
  stores: readonly OrderMonitorPlatform[];
  connections: readonly StoreConnection[];
  storesConfirmed: boolean;
  shopifyMonitor: boolean;
  wakeMonitor?: boolean;
  /** When the sweep last judged any of the stores. */
  lastEvaluated?: string;
}): SourceRow {
  const commerce = connections.filter(
    (c) =>
      isOf(c, "vtex") ||
      (isOf(c, "shopify") &&
        countsAsShopifyStore(c.configuration_state, shopifyMonitor)) ||
      (wakeMonitor && isOf(c, "wake")),
  );
  const shopify = commerce.filter((c) => isOf(c, "shopify"));
  const wake = commerce.filter((c) => isOf(c, "wake"));
  const vtex = commerce.filter((c) => !isOf(c, "shopify") && !isOf(c, "wake"));
  const counts = {
    vtex: vtex.length,
    shopify: shopify.length,
    wake: wake.length,
  };
  const platforms = ordersPlatforms(
    stores,
    counts,
    shopifyMonitor,
    wakeMonitor,
  );
  const provider = orderMonitorPlatformNames(platforms);
  const live = stores.length > 0;
  return {
    id: "orders",
    state: live
      ? "live"
      : ordersSourceState(0, commerce.length, storesConfirmed),
    platforms,
    ...(shopifyMonitor
      ? {
          byPlatform: ordersByPlatform(stores, counts, storesConfirmed).map(
            (row) => ({
              ...row,
              icon:
                (row.platform === "shopify" ? shopify[0] : vtex[0])?.icon ??
                null,
            }),
          ),
        }
      : {}),
    detail: live
      ? { provider, count: stores.length }
      : commerce.length > 0
        ? { provider, count: commerce.length }
        : null,
    lastEventAt: live ? (lastEvaluated ?? null) : null,
    lakeRows: null,
    // A source shows its first platform's icon, not the first store connection's.
    icon:
      { vtex: commerce[0], shopify: shopify[0], wake: wake[0] }[
        platforms[0] ?? "vtex"
      ]?.icon ?? null,
  };
}

/** A source's line in a connect card. */
export interface ConnectStep {
  source: SourceId;
  state: SourceState;
  /** Orders only: the platform this line connects, when the source has a line per platform. */
  platform?: OrderMonitorPlatform;
  /** Orders only: the platforms behind the source, when it has one line. */
  platforms?: readonly OrderMonitorPlatform[];
  icon?: string | null;
}

/**
 * A connect card's lines for the sources `ids`, in that order: one per
 * source, and for a source that comes platform by platform, one per platform.
 */
export function connectSteps(
  sources: readonly SourceRow[],
  ids: readonly SourceId[],
): ConnectStep[] {
  return ids.flatMap((source): ConnectStep[] => {
    const row = sources.find((s) => s.id === source);
    if (row?.byPlatform) {
      return row.byPlatform.map(({ platform, state, icon }) => ({
        source,
        state,
        platform,
        icon,
      }));
    }
    return [
      {
        source,
        state: row?.state ?? "off",
        platforms: row?.platforms,
        icon: row?.icon,
      },
    ];
  });
}

export interface MonitorBoard {
  checkedAt: string | null;
  /** Local midnight of the day on screen; changes are placed against it. */
  dayStart: string;
  kpis: Kpi[];
  /** Orders by sales channel, per hour, across the stores in scope. */
  channels: OrderMonitorChannel[] | null;
  /** Today's purchases by device, from the sites' analytics. */
  devices: SiteTrafficDay["devices"] | null;
  stores: MonitoredStore[];
  /** Stores whose day failed to load, kept out of the totals. */
  unreadStores: UnreadStore[];
  deploys: Deploy[] | null;
  /** Every deploy and rollout of the last two weeks, oldest first. */
  deployHistory: Deploy[] | null;
  signals: Signal[];
  projects: ProjectRow[];
  experiments: ExperimentRow[] | null;
  sources: SourceRow[];
}

const SEVERITY_RANK: Record<SignalSeverity, number> = {
  alert: 3,
  warning: 2,
  ready: 1,
};

/** Worst first, then newest. */
export function sortSignals(signals: readonly Signal[]): Signal[] {
  return [...signals].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.since.localeCompare(a.since),
  );
}

const STATUS_RANK: Record<MonitorStatus, number> = {
  alert: 3,
  warning: 2,
  ok: 1,
  "low-volume": 0,
};

export function worstStatus(statuses: readonly MonitorStatus[]): MonitorStatus {
  return statuses.reduce<MonitorStatus>(
    (worst, status) =>
      STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst,
    "low-volume",
  );
}

export function storeStatus(store: OrderMonitorStore): MonitorStatus {
  return store.rules.length === 0
    ? "low-volume"
    : worstStatus(store.rules.map((r) => r.status));
}

/** The store's timezone, from its rules' last verdict; the browser's until it has one. */
export const storeTimezone = (store: OrderMonitorStore) =>
  store.rules[0]?.verdict.timezone ??
  Intl.DateTimeFormat().resolvedOptions().timeZone;

export const sum = (values: readonly (number | null)[]) =>
  values.reduce<number>((total, value) => total + (value ?? 0), 0);

const HOUR_MS = 3_600_000;
/** Fewer orders than this in an hour and a change in the next is noise. */
const MIN_ORDERS = 10;
/** How far orders move, against the same hours a week earlier, to count. */
const VERDICT_THRESHOLD = 0.2;

/** One store's day of hourly orders, as the order monitor gives it. */
export interface StoreHours {
  /** The store's local midnight, epoch ms. */
  start: number;
  /** Fully elapsed 15-minute buckets. */
  done: number;
  today: readonly (number | null)[];
  w1: readonly number[];
}

/**
 * What a deploy did to orders: the full hour after it against the full hour
 * before, over the same two hours a week earlier, so the day's own curve
 * doesn't read as the deploy's doing.
 */
// ponytail: hourly buckets and one reference week; 15-minute buckets and more reference days if verdicts read noisy.
export function measureDeploy(
  at: number,
  stores: readonly StoreHours[],
): Pick<Deploy, "verdict" | "impact" | "settlesAt"> {
  const unmeasured: Pick<Deploy, "verdict" | "impact"> = {
    verdict: "unmeasured",
    impact: [],
  };
  if (stores.length === 0) return unmeasured;
  let before = 0;
  let after = 0;
  let weekBefore = 0;
  let weekAfter = 0;
  let settlesAt = 0;
  for (const s of stores) {
    const h = Math.floor((at - s.start) / HOUR_MS);
    if (h < 1 || h > 22) return unmeasured;
    if (h + 1 >= Math.floor(s.done / 4)) {
      settlesAt = Math.max(settlesAt, s.start + (h + 2) * HOUR_MS);
    }
    before += s.today[h - 1] ?? 0;
    after += s.today[h + 1] ?? 0;
    weekBefore += s.w1[h - 1] ?? 0;
    weekAfter += s.w1[h + 1] ?? 0;
  }
  if (settlesAt > 0) {
    return {
      verdict: "settling",
      impact: [],
      settlesAt: new Date(settlesAt).toISOString(),
    };
  }
  if (before < MIN_ORDERS || weekBefore < MIN_ORDERS || weekAfter === 0) {
    return unmeasured;
  }
  const change = after / before / (weekAfter / weekBefore) - 1;
  return {
    verdict:
      change <= -VERDICT_THRESHOLD
        ? "regression"
        : change >= VERDICT_THRESHOLD
          ? "improvement"
          : "neutral",
    impact: [{ metric: "orders", change }],
  };
}
