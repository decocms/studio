/**
 * What the worker memory sweep reads from `customer_lake.worker_memory_hourly`:
 * the org's sites with recent Worker traffic, and one site's overflow counts
 * for the judged hour and the hour before it (to alert on the crossing, not
 * every hour an incident lasts). Runs as the org's own lake user, so the row
 * policy keeps it to the org's sites.
 *
 * The table is populated by the Cloudflare → lake ingestion (a later PR). Until
 * then the sweep is gated off (`workerMemoryMonitorEnabled`), so this never
 * queries a table that is not there yet.
 */

import { queryCustomerLake } from "../customer-lake/client";

const AT = "{at:DateTime64(3, 'UTC')}";
const START = "{start:DateTime64(3, 'UTC')}";

const SITES_SQL = `
  SELECT site_id FROM customer_lake.worker_memory_hourly FINAL
  WHERE hour >= ${AT} - INTERVAL 1 DAY AND hour < ${AT}
  GROUP BY site_id`;

// The judged hour and the one before it, keyed by how many hours back they are.
const HOURS_SQL = `
  SELECT dateDiff('hour', hour, ${START}) AS hours_ago,
    sum(overflows) AS overflows, sum(requests) AS requests
  FROM customer_lake.worker_memory_hourly FINAL
  WHERE site_id = {site:String}
    AND hour <= ${START} AND hour >= ${START} - INTERVAL 1 HOUR
  GROUP BY hours_ago`;

const NEWEST_SQL = `
  SELECT toUnixTimestamp(max(hour)) AS newest FROM customer_lake.worker_memory_hourly
  WHERE hour >= ${AT} - INTERVAL 1 DAY AND hour <= ${AT}`;

const toLake = (at: Date) =>
  at.toISOString().replace("T", " ").replace("Z", "");

export async function listMemorySites(
  organizationId: string,
  at: Date,
): Promise<string[]> {
  const rows = await queryCustomerLake(organizationId, SITES_SQL, {
    at: toLake(at),
  });
  return rows.map((r) => String(r.site_id));
}

/** One sweep's newest memory-lake hour, shared across its org steps. */
let newest: { at: number; hour: Promise<number> } | null = null;

/**
 * Whether the memory lake holds an hour after `hourStart` for any of the orgs'
 * sites: an hour judged before the ingestion wrote it would read as zero
 * overflows and quietly never alert. Read across every org so a site that went
 * quiet can't hold back another's alert.
 */
export async function memoryLakeHasPassed(
  organizationIds: readonly string[],
  at: Date,
  hourStart: Date,
): Promise<boolean> {
  if (newest?.at !== at.getTime()) {
    const read = (id: string) =>
      queryCustomerLake(id, NEWEST_SQL, { at: toLake(at) }).then(
        ([row]) => Number(row?.newest ?? 0) * 1000,
        () => 0,
      );
    newest = {
      at: at.getTime(),
      hour: Promise.all(organizationIds.map(read)).then((hs) =>
        Math.max(0, ...hs),
      ),
    };
  }
  return (await newest.hour) > hourStart.getTime();
}

export interface MemoryHour {
  overflows: number;
  requests: number;
}

/** The judged hour's overflow count and requests, and the hour before it. */
export async function loadMemoryHours(
  organizationId: string,
  siteId: string,
  hourStart: Date,
): Promise<{ now: MemoryHour; before: MemoryHour }> {
  const rows = await queryCustomerLake(organizationId, HOURS_SQL, {
    start: toLake(hourStart),
    site: siteId,
  });
  const by = new Map<number, MemoryHour>();
  for (const r of rows) {
    by.set(Number(r.hours_ago), {
      overflows: Number(r.overflows),
      requests: Number(r.requests),
    });
  }
  const zero: MemoryHour = { overflows: 0, requests: 0 };
  return { now: by.get(0) ?? zero, before: by.get(1) ?? zero };
}
