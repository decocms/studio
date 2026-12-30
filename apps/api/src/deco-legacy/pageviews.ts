/**
 * Pageviews for legacy deco.cx sites, from the warehouse, by the rule the
 * invoice uses (`default.view_site_pageviews_daily`): per site and day, the
 * larger of the legacy tracker (OneDollarStats) and Deco Analytics, never the
 * sum, unless `dim_pageview_source` pins the site to one of them.
 *
 * The rule is repeated here because the view cannot serve a page: site and date
 * filters do not pass its FULL JOIN, so one site costs a scan of every site.
 */

import { analyticsQuery, isAnalyticsConfigured } from "./clickhouse-analytics";

// Aliases never reuse a column name: ClickHouse resolves a repeated name to the
// alias, which nests one sum() inside another (code 184).
const SITES =
  "site_id IN (SELECT id FROM default.dim_sites WHERE name IN ({sites:Array(String)}))";
const PAGEVIEWS_BY_DAY_SQL = `
SELECT toString(day) AS bucket, sum(counted) AS pageviews_total
  FROM (
    SELECT m.day AS day,
           multiIf(o.forced = 'legacy', m.legacy_pv,
                   o.forced = 'deco', m.deco_pv,
                   greatest(m.legacy_pv, m.deco_pv)) AS counted
      FROM (
        SELECT site, day, sum(legacy) AS legacy_pv, sum(deco) AS deco_pv
          FROM (
            SELECT site_id AS site, date AS day,
                   sum(events) AS legacy, toUInt64(0) AS deco
              FROM default.fact_analytics_daily_view
             WHERE ${SITES}
               AND type = 'PageView'
               AND date >= {since:Date} AND date <= {until:Date}
             GROUP BY site, day
            UNION ALL
            SELECT site_id AS site, toDate(utc_hour) AS day,
                   toUInt64(0) AS legacy, sum(pageviews) AS deco
              FROM default.fact_deco_analytics_pageviews_hourly FINAL
             WHERE ${SITES}
               AND site_id_source = 'host'
               AND toDate(utc_hour) >= {since:Date} AND toDate(utc_hour) <= {until:Date}
             GROUP BY site, day
          )
         GROUP BY site, day
      ) AS m
      ASOF LEFT JOIN (
        SELECT site_id AS site, from_date, toString(source) AS forced
          FROM default.dim_pageview_source FINAL
      ) AS o ON m.site = o.site AND m.day >= o.from_date
  )
 GROUP BY day`;

/**
 * Daily pageviews summed across `siteSlugs`, as date ("YYYY-MM-DD") → count.
 * Days without pageviews are absent. Throws when the read fails.
 */
export async function pageviewsByDay(
  siteSlugs: string[],
  since: string,
  until: string,
): Promise<Map<string, number>> {
  if (siteSlugs.length === 0) return new Map();
  const rows = await analyticsQuery<{
    bucket: string;
    pageviews_total: string | number;
  }>(PAGEVIEWS_BY_DAY_SQL, { sites: siteSlugs, since, until });
  return new Map(rows.map((r) => [r.bucket, Number(r.pageviews_total)]));
}

/**
 * The same, for a page that bills on it: null when no tracker has a row for the
 * period, there is no warehouse, or the read failed. None of those is zero.
 */
export async function pageviewsByDayOrNull(
  siteSlugs: string[],
  since: string,
  until: string,
): Promise<Map<string, number> | null> {
  if (!isAnalyticsConfigured()) return null;
  try {
    const days = await pageviewsByDay(siteSlugs, since, until);
    return days.size > 0 ? days : null;
  } catch (err) {
    console.error("[deco-legacy] pageviews read failed:", err);
    return null;
  }
}
