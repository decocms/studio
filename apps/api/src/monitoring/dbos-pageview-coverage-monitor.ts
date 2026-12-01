/**
 * DBOS scheduled sweep, once a day: for every legacy site an org owns, judge
 * yesterday's (UTC) pageviews per request against the 14 days before
 * (`pageview-coverage.ts`) and open an alert in the owning org for each site
 * that crossed into `alert`. It catches a site whose requests held while its
 * pageviews fell to about zero, which is what shipping without the analytics
 * tag looks like.
 *
 * Reads the usage the Infra Billing page reads (warehouse requests,
 * OneDollarStats pageviews) and writes nothing but alerts. Keeps no state of
 * its own: the crossing is read from the day before, and `openOnce` keys the
 * alert on the judged day, so a replayed run opens it once.
 *
 * Scheduled only when `PAGEVIEW_COVERAGE_MONITOR` is `log` or `alert`.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import {
  PAGEVIEW_COVERAGE_ALERT_SOURCE,
  PAGEVIEW_COVERAGE_RULE,
} from "@decocms/shared/alerts";
import { mapBounded } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { getSiteDailyUsage, siteRequestsOn } from "@/deco-legacy/infra-billing";
import { getSettings } from "@/settings";
import { AlertStorage } from "@/storage/alerts";
import type { Database } from "@/storage/types";
import { emitAlertsUpdated } from "@/tools/alerts/events";
import {
  type CoverageAlert,
  type CoverageDay,
  coverageAlerts,
  PAGEVIEW_COVERAGE_DEFAULTS,
  shiftDate,
} from "./pageview-coverage";

/** 06:20 UTC: yesterday is complete in the warehouse, and off the 5-minute monitors' ticks. */
const PAGEVIEW_COVERAGE_CRONTAB = "20 6 * * *";

/** Sites whose usage is read at once. Each is a few warehouse queries and a pageview read per host. */
const SITE_READ_CONCURRENCY = 4;

/**
 * The first pass keeps sites with this share of the alert's request floor in
 * CDN requests alone: shared-infra requests are added only on the full read.
 */
const PREFILTER_SHARE = 0.1;

interface OwnedSite {
  slug: string;
  organizationId: string;
  orgSlug: string;
}

interface SiteAlert extends OwnedSite {
  alert: CoverageAlert;
}

let runtime: { db: Kysely<Database> } | null = null;

/** Wire deps for the workflow body. Safe to call before `DBOS.launch()`. */
export function setPageviewCoverageMonitorRuntime(rt: {
  db: Kysely<Database>;
}): void {
  runtime = rt;
}

function requireDb(): Kysely<Database> {
  if (!runtime) {
    throw new Error(
      "[pageview-coverage] runtime not initialized — setPageviewCoverageMonitorRuntime() must run before the workflow fires",
    );
  }
  return runtime.db;
}

async function loadOwnedSites(): Promise<OwnedSite[]> {
  return requireDb()
    .selectFrom("org_sites as s")
    .innerJoin("organization as o", "o.id", "s.organization_id")
    .select(["s.slug", "o.id as organizationId", "o.slug as orgSlug"])
    .orderBy("s.slug")
    .execute();
}

/**
 * Judges every owned site on `date` and returns the ones to alert for. One
 * step: the fleet-wide check needs every site's verdict before any alerts.
 */
async function judgeSites(date: string): Promise<{
  judged: number;
  fleetWide: boolean;
  alerts: SiteAlert[];
}> {
  const owned = await loadOwnedSites();
  const requests = await siteRequestsOn(
    owned.map((s) => s.slug),
    date,
  );
  const floor = PAGEVIEW_COVERAGE_DEFAULTS.minRequests * PREFILTER_SHARE;
  const candidates = owned.filter((s) => (requests.get(s.slug) ?? 0) >= floor);

  // The baseline, the day before (for the crossing) and the judged day. Ends
  // on today so the judged day is never the range's last, partial, day.
  const since = shiftDate(date, -(PAGEVIEW_COVERAGE_DEFAULTS.baselineDays + 1));
  const until = shiftDate(date, 1);
  const usage = await mapBounded(
    candidates,
    SITE_READ_CONCURRENCY,
    async (site) => {
      try {
        return await getSiteDailyUsage(site.slug, since, until);
      } catch (err) {
        console.warn(`[pageview-coverage] ${site.slug} read failed`, err);
        return null;
      }
    },
  );

  const days = new Map<string, CoverageDay[]>();
  candidates.forEach((site, i) => {
    const u = usage[i];
    if (u) days.set(site.slug, u);
  });
  const bySlug = new Map(candidates.map((s) => [s.slug, s]));
  const { fleetWide, alerts } = coverageAlerts(days, date);
  return {
    judged: days.size,
    fleetWide,
    alerts: alerts.map((alert) => ({ ...bySlug.get(alert.site)!, alert })),
  };
}

const pct = (n: number) => `${(n * 100).toFixed(2)} %`;
const round = (n: number) => Math.round(n).toLocaleString("en-US");

function pageviewCoverageTitle(site: string, date: string): string {
  return `Pageviews stopped on ${site} on ${date} while its requests held`;
}

function pageviewCoverageBody({ verdict: v }: CoverageAlert): string {
  return (
    `${round(v.pageviews)} pageviews on ${round(v.requests)} requests ` +
    `(${pct(v.ratio)} per request) vs ${pct(v.baselineRatio)} over the 14 days before, ` +
    `when it saw a median of ${round(v.baselinePageviews)} pageviews a day. ` +
    "The site most likely stopped rendering its analytics script: check the last deploy or stack migration."
  );
}

async function openAlerts(date: string, alerts: SiteAlert[]): Promise<number> {
  const storage = new AlertStorage(requireDb());
  let opened = 0;
  for (const a of alerts) {
    const alert = await storage.openOnce({
      organizationId: a.organizationId,
      source: PAGEVIEW_COVERAGE_ALERT_SOURCE,
      subjectId: a.slug,
      rule: PAGEVIEW_COVERAGE_RULE,
      title: pageviewCoverageTitle(a.slug, date),
      body: pageviewCoverageBody(a.alert),
      link: `/${encodeURIComponent(a.orgSlug)}/settings/infra-billing`,
      createdAt: new Date(`${date}T00:00:00Z`),
    });
    if (alert) {
      opened++;
      emitAlertsUpdated(a.organizationId, alert.id);
    }
  }
  return opened;
}

async function pageviewCoverageWorkflowFn(
  scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const date = shiftDate(scheduledTime.toISOString().slice(0, 10), -1);
  const result = await DBOS.runStep(() => judgeSites(date), {
    name: "judgeSites",
  });
  for (const a of result.alerts) {
    const v = a.alert.verdict;
    console.log("[pageview-coverage] site lost its pageviews", {
      date,
      site: a.slug,
      organizationId: a.organizationId,
      requests: v.requests,
      pageviews: v.pageviews,
      ratio: v.ratio,
      baselineRatio: v.baselineRatio,
    });
  }
  console.log("[pageview-coverage] judged", {
    date,
    sites: result.judged,
    fleetWide: result.fleetWide,
    alerts: result.alerts.length,
  });
  if (getSettings().pageviewCoverageMonitor !== "alert") return;
  if (result.alerts.length === 0) return;
  await DBOS.runStep(() => openAlerts(date, result.alerts), {
    name: "openAlerts",
  });
}

let registeredWorkflow: typeof pageviewCoverageWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerPageviewCoverageMonitorWorkflow(): void {
  if (registeredWorkflow) return;
  registeredWorkflow = DBOS.registerWorkflow(pageviewCoverageWorkflowFn, {
    name: "pageviewCoverageMonitorWorkflow",
  });
  DBOS.registerScheduled(registeredWorkflow, {
    name: "pageviewCoverageMonitorWorkflow",
    crontab: PAGEVIEW_COVERAGE_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
