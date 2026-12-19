/**
 * DBOS scheduled sweep over the orgs' sites' Worker memory: every 5 minutes,
 * for each org with a site and the `monitoring` plan feature, judge each of its
 * sites' last complete hour and open an alert when the hour's `exceededMemory`
 * overflow count crosses a rule's threshold (`worker-memory-alerts.ts`).
 *
 * Keeps no state of its own: the crossing is read from the hour before, and
 * `openOnce` keys the alert on the judged hour, so a replayed tick, the next
 * tick in the same hour, or an ack in between opens it once. An incident that
 * lasts several hours alerts on the hour it starts, not on every hour it lasts.
 *
 * Off unless the customer lake is configured AND `workerMemoryMonitorEnabled`:
 * the lake table is written by the Cloudflare → lake ingestion (a later PR),
 * so the gate keeps the sweep from querying a table that is not there yet.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import {
  WORKER_MEMORY_ALERT_SOURCE,
  WORKER_MEMORY_RULES,
  type WorkerMemoryThresholds,
} from "@decocms/shared/alerts";
import type { Kysely } from "kysely";
import type { OpenedAlert } from "@/automations/automation-event-dispatcher";
import { orgHasFeatureAsUser } from "@/core/plan-feature-gate";
import { isCustomerLakeConfigured } from "@/customer-lake/client";
import { getSettings } from "@/settings";
import { AlertStorage } from "@/storage/alerts";
import type { Database } from "@/storage/types";
import {
  dispatchAlertsOpened,
  emitAlertsUpdated,
  openedAlert,
} from "@/tools/alerts/events";
import { judgedHour, loadOrgTimezone } from "./traffic-lake";
import { siteNames } from "./traffic-alerts";
import {
  loadWorkerMemoryThresholds,
  memoryAlertBody,
  memoryAlertLink,
  memoryAlertTitle,
} from "./worker-memory-alerts";
import {
  loadMemoryHours,
  listMemorySites,
  type MemoryHour,
  memoryLakeHasPassed,
} from "./worker-memory-lake";

// Two minutes off the traffic monitor's ticks, so the two don't stack.
const MEMORY_MONITOR_CRONTAB = "3,8,13,18,23,28,33,38,43,48,53,58 * * * *";

/** Orgs whose sites are read at once. */
const ORGS_PER_BATCH = 10;

interface MonitoredOrg {
  organizationId: string;
  slug: string;
}

let runtime: { db: Kysely<Database> } | null = null;

/** Wire deps for the workflow body. Safe to call before `DBOS.launch()`. */
export function setMemoryMonitorRuntime(rt: { db: Kysely<Database> }): void {
  runtime = rt;
}

function requireDb(): Kysely<Database> {
  if (!runtime) {
    throw new Error(
      "[memory-monitor] runtime not initialized — setMemoryMonitorRuntime() must run before the workflow fires",
    );
  }
  return runtime.db;
}

/** Whether the hour's overflows cross a rule, judged only with enough requests. */
function crosses(
  hour: MemoryHour,
  thresholds: WorkerMemoryThresholds,
  rule: (typeof WORKER_MEMORY_RULES)[number],
): boolean {
  const { threshold, minVolume } = thresholds[rule];
  return hour.requests >= minVolume && hour.overflows >= threshold;
}

/** Orgs with a site, each with an owner to read its plan as. */
async function loadMonitoredOrgs(): Promise<MonitoredOrg[]> {
  if (
    !isCustomerLakeConfigured() ||
    !getSettings().workerMemoryMonitorEnabled
  ) {
    return [];
  }
  const rows = await requireDb()
    .selectFrom("org_sites as s")
    .innerJoin("organization as o", "o.id", "s.organization_id")
    .innerJoin("member as m", "m.organizationId", "o.id")
    .select(["o.id", "o.slug", "m.userId", "m.role"])
    .distinct()
    .orderBy("o.id")
    .execute();
  const owners = new Map<string, { slug: string; userId: string }>();
  for (const r of rows) {
    if (owners.has(r.id)) continue;
    if (r.role.split(",").some((x) => x === "owner" || x === "admin")) {
      owners.set(r.id, { slug: r.slug, userId: r.userId });
    }
  }
  const orgs = [...owners];
  const allowed = await Promise.all(
    orgs.map(([id, o]) =>
      orgHasFeatureAsUser(o.userId, id, "monitoring").catch(() => false),
    ),
  );
  return orgs
    .filter((_, i) => allowed[i])
    .map(([organizationId, o]) => ({ organizationId, slug: o.slug }));
}

/**
 * One org's sites, folded to a result — the step body must never throw.
 * `dispatch` is the hour's alerts, opened by this tick or an earlier one.
 */
async function evaluateOrg(
  { organizationId, slug }: MonitoredOrg,
  at: Date,
  allOrgIds: readonly string[],
): Promise<{
  organizationId: string;
  opened: number;
  dispatch: OpenedAlert[];
  error?: string;
}> {
  const dispatch: OpenedAlert[] = [];
  try {
    const sites = await listMemorySites(organizationId, at);
    if (sites.length === 0) return { organizationId, opened: 0, dispatch };
    const db = requireDb();
    const alerts = new AlertStorage(db);
    const timezone = await loadOrgTimezone(organizationId);
    const { hour, hourStart } = judgedHour(at, timezone);
    if (!(await memoryLakeHasPassed(allOrgIds, at, hourStart))) {
      console.log("[memory-monitor] lake behind the judged hour", {
        organizationId,
        hour: hourStart.toISOString(),
      });
      return { organizationId, opened: 0, dispatch };
    }
    const thresholds = await loadWorkerMemoryThresholds(alerts, organizationId);
    let names: Map<string, string> | null = null;
    let opened = 0;
    for (const site of sites) {
      const { now, before } = await loadMemoryHours(
        organizationId,
        site,
        hourStart,
      );
      for (const rule of WORKER_MEMORY_RULES) {
        if (
          !crosses(now, thresholds, rule) ||
          crosses(before, thresholds, rule)
        ) {
          continue;
        }
        names ??= await siteNames(db, organizationId, sites);
        const verdict = {
          hour,
          overflows: now.overflows,
          requests: now.requests,
        };
        const input = {
          organizationId,
          source: WORKER_MEMORY_ALERT_SOURCE,
          subjectId: site,
          rule,
          title: memoryAlertTitle(rule, names.get(site) ?? site, verdict),
          body: memoryAlertBody(verdict),
          link: memoryAlertLink(slug, hourStart, timezone),
          createdAt: hourStart,
        };
        const alert = await alerts.openOnce(input);
        console.log("[memory-monitor] alert", {
          organizationId,
          site,
          rule,
          hour: hourStart.toISOString(),
          overflows: now.overflows,
          requests: now.requests,
          opened: !!alert,
        });
        if (alert) {
          opened++;
          emitAlertsUpdated(organizationId, alert.id);
        }
        const ofHour = alert ?? (await alerts.openedAt(input));
        if (ofHour) dispatch.push(openedAlert(organizationId, ofHour));
      }
    }
    return { organizationId, opened, dispatch };
  } catch (err) {
    return {
      organizationId,
      opened: 0,
      dispatch,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function memoryMonitorWorkflowFn(
  scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const orgs = await DBOS.runStep(loadMonitoredOrgs, {
    name: "loadMonitoredOrgs",
  });
  const orgIds = orgs.map((o) => o.organizationId);
  const dispatch: OpenedAlert[] = [];
  for (let i = 0; i < orgs.length; i += ORGS_PER_BATCH) {
    const results = await Promise.all(
      orgs.slice(i, i + ORGS_PER_BATCH).map((org) =>
        DBOS.runStep(() => evaluateOrg(org, scheduledTime, orgIds), {
          name: `evaluateOrgMemory:${org.organizationId}`,
        }),
      ),
    );
    for (const r of results) {
      dispatch.push(...r.dispatch);
      if (r.error) {
        console.warn(
          `[memory-monitor] org ${r.organizationId} failed: ${r.error}`,
        );
      }
    }
  }
  if (dispatch.length === 0) return;
  try {
    await DBOS.runStep(() => dispatchAlertsOpened(dispatch), {
      name: "dispatchAlertsOpened",
      retriesAllowed: true,
      maxAttempts: 5,
    });
  } catch (err) {
    console.error("[memory-monitor] alert_opened dispatch failed", {
      alerts: dispatch.map((a) => a.id),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

let registeredWorkflow: typeof memoryMonitorWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerMemoryMonitorWorkflow(): void {
  if (registeredWorkflow) return;
  registeredWorkflow = DBOS.registerWorkflow(memoryMonitorWorkflowFn, {
    name: "memoryMonitorWorkflow",
  });
  DBOS.registerScheduled(registeredWorkflow, {
    name: "memoryMonitorWorkflow",
    crontab: MEMORY_MONITOR_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
