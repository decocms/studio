/**
 * Pageviews for legacy deco.cx sites, from the warehouse view the invoice
 * reads. It takes the larger of the legacy tracker (OneDollarStats) and Deco
 * Analytics per site and day, never the sum, so a site counts the same here as
 * on its bill, whichever tracker it runs.
 */

import { analyticsQuery, isAnalyticsConfigured } from "./clickhouse-analytics";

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
  // `pageviews_total`, not `pageviews`: ClickHouse resolves a repeated name to
  // the alias and nests sum() inside sum() (code 184).
  const rows = await analyticsQuery<{
    bucket: string;
    pageviews_total: string | number;
  }>(
    `SELECT toString(date) AS bucket,
            sum(pageviews) AS pageviews_total
       FROM default.view_site_pageviews_daily
      WHERE site_id IN (SELECT id FROM default.dim_sites WHERE name IN ({sites:Array(String)}))
        AND date >= {since:Date} AND date <= {until:Date}
      GROUP BY date`,
    { sites: siteSlugs, since, until },
  );
  return new Map(rows.map((r) => [r.bucket, Number(r.pageviews_total)]));
}

/**
 * The same, for a page that bills on it: null when there is no source or the
 * read failed, so the caller can tell that from zero pageviews.
 */
export async function pageviewsByDayOrNull(
  siteSlugs: string[],
  since: string,
  until: string,
): Promise<Map<string, number> | null> {
  if (!isAnalyticsConfigured()) return null;
  try {
    return await pageviewsByDay(siteSlugs, since, until);
  } catch (err) {
    console.error("[deco-legacy] pageviews read failed:", err);
    return null;
  }
}
