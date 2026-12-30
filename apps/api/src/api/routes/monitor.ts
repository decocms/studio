/**
 * Monitor API Route (per-site CDN / edge analytics, read straight from the
 * stats-lake ClickHouse warehouse)
 *
 * This is the native, first-class replacement for the old deco.cx admin
 * "Monitor" surface, which Studio used to embed as an MCP-UI iframe (a pinned
 * view pointing at the deco.cx admin MCP's `get_monitor_data`). That path — the
 * deco.cx connection and its Supabase-resolved hostnames — is being retired.
 *
 * How this differs from `hosting.ts` (the control-plane BFF proxy):
 *   - There is NO control-plane hop and NO Supabase. The CDN facts live in the
 *     stats-lake ClickHouse warehouse, which Studio already reaches read-only
 *     through `deco-legacy/clickhouse-analytics.ts` (env `CLICKHOUSE_ANALYTICS_*`,
 *     the same warehouse the Infra Billing page bills on).
 *   - A site is scoped by its SLUG, resolved to a numeric `site_id` INSIDE
 *     ClickHouse via `dim_sites` (exact `name` match — never the stats-lake MCP's
 *     `ILIKE '%...%'`, which would bleed across similarly-named sites). This is
 *     the same slug→`site_id` bridge `infra-billing.ts` already uses, so no
 *     Supabase lookup is needed at request time.
 *
 * Tenancy is enforced exactly like the Hosting/Analytics tabs: the org is
 * resolved server-side from the authenticated `:org` path param, and the BFF
 * refuses any slug the org does not own in Studio's own `org_sites` table
 * (404, indistinguishable from a non-existent slug). The ClickHouse credentials
 * never reach the browser.
 *
 * Unlike Deco Analytics (internal, behind an org flag), this surface is GA: any
 * org that owns the site sees it. Visibility is gated on `monitorEnabled`
 * (public config — the warehouse is wired) AND ownership, not on the
 * control-plane being wired.
 *
 * Required env vars (see settings/resolve-config.ts and
 * deco-legacy/clickhouse-analytics.ts):
 *   CLICKHOUSE_ANALYTICS_ADDRESS   – stats-lake warehouse HTTP URL
 *   CLICKHOUSE_ANALYTICS_USERNAME  – read-only user (default "admin_monitor")
 *   CLICKHOUSE_ANALYTICS_PASSWORD  – its password
 * When unset, the routes return 503 and the tab stays hidden.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import type { StudioContext } from "../../core/studio-context";
import {
  isAuthenticated,
  requireOrganization,
} from "../../core/studio-context";
import { getSettings } from "../../settings";
import { orgHasFeature } from "../../core/plan-feature-gate";
import {
  analyticsQuery,
  isAnalyticsConfigured,
} from "../../deco-legacy/clickhouse-analytics";
import { toOneDollarHostname } from "../../deco-legacy/onedollarstats";
import { pageviewsByDay } from "../../deco-legacy/pageviews";
import { querySiteView, resolveSiteWindow, SITE_VIEWS } from "./monitor-site";
import {
  decodeSiteEventsCursor,
  parseSiteEventFilters,
  querySiteEvents,
  SiteEventsInputError,
} from "./monitor-site-events";
import { analyticsAccess, ownedAnalyticsSiteId } from "@/analytics/access";
import {
  readAnalyticsRegistration,
  readExternalAnalyticsConfig,
  typedHost,
} from "@/analytics/registration";
import { readPageSpeed } from "@/monitoring/pagespeed";
import {
  PAGESPEED_STRATEGIES,
  type PageSpeedResult,
} from "@decocms/shared/pagespeed";
import { isCustomerLakeConfigured } from "@/customer-lake/client";
import {
  AUDIENCE_REPORTS,
  loadDecoAudience,
  toAudienceData,
} from "@/monitoring/deco-audience";

/** The audience contract's ranges → this module's day windows. */
const AUDIENCE_RANGE_WINDOW: Record<string, string> = {
  "24h": "today",
  "7d": "7d",
  "30d": "30d",
};
import { isTimezone } from "@/monitoring/timezone";

type Variables = { studioContext: StudioContext };

/** The CDN views the customer-facing tab may ask for. */
const CDN_VIEWS = new Set([
  "summary",
  "timeline",
  "cache-status",
  "status-codes",
  "top-paths",
  "top-countries",
]);

/**
 * Preset range → inclusive calendar window + bucket granularity.
 *
 * `days` is the INCLUSIVE number of calendar dates the window spans (so `7d` is
 * today plus the six prior dates, not eight), and `endOffsetDays` shifts the end
 * back from today (used by `yesterday`). Single-day presets bucket hourly (the
 * hourly view is filtered to that one date); multi-day presets bucket daily.
 *
 * Sub-day presets (60m/24h/48h/72h) were removed: the facts are keyed by a
 * `date` column, so a rolling sub-day window can't be honored and only rendered
 * a misleading whole-calendar-date result. A `custom` range is resolved below.
 */
const RANGE_TO_WINDOW: Record<
  string,
  { days: number; granularity: "hourly" | "daily"; endOffsetDays?: number }
> = {
  today: { days: 1, granularity: "hourly" },
  yesterday: { days: 1, granularity: "hourly", endOffsetDays: 1 },
  "7d": { days: 7, granularity: "daily" },
  "14d": { days: 14, granularity: "daily" },
  "30d": { days: 30, granularity: "daily" },
  "90d": { days: 90, granularity: "daily" },
  "180d": { days: 180, granularity: "daily" },
  "1y": { days: 365, granularity: "daily" },
};

/** Format a Date as ClickHouse `Date` literal (UTC `YYYY-MM-DD`). */
function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Resolve the inclusive [since, until] dates for a window that spans `days`
 * calendar dates and ends `endOffsetDays` before today. Inclusive on both ends:
 * `days` dates total (e.g. `days=1, endOffsetDays=0` → today..today;
 * `days=1, endOffsetDays=1` → yesterday..yesterday; `days=7` → today-6..today).
 */
function windowDates(
  days: number,
  endOffsetDays = 0,
): { since: string; until: string } {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - endOffsetDays);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { since: toIsoDate(start), until: toIsoDate(end) };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve a range selection to a concrete window. `custom` reads validated
 * `since`/`until` (YYYY-MM-DD); otherwise a preset from RANGE_TO_WINDOW. Returns
 * null for an unknown preset or a malformed custom range so the caller 400s.
 */
function resolveWindow(
  range: string,
  sinceQ: string | undefined,
  untilQ: string | undefined,
): {
  since: string;
  until: string;
  granularity: "hourly" | "daily";
  days: number;
} | null {
  if (range === "custom") {
    if (
      !sinceQ ||
      !untilQ ||
      !ISO_DATE.test(sinceQ) ||
      !ISO_DATE.test(untilQ)
    ) {
      return null;
    }
    const days = Math.max(
      1,
      Math.round((Date.parse(untilQ) - Date.parse(sinceQ)) / 86400000),
    );
    return {
      since: sinceQ,
      until: untilQ,
      granularity: days <= 2 ? "hourly" : "daily",
      days,
    };
  }
  const w = RANGE_TO_WINDOW[range];
  if (!w) return null;
  const { since, until } = windowDates(w.days, w.endOffsetDays ?? 0);
  return { since, until, granularity: w.granularity, days: w.days };
}

/**
 * A site is scoped to its numeric `site_id`s resolved from the slug inside
 * ClickHouse. Exact `name =` match (not ILIKE): a customer's tab must never
 * pick up another site whose name merely contains this slug.
 */
const SITE_SCOPE =
  "site_id IN (SELECT id FROM default.dim_sites WHERE name = {slug:String})";

// --- Filters (the "Add filter" builder: field / operator / value) ------------

export interface MonitorFilter {
  field: string;
  op: "equals" | "not_equals" | "contains" | "not_contains";
  value: string;
}

/** The "Add filter" builder has no practical use for more rows, or for a
 *  value longer than this — bounds an attacker-controlled `filters` query
 *  param from building an unbounded WHERE clause or an oversized ILIKE scan. */
const MAX_FILTERS = 20;
const MAX_FILTER_VALUE_LENGTH = 500;

/** Parse the `filters` query param (URL-encoded JSON array). Silently drops
 *  malformed entries — a bad filter must never 500 the dashboard. */
export function parseFilters(raw: string | undefined): MonitorFilter[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (f) =>
          f &&
          typeof f.field === "string" &&
          typeof f.op === "string" &&
          typeof f.value === "string" &&
          f.value.length <= MAX_FILTER_VALUE_LENGTH,
      )
      .slice(0, MAX_FILTERS);
  } catch {
    return [];
  }
}

/**
 * Build `AND col OP {param}` conditions for the filters whose column exists in
 * the view being queried (`opts`). `status_code` is numeric; the rest are
 * strings. Values are always bound as parameters, never interpolated. Returns
 * the SQL fragment plus the params to merge into `query_params`.
 */
function cdnFilterSql(
  filters: MonitorFilter[],
  opts: { hasUrl: boolean; hasCountry: boolean },
): { sql: string; params: Record<string, unknown> } {
  const parts: string[] = [];
  const params: Record<string, unknown> = {};
  (filters ?? []).forEach((f, i) => {
    const col =
      f.field === "cache_status"
        ? "cache_status"
        : f.field === "status_code"
          ? "status_code"
          : f.field === "country"
            ? opts.hasCountry
              ? "country"
              : null
            : f.field === "path"
              ? opts.hasUrl
                ? "url"
                : null
              : null;
    if (!col) return;
    const p = `flt${i}`;
    const numeric = f.field === "status_code";
    if (f.op === "equals" || f.op === "not_equals") {
      const type = numeric ? "UInt32" : "String";
      params[p] = numeric ? Number(f.value) : f.value;
      parts.push(`AND ${col} ${f.op === "equals" ? "=" : "!="} {${p}:${type}}`);
    } else {
      // contains / not_contains — always string ILIKE.
      params[p] = `%${f.value}%`;
      parts.push(
        `AND toString(${col}) ${
          f.op === "contains" ? "ILIKE" : "NOT ILIKE"
        } {${p}:String}`,
      );
    }
  });
  return { sql: parts.length ? ` ${parts.join(" ")}` : "", params };
}

/**
 * Busiest distinct origin hosts for this site — the only key the shared-infra
 * facts carry (they have no `site_id`). Mirrors infra-billing's `siteHostnames`.
 * Bounded so a pathological site can't fan out an unbounded `IN` list.
 */
async function siteHostnames(
  slug: string,
  since: string,
  until: string,
): Promise<string[]> {
  const rows = await analyticsQuery<{ host: string }>(
    `SELECT host
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}
      GROUP BY host
      ORDER BY sum(requests) DESC
      LIMIT 25`,
    { slug, since, until },
  );
  return rows.map((r) => r.host).filter(Boolean);
}

export interface CdnSummary {
  total_requests: number;
  total_bandwidth_bytes: number;
  cache_hit_ratio: number;
  avg_latency_ms: number;
  status_2xx_count: number;
  status_4xx_count: number;
  status_5xx_count: number;
  unique_countries: number;
  /** Pageviews over the range, by the rule the invoice uses, so the tab can
   *  show the hybrid Requests/Pageview and Bandwidth/10k-Pageviews cards the old
   *  admin Monitor showed. */
  pageviews: number;
}

/**
 * Headline cards. Merges the site's own CDN facts with its shared-infra facts
 * (attributable only through origin hosts), exactly like the admin's
 * MONITOR_SUMMARY, so the totals match what the old Monitor showed.
 */
async function querySummary(
  slug: string,
  since: string,
  until: string,
  filters: MonitorFilter[],
): Promise<CdnSummary> {
  const flt = cdnFilterSql(filters, { hasUrl: false, hasCountry: true });
  const [hostnames, pvByDate] = await Promise.all([
    siteHostnames(slug, since, until),
    pageviewsByDay([slug], since, until),
  ]);
  const pageviews = [...pvByDate.values()].reduce((sum, n) => sum + n, 0);

  const [main] = await analyticsQuery<
    CdnSummary & { cache_hit_requests: number }
  >(
    `SELECT
        sum(requests) AS total_requests,
        sum(bandwidth_bytes) AS total_bandwidth_bytes,
        sum(if(cache_status = 'hit', requests, 0)) AS cache_hit_requests,
        avgIf(upstream_latency_ms, upstream_latency_ms > 0) AS avg_latency_ms,
        sum(if(status_code >= 200 AND status_code < 300, requests, 0)) AS status_2xx_count,
        sum(if(status_code >= 400 AND status_code < 500, requests, 0)) AS status_4xx_count,
        sum(if(status_code >= 500, requests, 0)) AS status_5xx_count,
        uniq(country) AS unique_countries
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}${flt.sql}`,
    { slug, since, until, ...flt.params },
  );

  // Shared-infra facts have no per-request dimensions to filter on, so a filtered
  // view drops them (matches the admin skipping shared-infra under filters).
  const shared =
    !filters.length && hostnames.length
      ? (
          await analyticsQuery<{
            total_requests: number;
            total_bandwidth_bytes: number;
            cache_hit_requests: number;
          }>(
            `SELECT
              sum(requests) AS total_requests,
              sum(bandwidth_bytes) AS total_bandwidth_bytes,
              sum(if(cache_status = 'hit', requests, 0)) AS cache_hit_requests
             FROM default.fact_shared_infra_usage_daily_view
            WHERE origin_host IN {hostnames:Array(String)}
              AND date >= {since:Date} AND date <= {until:Date}`,
            { hostnames, since, until },
          )
        )[0]
      : undefined;

  const totalRequests =
    Number(main?.total_requests ?? 0) + Number(shared?.total_requests ?? 0);
  const cacheHits =
    Number(main?.cache_hit_requests ?? 0) +
    Number(shared?.cache_hit_requests ?? 0);

  return {
    total_requests: totalRequests,
    total_bandwidth_bytes:
      Number(main?.total_bandwidth_bytes ?? 0) +
      Number(shared?.total_bandwidth_bytes ?? 0),
    cache_hit_ratio: totalRequests > 0 ? (cacheHits / totalRequests) * 100 : 0,
    avg_latency_ms: Number(main?.avg_latency_ms ?? 0),
    status_2xx_count: Number(main?.status_2xx_count ?? 0),
    status_4xx_count: Number(main?.status_4xx_count ?? 0),
    status_5xx_count: Number(main?.status_5xx_count ?? 0),
    unique_countries: Number(main?.unique_countries ?? 0),
    pageviews,
  };
}

export interface CdnTimelinePoint {
  bucket: string;
  requests: number;
  bandwidth_bytes: number;
  pageviews: number;
  cache_hit_ratio: number;
}

/** Usage over time. Hourly buckets for 24h, daily otherwise. Pageviews are
 *  daily-only in the analytics facts, so they merge by date for daily ranges and
 *  are 0 on hourly (24h) buckets — the chart still carries requests/bandwidth. */
async function queryTimeline(
  slug: string,
  since: string,
  until: string,
  granularity: "hourly" | "daily",
  filters: MonitorFilter[],
): Promise<CdnTimelinePoint[]> {
  const flt = cdnFilterSql(filters, { hasUrl: false, hasCountry: true });
  const view =
    granularity === "hourly"
      ? "default.fact_usage_hourly_view"
      : "default.fact_usage_daily_view";
  const timeCol = granularity === "hourly" ? "utc_hour" : "date";
  const dateCmp = granularity === "hourly" ? `toDate(${timeCol})` : timeCol;

  // Aliases must NOT collide with the source column names (`requests`,
  // `bandwidth_bytes`): if they do, ClickHouse resolves the later `requests`
  // reference to the aggregate alias and nests sum() inside sum()
  // (ILLEGAL_AGGREGATION, code 184).
  const rows = await analyticsQuery<{
    bucket: string;
    requests_total: number;
    bandwidth_total: number;
    cache_hits: number;
  }>(
    `SELECT
        toString(${timeCol}) AS bucket,
        sum(requests) AS requests_total,
        sum(bandwidth_bytes) AS bandwidth_total,
        sum(if(cache_status = 'hit', requests, 0)) AS cache_hits
       FROM ${view}
      WHERE ${SITE_SCOPE}
        AND ${dateCmp} >= {since:Date} AND ${dateCmp} <= {until:Date}${flt.sql}
      GROUP BY ${timeCol}
      ORDER BY ${timeCol} ASC`,
    { slug, since, until, ...flt.params },
  );

  // Pageviews are daily; map them onto matching daily buckets.
  const pvByDate =
    granularity === "daily"
      ? await pageviewsByDay([slug], since, until)
      : new Map<string, number>();

  return rows.map((r) => ({
    bucket: r.bucket,
    requests: Number(r.requests_total),
    bandwidth_bytes: Number(r.bandwidth_total),
    pageviews: pvByDate.get(r.bucket) ?? 0,
    cache_hit_ratio:
      Number(r.requests_total) > 0
        ? (Number(r.cache_hits) / Number(r.requests_total)) * 100
        : 0,
  }));
}

export interface CdnBreakdownRow {
  key: string;
  total_requests: number;
  total_bandwidth_bytes: number;
}

/** Cache-status distribution (hit / miss / expired / stale / dynamic / ...). */
async function queryCacheStatus(
  slug: string,
  since: string,
  until: string,
  filters: MonitorFilter[],
): Promise<CdnBreakdownRow[]> {
  const flt = cdnFilterSql(filters, { hasUrl: false, hasCountry: true });
  const rows = await analyticsQuery<{
    cache_status: string;
    total_requests: number;
    total_bandwidth_bytes: number;
  }>(
    `SELECT
        cache_status,
        sum(requests) AS total_requests,
        sum(bandwidth_bytes) AS total_bandwidth_bytes
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}${flt.sql}
      GROUP BY cache_status
      ORDER BY total_requests DESC`,
    { slug, since, until, ...flt.params },
  );
  return rows.map((r) => ({
    key: r.cache_status,
    total_requests: Number(r.total_requests),
    total_bandwidth_bytes: Number(r.total_bandwidth_bytes),
  }));
}

/** HTTP status-code distribution. */
async function queryStatusCodes(
  slug: string,
  since: string,
  until: string,
  filters: MonitorFilter[],
): Promise<CdnBreakdownRow[]> {
  const flt = cdnFilterSql(filters, { hasUrl: false, hasCountry: true });
  const rows = await analyticsQuery<{
    status_code: number;
    total_requests: number;
    total_bandwidth_bytes: number;
  }>(
    `SELECT
        status_code,
        sum(requests) AS total_requests,
        sum(bandwidth_bytes) AS total_bandwidth_bytes
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}${flt.sql}
      GROUP BY status_code
      ORDER BY total_requests DESC`,
    { slug, since, until, ...flt.params },
  );
  return rows.map((r) => ({
    key: String(r.status_code),
    total_requests: Number(r.total_requests),
    total_bandwidth_bytes: Number(r.total_bandwidth_bytes),
  }));
}

/** Top paths/URLs by requests. `groupByPath` strips the query string so
 *  `/p?a=1` and `/p?a=2` collapse into `/p` (the "Ignore query string" toggle). */
async function queryTopPaths(
  slug: string,
  since: string,
  until: string,
  groupByPath: boolean,
  filters: MonitorFilter[],
): Promise<CdnBreakdownRow[]> {
  const flt = cdnFilterSql(filters, { hasUrl: true, hasCountry: false });
  const urlExpr = groupByPath ? "splitByChar('?', url)[1]" : "url";
  const rows = await analyticsQuery<{
    url: string;
    total_requests: number;
    total_bandwidth_bytes: number;
  }>(
    `SELECT
        ${urlExpr} AS url,
        sum(requests) AS total_requests,
        sum(bandwidth_bytes) AS total_bandwidth_bytes
       FROM default.fact_top_urls_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}${flt.sql}
      GROUP BY url
      ORDER BY total_requests DESC
      LIMIT 50`,
    { slug, since, until, ...flt.params },
  );
  return rows.map((r) => ({
    key: r.url,
    total_requests: Number(r.total_requests),
    total_bandwidth_bytes: Number(r.total_bandwidth_bytes),
  }));
}

/** Top countries by requests. */
async function queryTopCountries(
  slug: string,
  since: string,
  until: string,
  filters: MonitorFilter[],
): Promise<CdnBreakdownRow[]> {
  const flt = cdnFilterSql(filters, { hasUrl: false, hasCountry: true });
  const rows = await analyticsQuery<{
    country: string;
    total_requests: number;
    total_bandwidth_bytes: number;
  }>(
    `SELECT
        country,
        sum(requests) AS total_requests,
        sum(bandwidth_bytes) AS total_bandwidth_bytes
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}${flt.sql}
      GROUP BY country
      ORDER BY total_requests DESC
      LIMIT 50`,
    { slug, since, until, ...flt.params },
  );
  return rows.map((r) => ({
    key: r.country,
    total_requests: Number(r.total_requests),
    total_bandwidth_bytes: Number(r.total_bandwidth_bytes),
  }));
}

// --- Audience (the OneDollar-equivalent, native from the analytics facts) ---
//
// `fact_analytics_daily_view` carries the pageview/visitor facts the old admin
// Monitor's "Analytics" tab used to read from the OneDollarStats widget. Reading
// them here makes that half native too — no third-party widget, no legacy path.

/** The audience views the customer-facing tab may ask for. */
const AUDIENCE_VIEWS = new Set([
  "summary",
  "timeline",
  "top-sources",
  "top-countries",
  "devices",
]);

export interface AudienceSummary {
  pageviews: number;
  visitors: number;
  sessions: number;
}

/** Headline audience cards. NOTE: `visitors`/`sessions` sum the per-day unique
 *  counts, so they are visitor-days, not distinct-over-the-range uniques (the
 *  facts carry no mergeable uniq state). Pageviews is exact. */
async function queryAudienceSummary(
  slug: string,
  since: string,
  until: string,
): Promise<AudienceSummary> {
  const [row] = await analyticsQuery<AudienceSummary>(
    `SELECT
        sumIf(events, type = 'PageView') AS pageviews,
        sum(unique_visitors) AS visitors,
        sum(unique_sessions) AS sessions
       FROM default.fact_analytics_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}`,
    { slug, since, until },
  );
  return {
    pageviews: Number(row?.pageviews ?? 0),
    visitors: Number(row?.visitors ?? 0),
    sessions: Number(row?.sessions ?? 0),
  };
}

export interface AudienceTimelinePoint {
  bucket: string;
  pageviews: number;
  visitors: number;
}

async function queryAudienceTimeline(
  slug: string,
  since: string,
  until: string,
): Promise<AudienceTimelinePoint[]> {
  const rows = await analyticsQuery<{
    bucket: string;
    pageviews: number;
    visitors: number;
  }>(
    `SELECT
        toString(date) AS bucket,
        sumIf(events, type = 'PageView') AS pageviews,
        sum(unique_visitors) AS visitors
       FROM default.fact_analytics_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}
      GROUP BY date
      ORDER BY date ASC`,
    { slug, since, until },
  );
  return rows.map((r) => ({
    bucket: r.bucket,
    pageviews: Number(r.pageviews),
    visitors: Number(r.visitors),
  }));
}

export interface AudienceBreakdownRow {
  key: string;
  pageviews: number;
  visitors: number;
}

/** Pageview/visitor breakdown grouped by one dimension (source/country/device). */
async function queryAudienceBreakdown(
  slug: string,
  since: string,
  until: string,
  dimension: "utm_source" | "country" | "device_type",
): Promise<AudienceBreakdownRow[]> {
  const rows = await analyticsQuery<{
    key: string;
    pageviews: number;
    visitors: number;
  }>(
    `SELECT
        ${dimension} AS key,
        sumIf(events, type = 'PageView') AS pageviews,
        sum(unique_visitors) AS visitors
       FROM default.fact_analytics_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}
      GROUP BY ${dimension}
      ORDER BY pageviews DESC
      LIMIT 50`,
    { slug, since, until },
  );
  return rows.map((r) => ({
    key: r.key,
    pageviews: Number(r.pageviews),
    visitors: Number(r.visitors),
  }));
}

// --- OneDollarStats (Plausible-compatible) audience reports ------------------
//
// The full audience dashboard the old admin embedded as the `stonks-dashboard`
// widget — rendered NATIVELY here instead. Every panel is one Plausible v2 query
// against `deco.lilstts.com/plausible`, proxied server-side so the backend key
// (`ONEDOLLAR_BACKEND_API_KEY`) never reaches the browser. This is the interim
// source for the dimensions the warehouse doesn't carry (visit duration, bounce
// rate, referrers, pages-by-pageview, full UTM); it is meant to be swapped for
// Deco Analytics once that covers them, so the front reads normalized rows and
// doesn't care which backend produced them.

const OD_API = "https://deco.lilstts.com/plausible";
const OD_TIMEOUT_MS = 12_000;

/** report → the Plausible metrics/dimension/order that build it. */
const OD_REPORTS: Record<
  string,
  { metrics: string[]; dimension?: string; order?: string }
> = {
  kpis: {
    metrics: [
      "visitors",
      "visits",
      "pageviews",
      "bounce_rate",
      "visit_duration",
    ],
  },
  timeseries: {
    metrics: [
      "pageviews",
      "visits",
      "visitors",
      "bounce_rate",
      "visit_duration",
    ],
  },
  pages: {
    metrics: ["pageviews", "visitors"],
    dimension: "event:page",
    order: "pageviews",
  },
  sources: {
    metrics: ["visitors"],
    dimension: "visit:referrer",
    order: "visitors",
  },
  countries: {
    metrics: ["visitors"],
    dimension: "visit:country",
    order: "visitors",
  },
  browsers: {
    metrics: ["visitors"],
    dimension: "visit:browser",
    order: "visitors",
  },
  os: { metrics: ["visitors"], dimension: "visit:os", order: "visitors" },
  devices: {
    metrics: ["visitors"],
    dimension: "visit:device",
    order: "visitors",
  },
  events: {
    metrics: ["visitors", "events"],
    dimension: "event:name",
    order: "events",
  },
  utm_campaign: {
    metrics: ["visitors", "events"],
    dimension: "visit:utm_campaign",
    order: "events",
  },
  utm_source: {
    metrics: ["visitors", "events"],
    dimension: "visit:utm_source",
    order: "events",
  },
  utm_medium: {
    metrics: ["visitors", "events"],
    dimension: "visit:utm_medium",
    order: "events",
  },
  utm_content: {
    metrics: ["visitors", "events"],
    dimension: "visit:utm_content",
    order: "events",
  },
  utm_term: {
    metrics: ["visitors", "events"],
    dimension: "visit:utm_term",
    order: "events",
  },
};

interface OdResult {
  dimensions: string[];
  metrics: number[];
}

/** One OneDollarStats (Plausible v2) query for `host`, the site's own hostname. */
async function readOneDollar(
  apiKey: string,
  host: string,
  spec: { metrics: string[]; order?: string },
  dimension: string | undefined,
  dateRange: [string, string],
  filters: unknown[] = [],
): Promise<OdResult[]> {
  const res = await fetch(OD_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      Accept: "application/json",
    },
    body: JSON.stringify({
      site_id: host,
      metrics: spec.metrics,
      date_range: dateRange,
      ...(dimension ? { dimensions: [dimension] } : {}),
      ...(spec.order ? { order_by: [[spec.order, "desc"]] } : {}),
      ...(filters.length ? { filters } : {}),
      pagination: { limit: 100, offset: 0 },
    }),
    signal: AbortSignal.timeout(OD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OneDollarStats ${res.status}`);
  const payload = (await res.json().catch(() => null)) as {
    results?: OdResult[];
  } | null;
  return payload?.results ?? [];
}

/** The window of equal length just before `since`, for trend deltas and the
 *  Compare overlay. Windows are inclusive, so it ends the day BEFORE `since`
 *  (ending at `since` would overlap the current period by one day). */
function previousWindow(since: string, days: number): [string, string] {
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  const dayMs = 86400000;
  return [
    toIsoDate(new Date(sinceMs - days * dayMs)),
    toIsoDate(new Date(sinceMs - dayMs)),
  ];
}

/** KPIs always compare (the ↓/↑ deltas); timeseries only when the user turned
 *  Compare on (the previous-period overlay). */
function wantsPrevious(c: Context, report: string): boolean {
  return (
    report === "kpis" ||
    (report === "timeseries" && c.req.query("compare") === "1")
  );
}

/** The site's hostnames as OneDollarStats indexes them (`www.` variant), busiest
 *  first — the values the audience host picker offers and the site_id queries
 *  run against. From the warehouse domain set (no Supabase). Deduped, so two
 *  warehouse hosts that map to the same OneDollar host collapse. */
async function siteOdHosts(slug: string): Promise<string[]> {
  const { since, until } = windowDates(90);
  const hosts = await siteHostnames(slug, since, until);
  return [...new Set(hosts.map(toOneDollarHostname))];
}

/**
 * Shared auth + tenancy + plan guard for every `/monitor/:site/*` route below:
 * a principal must be authenticated (also enforced by `resolveOrgFromPath`),
 * the org's plan must include `monitoring`, and the org must
 * own the site slug (404, not 403, so an unowned slug looks like a
 * non-existent one). Returns the resolved slug, or the error Response to
 * return as-is.
 *
 * This is where the `monitoring` plan gate lives, because the warehouse reads
 * are BFF routes rather than builtin tools — `requiresFeature` on defineTool
 * cannot reach them. One insertion here covers all four routes; the client gate
 * (`TabBody`) only closes the panel. Fails OPEN when the gateway has no answer.
 */
async function requireOwnedSite(
  c: Context<{ Variables: Variables }>,
): Promise<{ slug: string } | Response> {
  const ctx = c.get("studioContext");
  if (!isAuthenticated(ctx)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const org = requireOrganization(ctx);
  const site = c.req.param("site");
  if (!site) {
    return c.json({ error: "site is required" }, 400);
  }
  // Ownership FIRST, then the plan. The other order answered 403
  // "plan does not include monitoring" for a slug the org does not own, which
  // both leaks that the plan gate exists to an unowned-slug probe and costs a
  // gateway round trip to refuse a request that was a 404 anyway.
  const slug = site.toLowerCase();
  const owned = await ctx.storage.orgSites.isOwnedBy(slug, org.id);
  if (!owned) {
    return c.json({ error: "Site not found in organization" }, 404);
  }
  if (!(await orgHasFeature(ctx, org.id, "monitoring"))) {
    return c.json(
      {
        error: "This organization's plan does not include monitoring",
        code: "feature_not_in_plan",
      },
      403,
    );
  }
  return { slug };
}

/**
 * The site's production host: the domain its Deco Analytics registration or
 * the control-plane names, else the busiest one on deco's CDN. Null when none
 * is known.
 */
async function productionHost(
  slug: string,
  externalId: string | null,
): Promise<string | null> {
  if (externalId) {
    const config = await readExternalAnalyticsConfig(externalId);
    return typedHost(config?.domains?.[0]);
  }
  const registration = await readAnalyticsRegistration(slug);
  const host = "host" in registration ? registration.host : null;
  if (host) return typedHost(host);
  if (!isAnalyticsConfigured()) return null;
  const { since, until } = windowDates(90);
  const [busiest] = await siteHostnames(slug, since, until);
  return typedHost(busiest);
}

/**
 * Org-scoped monitor routes mounted at `/api/:org/monitor`. Direct-ClickHouse
 * reads, tenancy via `org_sites`, no control-plane and no Supabase. `cdn`,
 * `audience`, `hosts` and `onedollar` serve v7 sites; `site` serves Blocks v8
 * sites from their OpenTelemetry (`monitor-site.ts`).
 */
export const createMonitorRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  // GET /api/:org/monitor/sites?slugs=a,b — which of these slugs the org owns,
  // so the Monitor lists only projects whose site it can read. Answers only for
  // the slugs asked about, never the org's whole list: no more than probing
  // each `/:site` route would tell.
  app.get("/sites", async (c) => {
    const ctx = c.get("studioContext");
    if (!isAuthenticated(ctx)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const org = requireOrganization(ctx);
    const asked = new Set(
      (c.req.query("slugs") ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    if (asked.size === 0) return c.json({ owned: [] });
    const sites = await ctx.storage.orgSites.listByOrg(org.id);
    return c.json({
      owned: sites.map((s) => s.slug).filter((slug) => asked.has(slug)),
    });
  });

  // GET /api/:org/monitor/:site/cdn/data?view=&range= — one CDN view, tenant
  // scoped. `{ available:false }` (not an error) when the warehouse isn't wired
  // so the tab can show a configuration/empty state instead of failing.
  app.get("/:site/cdn/data", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;

    if (!isAnalyticsConfigured()) {
      return c.json({ available: false, error: "Monitor is not configured" });
    }

    const view = c.req.query("view") ?? "summary";
    if (!CDN_VIEWS.has(view)) {
      return c.json({ error: `unknown or unavailable view: ${view}` }, 400);
    }
    const range = c.req.query("range") ?? "7d";
    const window = resolveWindow(
      range,
      c.req.query("since"),
      c.req.query("until"),
    );
    if (!window) {
      return c.json({ error: `unknown range: ${range}` }, 400);
    }

    const { slug } = guard;
    const { since, until } = window;
    const filters = parseFilters(c.req.query("filters"));

    try {
      let data: unknown;
      switch (view) {
        case "summary":
          data = await querySummary(slug, since, until, filters);
          break;
        case "timeline":
          data = await queryTimeline(
            slug,
            since,
            until,
            window.granularity,
            filters,
          );
          break;
        case "cache-status":
          data = await queryCacheStatus(slug, since, until, filters);
          break;
        case "status-codes":
          data = await queryStatusCodes(slug, since, until, filters);
          break;
        case "top-paths":
          data = await queryTopPaths(
            slug,
            since,
            until,
            c.req.query("groupByPath") === "1",
            filters,
          );
          break;
        case "top-countries":
          data = await queryTopCountries(slug, since, until, filters);
          break;
      }
      return c.json({ available: true, view, range, data });
    } catch (err) {
      console.error(
        `[monitor] cdn ${view} query failed for site="${slug}":`,
        err,
      );
      return c.json({ error: "Failed to query monitor warehouse" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/site/data?view=&range=1h|24h|7d — the Blocks
  // v8 Monitor: the site's own OpenTelemetry (monitor-site.ts). Same guard as
  // the CDN views; every query is scoped to the slug the guard just checked.
  app.get("/:site/site/data", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;

    if (!isAnalyticsConfigured()) {
      return c.json({ available: false, error: "Monitor is not configured" });
    }

    const view = c.req.query("view") ?? "summary";
    if (!SITE_VIEWS.has(view)) {
      return c.json({ error: `unknown or unavailable view: ${view}` }, 400);
    }
    const range = c.req.query("range") ?? "24h";
    const now = Date.now();
    const window = resolveSiteWindow(range, now);
    if (!window) {
      return c.json({ error: `unknown range: ${range}` }, 400);
    }

    const { slug } = guard;
    try {
      const answer = await querySiteView(
        analyticsQuery,
        view,
        slug,
        window,
        now,
      );
      return c.json({
        available: true,
        view,
        range,
        window: {
          startMs: window.startMs,
          endMs: window.endMs,
          stepS: window.stepS,
        },
        ...answer,
      });
    } catch (err) {
      console.error(
        `[monitor] site ${view} query failed for site="${slug}":`,
        err,
      );
      return c.json({ error: "Failed to query monitor warehouse" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/site/events?range&kinds&levels&services&q&cursor
  // — the Logs tab: the site's own logs and spans, newest first
  // (monitor-site-events.ts). Same guard and warehouse as /site/data.
  app.get("/:site/site/events", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;

    if (!isAnalyticsConfigured()) {
      return c.json({ available: false, error: "Monitor is not configured" });
    }

    const window = resolveSiteWindow(c.req.query("range") ?? "24h", Date.now());
    if (!window) {
      return c.json({ error: `unknown range: ${c.req.query("range")}` }, 400);
    }
    let filters: ReturnType<typeof parseSiteEventFilters>;
    let cursor: ReturnType<typeof decodeSiteEventsCursor> | null;
    try {
      filters = parseSiteEventFilters({
        kinds: c.req.query("kinds"),
        levels: c.req.query("levels"),
        services: c.req.query("services"),
        q: c.req.query("q"),
      });
      const raw = c.req.query("cursor");
      cursor = raw ? decodeSiteEventsCursor(raw) : null;
    } catch (err) {
      if (err instanceof SiteEventsInputError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    const { slug } = guard;
    try {
      return c.json(
        await querySiteEvents(analyticsQuery, slug, window, filters, cursor),
      );
    } catch (err) {
      console.error(
        `[monitor] site events query failed for site="${slug}":`,
        err,
      );
      return c.json({ error: "Failed to query monitor warehouse" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/audience/data?view=&range= — the pageview /
  // visitor half (the native replacement for the old admin's OneDollarStats
  // "Analytics" tab). Same tenancy guard and shape as the CDN handler.
  app.get("/:site/audience/data", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;

    if (!isAnalyticsConfigured()) {
      return c.json({ available: false, error: "Monitor is not configured" });
    }

    const view = c.req.query("view") ?? "summary";
    if (!AUDIENCE_VIEWS.has(view)) {
      return c.json({ error: `unknown or unavailable view: ${view}` }, 400);
    }
    const range = c.req.query("range") ?? "7d";
    const window = resolveWindow(
      range,
      c.req.query("since"),
      c.req.query("until"),
    );
    if (!window) {
      return c.json({ error: `unknown range: ${range}` }, 400);
    }

    const { slug } = guard;
    const { since, until } = window;

    try {
      let data: unknown;
      switch (view) {
        case "summary":
          data = await queryAudienceSummary(slug, since, until);
          break;
        case "timeline":
          data = await queryAudienceTimeline(slug, since, until);
          break;
        case "top-sources":
          data = await queryAudienceBreakdown(slug, since, until, "utm_source");
          break;
        case "top-countries":
          data = await queryAudienceBreakdown(slug, since, until, "country");
          break;
        case "devices":
          data = await queryAudienceBreakdown(
            slug,
            since,
            until,
            "device_type",
          );
          break;
      }
      return c.json({ available: true, view, range, data });
    } catch (err) {
      console.error(
        `[monitor] audience ${view} query failed for site="${slug}":`,
        err,
      );
      return c.json({ error: "Failed to query monitor warehouse" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/pagespeed?strategy=mobile|desktop[&fresh=1] —
  // the home's PageSpeed Insights score. Not behind `requireOwnedSite`: a site
  // deco doesn't host is the org's through its project, not `org_sites`.
  app.get("/:site/pagespeed", async (c) => {
    const ctx = c.get("studioContext");
    if (!isAuthenticated(ctx)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const org = requireOrganization(ctx);
    const slug = c.req.param("site").toLowerCase();
    const access = await analyticsAccess(ctx, org.id, slug);
    if (access?.kind === "error") {
      return c.json({ error: "Failed to look up the site" }, 502);
    }
    if (!access) {
      return c.json({ error: "Site not found in organization" }, 404);
    }
    if (!(await orgHasFeature(ctx, org.id, "monitoring"))) {
      return c.json(
        {
          error: "This organization's plan does not include monitoring",
          code: "feature_not_in_plan",
        },
        403,
      );
    }
    const asked = c.req.query("strategy");
    const strategy = PAGESPEED_STRATEGIES.find((s) => s === asked);
    if (!strategy) {
      return c.json({ error: "strategy must be mobile or desktop" }, 400);
    }
    const answer = (result: PageSpeedResult) => c.json(result);
    const apiKey = getSettings().pageSpeedApiKey;
    // The tab asks only when the public config says there is a key.
    if (!apiKey) return c.json({ error: "PageSpeed is not configured" }, 503);
    try {
      const host = await productionHost(
        slug,
        access.kind === "external" ? access.siteId : null,
      );
      if (!host) return answer({ status: "failed", reason: "no_domain" });
      return answer(
        await readPageSpeed(host, strategy, {
          apiKey,
          fresh: c.req.query("fresh") === "1",
        }),
      );
    } catch (err) {
      console.error(`[monitor] pagespeed failed for site="${slug}":`, err);
      return c.json({ error: "Failed to read the page speed" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/hosts — the site's hostnames (OneDollar site_id
  // candidates, busiest first) for the audience host picker. `{ available:false }`
  // when OneDollarStats isn't wired. The first entry is the default selection.
  app.get("/:site/hosts", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;
    const { slug } = guard;
    // Hostnames come from the CDN warehouse, so this works whenever the
    // warehouse is wired — independent of OneDollarStats (the subtitle needs it
    // even on Performance-only deployments).
    if (!isAnalyticsConfigured()) {
      return c.json({ available: false, hosts: [] });
    }
    try {
      const hosts = await siteOdHosts(slug);
      return c.json({ available: true, hosts });
    } catch (err) {
      console.error(`[monitor] hosts failed for site="${slug}":`, err);
      return c.json({ available: true, hosts: [] });
    }
  });

  // GET /api/:org/monitor/:site/onedollar?report=&range=&host= — one
  // OneDollarStats (Plausible) audience report, proxied so the backend key stays
  // server-side. The full old-admin Analytics dashboard, native: kpis (with a
  // previous-period comparison for trend deltas), timeseries, pages, sources,
  // countries, browsers, os, devices, events, utm_*. `host` picks which of the
  // site's hostnames to read; it is VALIDATED against the site's own host set so
  // a client can never name another tenant's site_id.
  app.get("/:site/onedollar", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;
    const { slug } = guard;

    const apiKey = getSettings().oneDollarStatsApiKey;
    if (!apiKey) {
      return c.json({
        available: false,
        error: "OneDollarStats not configured",
      });
    }

    const report = c.req.query("report") ?? "kpis";
    const spec = OD_REPORTS[report];
    if (!spec) {
      return c.json({ error: `unknown report: ${report}` }, 400);
    }
    const range = c.req.query("range") ?? "7d";
    const window = resolveWindow(
      range,
      c.req.query("since"),
      c.req.query("until"),
    );
    if (!window) {
      return c.json({ error: `unknown range: ${range}` }, 400);
    }

    const odHosts = await siteOdHosts(slug);
    const requested = c.req.query("host");
    // Only honor a requested host the site actually owns — never a client-named
    // arbitrary site_id.
    const host =
      requested && odHosts.includes(requested) ? requested : odHosts[0];
    if (!host) {
      return c.json({ available: true, report, range, results: [] });
    }

    const { since, until } = window;
    const dimension =
      report === "timeseries"
        ? window.granularity === "hourly"
          ? "time:hour"
          : "time:day"
        : spec.dimension;

    // Translate the shared filter model to Plausible v2 filters. Field → the
    // Plausible dimension it targets; unknown fields are dropped.
    const OD_FIELD_DIM: Record<string, string> = {
      page: "event:page",
      source: "visit:referrer",
      referrer: "visit:referrer",
      country: "visit:country",
      browser: "visit:browser",
      os: "visit:os",
      device: "visit:device",
      utm_campaign: "visit:utm_campaign",
      utm_source: "visit:utm_source",
      utm_medium: "visit:utm_medium",
      utm_content: "visit:utm_content",
      utm_term: "visit:utm_term",
    };
    const OD_OP: Record<string, string> = {
      equals: "is",
      not_equals: "is_not",
      contains: "contains",
      not_contains: "contains_not",
    };
    const plausibleFilters = parseFilters(c.req.query("filters"))
      .map((f) => {
        const dim = OD_FIELD_DIM[f.field];
        const op = OD_OP[f.op];
        return dim && op ? [op, dim, [f.value]] : null;
      })
      .filter(Boolean);

    const runOd = (dateRange: [string, string]) =>
      readOneDollar(apiKey, host, spec, dimension, dateRange, plausibleFilters);

    try {
      // For KPIs, also read the immediately-preceding window of equal length so
      // the cards can show trend deltas (the ↓/↑ % the old admin shows).
      const results = await runOd([since, until]);
      let previous: OdResult[] | undefined;
      if (wantsPrevious(c, report)) {
        previous = await runOd(previousWindow(since, window.days)).catch(
          () => undefined,
        );
      }
      return c.json({
        available: true,
        report,
        range,
        host,
        metrics: spec.metrics,
        results,
        ...(previous ? { previous } : {}),
      });
    } catch (err) {
      console.error(
        `[monitor] onedollar ${report} failed for host="${host}":`,
        err,
      );
      return c.json({ error: "Failed to reach OneDollarStats" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/deco?report=&range=&tz= — the same audience
  // reports from the site's Deco Analytics, read from the org's customer lake,
  // so the dashboard offers it next to OneDollarStats. No filters or host:
  // each breakdown is its own aggregate, and a registration covers all the
  // site's domains.
  app.get("/:site/deco", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;
    if (!isCustomerLakeConfigured()) return c.json({ available: false });

    const report = c.req.query("report") ?? "kpis";
    if (!OD_REPORTS[report]) {
      return c.json({ error: `unknown report: ${report}` }, 400);
    }
    const range = c.req.query("range") ?? "7d";
    const window = resolveWindow(
      range,
      c.req.query("since"),
      c.req.query("until"),
    );
    if (!window) {
      return c.json({ error: `unknown range: ${range}` }, 400);
    }
    const tz = c.req.query("tz") ?? "UTC";
    if (!isTimezone(tz)) return c.json({ error: "unknown tz" }, 400);

    const ctx = c.get("studioContext");
    const organizationId = requireOrganization(ctx).id;
    const registration = await ownedAnalyticsSiteId(
      ctx,
      organizationId,
      guard.slug,
    );
    if (registration.status === "error") {
      return c.json({ error: "Failed to resolve analytics registration" }, 502);
    }
    if (registration.status === "unregistered") {
      return c.json({ available: false });
    }
    const siteId = registration.id;

    const read = (w: { since: string; until: string }) =>
      loadDecoAudience(
        organizationId,
        siteId,
        report,
        { ...w, granularity: window.granularity },
        tz,
      );
    try {
      const results = await read(window);
      let previous: OdResult[] | undefined;
      if (wantsPrevious(c, report)) {
        const [since, until] = previousWindow(window.since, window.days);
        previous = await read({ since, until }).catch(() => undefined);
      }
      return c.json({
        available: true,
        report,
        range,
        results,
        ...(previous ? { previous } : {}),
      });
    } catch (err) {
      console.error(`[monitor] deco ${report} failed for ${guard.slug}:`, err);
      return c.json({ error: "Failed to read Deco Analytics" }, 502);
    }
  });

  // GET /api/:org/monitor/:site/audience?view=&range=[&trafficSite=][&source=]
  // — the Monitor's audience reads in one shape (web `audience-contract.ts`),
  // whole UTC days. The site's Deco Analytics (org customer lake) answers when
  // it's registered, else OneDollarStats; `source` asks for one of them.
  // `trafficSite` reads another slug the org owns (a project's analytics
  // override). `no-source` when neither has the site.
  app.get("/:site/audience", async (c) => {
    const guard = await requireOwnedSite(c);
    if (guard instanceof Response) return guard;
    const view = c.req.query("view") ?? "summary";
    if (!Object.hasOwn(AUDIENCE_REPORTS, view)) {
      return c.json({ error: `unknown view: ${view}` }, 400);
    }
    const report = AUDIENCE_REPORTS[view] as string;
    const range = c.req.query("range") ?? "7d";
    const window = Object.hasOwn(AUDIENCE_RANGE_WINDOW, range)
      ? resolveWindow(
          AUDIENCE_RANGE_WINDOW[range] as string,
          undefined,
          undefined,
        )
      : null;
    if (!window) return c.json({ error: `unknown range: ${range}` }, 400);
    const source = c.req.query("source");
    if (source && source !== "deco-analytics" && source !== "onedollar") {
      return c.json({ error: `unknown source: ${source}` }, 400);
    }

    const ctx = c.get("studioContext");
    const organizationId = requireOrganization(ctx).id;
    const traffic = c.req.query("trafficSite")?.toLowerCase() ?? guard.slug;
    if (
      traffic !== guard.slug &&
      !(await ctx.storage.orgSites.isOwnedBy(traffic, organizationId))
    ) {
      return c.json({ error: "Site not found in organization" }, 404);
    }

    let read:
      | ((w: { since: string; until: string }) => Promise<OdResult[]>)
      | null = null;
    let answered: "deco-analytics" | "onedollar" = "deco-analytics";
    if (source !== "onedollar" && isCustomerLakeConfigured()) {
      const registration = await ownedAnalyticsSiteId(
        ctx,
        organizationId,
        traffic,
      );
      if (registration.status === "error") {
        return c.json(
          { error: "Failed to resolve analytics registration" },
          502,
        );
      }
      if (registration.status === "registered") {
        read = (w) =>
          loadDecoAudience(
            organizationId,
            registration.id,
            report,
            { ...w, granularity: window.granularity },
            "UTC",
          );
      }
    }
    const apiKey = getSettings().oneDollarStatsApiKey;
    if (!read && source !== "deco-analytics" && apiKey) {
      let host: string | undefined;
      try {
        [host] = await siteOdHosts(traffic);
      } catch (err) {
        console.error(`[monitor] audience hosts failed for ${traffic}:`, err);
        return c.json({ error: "Failed to read audience data" }, 502);
      }
      const spec = OD_REPORTS[report];
      if (host && spec) {
        answered = "onedollar";
        const dimension =
          report === "timeseries"
            ? window.granularity === "hourly"
              ? "time:hour"
              : "time:day"
            : spec.dimension;
        read = (w) =>
          readOneDollar(apiKey, host, spec, dimension, [w.since, w.until]);
      }
    }
    if (!read) return c.json({ available: false, reason: "no-source" });

    try {
      const [since, until] = previousWindow(window.since, window.days);
      const [rows, previous] = await Promise.all([
        read(window),
        view === "summary"
          ? read({ since, until }).catch(() => null)
          : Promise.resolve(null),
      ]);
      return c.json({
        available: true,
        source: answered,
        range,
        window: { kind: "calendar", since: window.since, until: window.until },
        data: toAudienceData(view, rows, previous, answered),
      });
    } catch (err) {
      console.error(`[monitor] audience ${view} failed for ${traffic}:`, err);
      return c.json({ error: "Failed to read audience data" }, 502);
    }
  });

  return app;
};
