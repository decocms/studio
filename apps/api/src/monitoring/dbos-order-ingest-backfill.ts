/**
 * The order ingest for store connections that were saved before a save could
 * install it (`order-ingest-install.ts`).
 *
 * VTEX, a one-off: every VTEX connection that had its keys before saving them
 * installed the ingest. Runs once per deployment history, keyed on a fixed
 * workflow id, so a store whose ingest was removed on purpose later isn't
 * reinstalled on the next boot; a VTEX connection saved again gets it from the
 * save itself. Bump the id to run it again.
 *
 * Shopify and Wake, when an org's platform flag turns on
 * (`installOrderIngests`): the flag kept every save of the platform's
 * connections so far from installing one. Not a workflow and not at boot,
 * where the flags are off everywhere.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import {
  ORDER_MONITOR_PLATFORM_FLAG,
  type OrderMonitorPlatform,
} from "@decocms/shared/order-monitor";
import { orgFlagTurnedOn } from "@decocms/shared/organization/schema";
import type { Kysely } from "kysely";
import type { StudioContextFactory } from "@/automations/fire";
import { requireOrganization } from "@/core/studio-context";
import type { Database } from "@/storage/types";
import {
  ingestSourceName,
  provisionOrderIngest,
  STORE_APP,
} from "./order-ingest-install";
import type { IngestSource } from "./order-platforms";

const BACKFILL_WORKFLOW_ID = "order-ingest-backfill:1";

interface StoreConnection {
  id: string;
  organizationId: string;
  createdBy: string;
}

let runtime: {
  db: Kysely<Database>;
  contextFactory: StudioContextFactory;
} | null = null;

/** Wire deps for the workflow body. Safe to call before `DBOS.launch()`. */
export function setOrderIngestBackfillRuntime(rt: {
  db: Kysely<Database>;
  contextFactory: StudioContextFactory;
}): void {
  runtime = rt;
}

function requireRuntime() {
  if (!runtime) {
    throw new Error(
      "[order-ingest] runtime not initialized — setOrderIngestBackfillRuntime() must run before the workflow fires",
    );
  }
  return runtime;
}

/** The active store connections of `platform`: every org's, or one org's. */
async function listStoreConnections(
  platform: IngestSource,
  organizationId?: string,
): Promise<StoreConnection[]> {
  const { appId, appName } = STORE_APP[platform];
  let query = requireRuntime()
    .db.selectFrom("connections")
    .select(["id", "organization_id", "created_by"])
    .where("status", "=", "active")
    .where((eb) =>
      eb.or([eb("app_id", "=", appId), eb("app_name", "=", appName)]),
    );
  if (organizationId) {
    query = query.where("organization_id", "=", organizationId);
  }
  const rows = await query.orderBy("id").execute();
  return rows.map((r) => ({
    id: r.id,
    organizationId: r.organization_id,
    createdBy: r.created_by,
  }));
}

const listVtexConnections = () => listStoreConnections("vtex");

/**
 * The org's connections of `platform` get their ingest, each as its creator
 * and one after another: two installs at once could both take the same
 * unbound ingest. `provisionOrderIngest` skips a connection without its
 * credentials or with an ingest already. Never throws: the flag change that
 * calls this has landed.
 */
async function installOrderIngests(
  platform: IngestSource,
  organizationId: string,
  resume = false,
): Promise<void> {
  try {
    for (const c of await listStoreConnections(platform, organizationId)) {
      await backfillOne(c, resume);
    }
  } catch (error) {
    console.error(
      `[order-ingest] installing the order ingest on the org's ${ingestSourceName(platform)} connections failed`,
      { organizationId },
      error,
    );
  }
}

/**
 * Installs the ingest on the org's connections of each platform whose flag a
 * settings change just turned on. Never throws.
 */
export async function installOrderIngestsForFlagsTurnedOn(
  organizationId: string,
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): Promise<void> {
  for (const [platform, flag] of Object.entries(ORDER_MONITOR_PLATFORM_FLAG)) {
    if (orgFlagTurnedOn(before, after, flag)) {
      await installOrderIngests(
        platform as OrderMonitorPlatform,
        organizationId,
      );
    }
  }
}

/** Once the org consents: installs its stores' ingests and resumes the paused ones. Never throws. */
export async function installAllOrderIngests(
  organizationId: string,
): Promise<void> {
  for (const platform of Object.keys(STORE_APP) as IngestSource[]) {
    await installOrderIngests(platform, organizationId, true);
  }
}

/** As the connection's creator; `provisionOrderIngest` skips those without their credentials, the flag or the plan, and never throws. */
async function backfillOne(c: StoreConnection, resume = false): Promise<void> {
  try {
    const ctx = await requireRuntime().contextFactory(
      c.organizationId,
      c.createdBy,
    );
    if (!ctx) return;
    const connection = await ctx.storage.connections.findById(
      c.id,
      c.organizationId,
    );
    if (!connection) return;
    await provisionOrderIngest(ctx, {
      organization: requireOrganization(ctx),
      userId: c.createdBy,
      connection,
      resume,
    });
  } catch (error) {
    console.error(
      "[order-ingest] backfill failed",
      { connectionId: c.id },
      error,
    );
  }
}

async function orderIngestBackfillWorkflowFn(): Promise<void> {
  const connections = await DBOS.runStep(listVtexConnections, {
    name: "listVtexConnections",
  });
  for (const c of connections) {
    await DBOS.runStep(() => backfillOne(c), {
      name: `backfillOrderIngest:${c.id}`,
    });
  }
}

let registeredWorkflow: typeof orderIngestBackfillWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerOrderIngestBackfillWorkflow(): void {
  if (registeredWorkflow) return;
  registeredWorkflow = DBOS.registerWorkflow(orderIngestBackfillWorkflowFn, {
    name: "orderIngestBackfillWorkflow",
  });
}

/** Must run AFTER `DBOS.launch()`. Replicas booting together share the id, so it runs once. */
export async function kickOrderIngestBackfill(): Promise<void> {
  if (!registeredWorkflow) return;
  await DBOS.startWorkflow(registeredWorkflow, {
    workflowID: BACKFILL_WORKFLOW_ID,
  })();
}
