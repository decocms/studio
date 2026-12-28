/**
 * One store's day in the customer lake, as the order rules read it: orders by
 * creation time, cancellations by when they were first asked for or made, and
 * payment denials by when they happened, per 15-minute bucket of the store's
 * local day, for day 0 and the days the rules compare it with. The sweep reads
 * it at its scheduled time; the Monitor UI reads the same function, so the
 * chart shows what the sweep judged.
 *
 * Runs as the org's own lake user, so the row policy applies.
 */

import { queryCustomerLake } from "../customer-lake/client";
import {
  BUCKETS_PER_DAY,
  CARD_DECLINE_MIN,
  CARD_SETTLE,
  CARD_WINDOW,
  DAYS_AGO,
  type DayAgo,
  type DaySeries,
  type StoreDay,
} from "./order-rules";

/** A bucket counts once it ended this long before `at`: hook → queue → VTEX fetch → insert, with queue retries. */
const INGEST_GRACE_MIN = 5;

const AT = "{at:DateTime64(3, 'UTC')}";
const daysAgo = (col: string) =>
  `dateDiff('day', toDate(${col}, {tz:String}), toDate(${AT}, {tz:String}))`;
const bucket = (col: string) =>
  `intDiv(toHour(${col}, {tz:String}) * 60 + toMinute(${col}, {tz:String}), 15)`;
// Two ranges keep Y-1 to two days of scan instead of a year.
const inRange = (col: string) => `${col} < ${AT}
    AND (${col} >= ${AT} - INTERVAL 30 DAY
         OR ${col} BETWEEN ${AT} - INTERVAL 365 DAY AND ${AT} - INTERVAL 363 DAY)
    AND days_ago IN (${DAYS_AGO.join(", ")})`;

// The tenant profile cuts results at 1000 rows, at an arbitrary block, and
// days × 96 buckets passes that: return one row per day with the buckets as
// arrays, which `queryBuckets` turns back into one row per bucket.
const byDay = (sql: string, cols: string[], keys = "days_ago") =>
  `SELECT ${keys}, ${["bucket", ...cols].map((c) => `groupArray(${c}) AS ${c}`).join(", ")}
  FROM (${sql}) GROUP BY ${keys}`;

// FINAL: `orders` replaces on `version`, so an order that went paid → canceled
// would otherwise count twice. Every created order counts, whatever its status now.
// An empty source_status is a VTEX incomplete order (checkout failed at creation
// or never completed), which VTEX's own order list leaves out: it never counts
// as placed, only as `incomplete`, which `checkout_failures` judges.
const ORDERS_SQL = byDay(
  `
  SELECT ${daysAgo("created_at")} AS days_ago, ${bucket("created_at")} AS bucket,
    countIf(source_status != '') AS placed,
    sumIf(total, source_status != '') AS revenue,
    sumIf(item_count, source_status != '') AS items,
    anyIf(currency, source_status != '') AS currency,
    countIf(source_status = '') AS incomplete
  FROM customer_lake.orders FINAL
  WHERE connection_id = {conn:String} AND ${inRange("created_at")}
  GROUP BY days_ago, bucket`,
  ["placed", "revenue", "items", "currency", "incomplete"],
);

/** Local days before day 0 the forecasting model reads: 112 days of context for today and for each of the 28 days it calibrates on. */
export const HISTORY_DAYS = 140;

// The model's context: orders and revenue per local clock hour, ORDERS_SQL's
// filters. Two days of slack cover the zone's offset.
const HOURLY_SQL = byDay(
  `
  SELECT ${daysAgo("created_at")} AS days_ago, toHour(created_at, {tz:String}) AS bucket,
    count() AS placed, sum(total) AS revenue
  FROM customer_lake.orders FINAL
  WHERE connection_id = {conn:String} AND source_status != ''
    AND created_at < ${AT} AND created_at >= ${AT} - INTERVAL ${HISTORY_DAYS + 2} DAY
    AND days_ago <= ${HISTORY_DAYS}
  GROUP BY days_ago, bucket`,
  ["placed", "revenue"],
);

// An order counts as canceled once, at its first cancellation event. VTEX sends
// several (`request-cancel`, `cancel`, `canceled`), and a store approves requests
// in batches, days after customers made them: counted at each event, such a batch
// reads as a spike. Reading 60 days back finds the first event behind one on the
// oldest reference day: VTEX has repeated a `cancel` 30 days later. Denials count
// at every event; uniqExact absorbs hook retries that wrote the same one twice.
const EVENTS_SQL = byDay(
  `
  SELECT ${daysAgo("first_at")} AS days_ago, ${bucket("first_at")} AS bucket,
    uniqExactIf(order_id, NOT is_denial) AS canceled,
    uniqExactIf(order_id, is_denial) AS denied
  FROM (
    SELECT order_id, source_status = 'payment-denied' AS is_denial, min(changed_at) AS first_at
    FROM customer_lake.order_events
    WHERE connection_id = {conn:String}
      AND (status = 'canceled' OR source_status IN ('payment-denied', 'waiting-for-seller-decision'))
      AND changed_at < ${AT}
      AND (changed_at >= ${AT} - INTERVAL 60 DAY
           OR changed_at BETWEEN ${AT} - INTERVAL 395 DAY AND ${AT} - INTERVAL 363 DAY)
    GROUP BY order_id, is_denial, if(is_denial, changed_at, NULL)
  )
  WHERE ${inRange("first_at")}
  GROUP BY days_ago, bucket`,
  ["canceled", "denied"],
);

// `card_failures`' window: a customer is anyone who paid by card (an order
// without a customer key counts as its own), and got through when one of their
// card orders was not canceled within CARD_DECLINE_MIN. Events after `at` are
// not read, so a replayed tick gets the same answer.
const CARDS_SQL = `
  SELECT uniqExact(customer) AS tried, uniqExactIf(customer, NOT declined) AS approved
  FROM (
    SELECT if(o.customer_key = '', o.order_id, o.customer_key) AS customer,
      ifNull(e.order_id != ''
        AND e.canceled_at <= o.created_at + INTERVAL ${CARD_DECLINE_MIN} MINUTE, 0) AS declined
    FROM (
      SELECT order_id, customer_key, created_at FROM customer_lake.orders FINAL
      WHERE connection_id = {conn:String} AND source_status != ''
        AND has(payment_methods, 'credit_card')
        AND created_at >= {from:DateTime64(3, 'UTC')} AND created_at < {to:DateTime64(3, 'UTC')}
    ) AS o
    LEFT JOIN (
      SELECT order_id, min(changed_at) AS canceled_at FROM customer_lake.order_events
      WHERE connection_id = {conn:String} AND status = 'canceled'
        AND changed_at >= {from:DateTime64(3, 'UTC')} AND changed_at < ${AT}
      GROUP BY order_id
    ) AS e ON e.order_id = o.order_id
  )`;

// Chart only, for reference days before the install's first event:
// `updated_at` is an order's last change, which for a canceled order is usually
// the cancellation but can be a later refund, so it skews late.
const APPROX_CANCELS_SQL = byDay(
  `
  SELECT ${daysAgo("updated_at")} AS days_ago, ${bucket("updated_at")} AS bucket,
    countIf(source_status != 'payment-denied') AS canceled,
    countIf(source_status = 'payment-denied') AS denied
  FROM customer_lake.orders FINAL
  WHERE connection_id = {conn:String}
    AND (status = 'canceled' OR source_status = 'payment-denied')
    AND ${inRange("updated_at")}
  GROUP BY days_ago, bucket`,
  ["canceled", "denied"],
);

// A VTEX store's `order_events` start at the install: its backfill writes only
// `orders`. The Shopify and Wake backfills write the cancellation events of
// the history they load, so those start where they do (`eventHistoryDaysAgo`).
const FIRST_EVENT_SQL = `
  SELECT ${daysAgo("minOrNull(changed_at)")} AS days_ago
  FROM customer_lake.order_events
  WHERE connection_id = {conn:String} AND changed_at < ${AT}`;

// One row per hour the ingest's history backfill queued, `done` once it's in the lake.
const BACKFILL_SQL = `
  SELECT ${daysAgo("hour")} AS days_ago, countIf(NOT done) AS pending, count() AS hours
  FROM customer_lake.backfill_hours FINAL
  WHERE connection_id = {conn:String}
  GROUP BY days_ago`;

// Chart only. Three days back covers D-1's local day across a 25-hour DST day.
const CHANNELS_SQL = byDay(
  `
  SELECT sales_channel AS channel, ${daysAgo("created_at")} AS days_ago,
    ${bucket("created_at")} AS bucket, count() AS placed
  FROM customer_lake.orders FINAL
  WHERE connection_id = {conn:String} AND source_status != '' AND created_at < ${AT}
    AND created_at >= ${AT} - INTERVAL 3 DAY AND days_ago IN (0, 1)
  GROUP BY channel, days_ago, bucket`,
  ["placed"],
  "channel, days_ago",
);

const CHANNEL_NAMES_SQL = `
  SELECT channel_id, name FROM customer_lake.sales_channels FINAL
  WHERE connection_id = {conn:String}`;

const TIMEZONE_SQL = `
  SELECT timezone FROM customer_lake.connections FINAL
  WHERE connection_id = {conn:String} LIMIT 1`;

/** A `byDay` query's rows, one per bucket again. */
async function queryBuckets(
  organizationId: string,
  sql: string,
  params: Record<string, string>,
): Promise<Record<string, unknown>[]> {
  const rows = await queryCustomerLake(organizationId, sql, params);
  return rows.flatMap((row) => {
    const buckets = Array.isArray(row.bucket) ? row.bucket : [];
    return buckets.map((_, i) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, Array.isArray(v) ? v[i] : v]),
      ),
    );
  });
}

/** ClickHouse's DateTime64 text form, in UTC. */
function toLakeTime(at: Date): string {
  return at.toISOString().replace("T", " ").replace("Z", "");
}

/** Minutes since local midnight in `timezone`. */
export function localMinutes(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return part("hour") * 60 + part("minute");
}

/** The zone's UTC offset at `t`, in minutes. */
function utcOffset(t: Date, timezone: string): number {
  const name =
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    })
      .formatToParts(t)
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

/** The instant the local day containing `at` started, DST switches included. */
export function localDayStart(at: Date, timezone: string): Date {
  const intoMinute = at.getTime() % 60_000;
  const guess = at.getTime() - localMinutes(at, timezone) * 60_000 - intoMinute;
  const shift = utcOffset(at, timezone) - utcOffset(new Date(guess), timezone);
  return new Date(guess + shift * 60_000);
}

/** The instant 15-minute `bucket` of `at`'s local day started (negative: the day before), counted back from `at`. */
export function localBucketStart(
  at: Date,
  timezone: string,
  bucket: number,
): Date {
  const intoMinute = at.getTime() % 60_000;
  const guess =
    at.getTime() -
    (localMinutes(at, timezone) - bucket * 15) * 60_000 -
    intoMinute;
  // A DST switch between the bucket and `at` shifts the zone's offset.
  const shift = utcOffset(at, timezone) - utcOffset(new Date(guess), timezone);
  return new Date(guess + shift * 60_000);
}

/** Buckets of `at`'s local day before it that a DST switch skipped or repeated. */
export function dstBuckets(at: Date, timezone: string): number[] {
  const DAY = 24 * 60 * 60_000;
  const since = at.getTime() - DAY - 2 * 60 * 60_000;
  if (utcOffset(new Date(since), timezone) === utcOffset(at, timezone)) {
    return [];
  }
  const day = (t: Date) =>
    t.toLocaleDateString("en-CA", { timeZone: timezone });
  const today = day(at);
  const current = Math.floor(localMinutes(at, timezone) / 15);
  const hits = new Array<number>(BUCKETS_PER_DAY).fill(0);
  for (let t = since; t < at.getTime(); t += 15 * 60_000) {
    const d = new Date(t);
    if (day(d) !== today) continue;
    const b = Math.floor(localMinutes(d, timezone) / 15);
    hits[b] = (hits[b] ?? 0) + 1;
  }
  return hits.flatMap((n, b) => (b < current && n !== 1 ? [b] : []));
}

/** Buckets of the local day that ended at least INGEST_GRACE_MIN before `at`. */
export function doneBuckets(at: Date, timezone: string): number {
  const minutes = localMinutes(at, timezone);
  return Math.max(0, Math.floor((minutes - INGEST_GRACE_MIN) / 15));
}

const zeros = () => new Array<number>(BUCKETS_PER_DAY).fill(0);

function emptyDays(): Record<DayAgo, DaySeries> {
  return Object.fromEntries(
    DAYS_AGO.map((d) => [
      d,
      {
        placed: zeros(),
        revenue: zeros(),
        items: zeros(),
        canceled: zeros(),
        denied: zeros(),
        incomplete: zeros(),
      },
    ]),
  ) as Record<DayAgo, DaySeries>;
}

// Counts come back as strings (UInt64 in JSONEachRow).
function dayCell(
  days: Record<DayAgo, DaySeries>,
  row: Record<string, unknown>,
) {
  const day = days[Number(row.days_ago) as DayAgo];
  const b = Number(row.bucket);
  return day && b >= 0 && b < BUCKETS_PER_DAY ? { day, b } : null;
}

// Real and approximate cancellation rows share these two columns.
function applyCancelDenied(
  days: Record<DayAgo, DaySeries>,
  rows: Record<string, unknown>[],
) {
  for (const row of rows) {
    const c = dayCell(days, row);
    if (!c) continue;
    c.day.canceled[c.b] = Number(row.canceled);
    c.day.denied[c.b] = Number(row.denied);
  }
}

/** The store's IANA zone, or null when the lake has none for it. */
export async function loadStoreTimezone(
  organizationId: string,
  connectionId: string,
): Promise<string | null> {
  const [row] = await queryCustomerLake(organizationId, TIMEZONE_SQL, {
    conn: connectionId,
  });
  return typeof row?.timezone === "string" && row.timezone
    ? row.timezone
    : null;
}

/**
 * The store's day at `at`, or null when the lake has no timezone for it (the
 * ingest worker's zone map needs an entry). Nothing at or after `at` is read,
 * so a replayed tick gets the same answer. `approximate` adds the chart's
 * stand-in for cancellations before the install, and `channels` its split by
 * sales channel; the rules read neither.
 */
export async function loadStoreDay(
  organizationId: string,
  connectionId: string,
  at: Date,
  opts: { approximate?: boolean; channels?: boolean } = {},
): Promise<StoreDay | null> {
  const timezone = await loadStoreTimezone(organizationId, connectionId);
  if (!timezone) return null;

  const params = { conn: connectionId, tz: timezone, at: toLakeTime(at) };
  const done = doneBuckets(at, timezone);
  const [orders, events, [first], backfill, cards, approx, channels] =
    await Promise.all([
      queryBuckets(organizationId, ORDERS_SQL, params),
      queryBuckets(organizationId, EVENTS_SQL, params),
      queryCustomerLake(organizationId, FIRST_EVENT_SQL, params),
      // Without it every day with orders counts as in, as before backfills were tracked.
      queryCustomerLake(organizationId, BACKFILL_SQL, params).catch((err) => {
        console.warn("[order-monitor] backfill read failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      }),
      // Without it `card_failures` reads as low volume; the other rules stand.
      queryCustomerLake(organizationId, CARDS_SQL, {
        ...params,
        from: toLakeTime(
          localBucketStart(at, timezone, done - CARD_SETTLE - CARD_WINDOW),
        ),
        to: toLakeTime(localBucketStart(at, timezone, done - CARD_SETTLE)),
      }).then(
        ([row]) => ({
          tried: Number(row?.tried ?? 0),
          approved: Number(row?.approved ?? 0),
        }),
        (err) => {
          console.warn("[order-monitor] card orders read failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        },
      ),
      // Chart only: don't sink the real orders/events data over this.
      opts.approximate
        ? queryBuckets(organizationId, APPROX_CANCELS_SQL, params).catch(
            (err) => {
              console.warn("[order-monitor] approximate cancels read failed", {
                error: err instanceof Error ? err.message : String(err),
              });
              return [];
            },
          )
        : null,
      // Chart only, same reason.
      opts.channels
        ? loadChannels(organizationId, params).catch((err) => {
            console.warn("[order-monitor] channels read failed", {
              error: err instanceof Error ? err.message : String(err),
            });
            return undefined;
          })
        : undefined,
    ]);

  const days = emptyDays();
  let currency: string | null = null;
  for (const row of orders) {
    const c = dayCell(days, row);
    if (!c) continue;
    c.day.placed[c.b] = Number(row.placed);
    c.day.revenue[c.b] = Number(row.revenue);
    c.day.items[c.b] = Number(row.items);
    c.day.incomplete[c.b] = Number(row.incomplete);
    if (typeof row.currency === "string" && row.currency) {
      currency = row.currency;
    }
  }
  applyCancelDenied(days, events);
  let approximate: StoreDay["approximate"];
  if (approx) {
    const approxDays = emptyDays();
    applyCancelDenied(approxDays, approx);
    approximate = approxDays;
  }

  return {
    timezone,
    currency,
    done,
    now: localMinutes(at, timezone) / 15,
    days,
    dstBuckets: dstBuckets(at, timezone),
    firstEventDaysAgo:
      first?.days_ago === null || first?.days_ago === undefined
        ? null
        : Number(first.days_ago),
    backfill: {
      pending: backfill.reduce((n, r) => n + Number(r.pending), 0),
      total: backfill.reduce((n, r) => n + Number(r.hours), 0),
      days: backfill
        .filter((r) => Number(r.pending) > 0)
        .map((r) => Number(r.days_ago)),
      ...(backfill.length > 0
        ? { oldest: Math.max(...backfill.map((r) => Number(r.days_ago))) }
        : {}),
    },
    cards,
    approximate,
    channels,
  };
}

/** One local day's orders and revenue per clock hour (24 each). */
export interface HourlyDay {
  orders: number[];
  revenue: number[];
}

/** The store's hours before `at`, indexed by days back from its local day (0..HISTORY_DAYS). */
export async function loadHourlyHistory(
  organizationId: string,
  connectionId: string,
  at: Date,
  timezone: string,
): Promise<HourlyDay[]> {
  const rows = await queryBuckets(organizationId, HOURLY_SQL, {
    conn: connectionId,
    tz: timezone,
    at: toLakeTime(at),
  });
  const days = Array.from({ length: HISTORY_DAYS + 1 }, () => ({
    orders: new Array<number>(24).fill(0),
    revenue: new Array<number>(24).fill(0),
  }));
  for (const row of rows) {
    const day = days[Number(row.days_ago)];
    const h = Number(row.bucket);
    if (!day || !(h >= 0 && h < 24)) continue;
    day.orders[h] = Number(row.placed);
    day.revenue[h] = Number(row.revenue);
  }
  return days;
}

async function loadChannels(
  organizationId: string,
  params: Record<string, string>,
): Promise<NonNullable<StoreDay["channels"]>> {
  const [rows, names] = await Promise.all([
    queryBuckets(organizationId, CHANNELS_SQL, params),
    // Names are a label, not data: without them the UI shows the channel id.
    queryCustomerLake(organizationId, CHANNEL_NAMES_SQL, params).catch(
      (err) => {
        console.warn("[order-monitor] channel names read failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      },
    ),
  ]);
  const nameOf = new Map(
    names
      .filter((n) => n.name != null)
      .map((n) => [String(n.channel_id), String(n.name)]),
  );
  const byId = new Map<string, { today: number[]; d1: number[] }>();
  for (const row of rows) {
    const id = String(row.channel);
    const b = Number(row.bucket);
    if (b < 0 || b >= BUCKETS_PER_DAY) continue;
    let c = byId.get(id);
    if (!c) {
      c = { today: zeros(), d1: zeros() };
      byId.set(id, c);
    }
    (Number(row.days_ago) === 0 ? c.today : c.d1)[b] = Number(row.placed);
  }
  return [...byId].map(([id, c]) => ({
    id,
    name: nameOf.get(id) || null,
    ...c,
  }));
}
