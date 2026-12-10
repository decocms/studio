/**
 * Real-Postgres coverage for which `alert_opened` triggers an alert reaches:
 * an active automation of the alert's own org, never another org's. And,
 * with a real DBOS executor, that the monitors' dispatch step enqueues each
 * alert's run once however often it runs.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { buildDbosConfig } from "../dbos/config";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../storage/automations";
import {
  dispatchAlertsOpened,
  setAlertOpenedDispatcher,
} from "../tools/alerts/events";
import {
  AutomationEventDispatcher,
  type OpenedAlert,
} from "./automation-event-dispatcher";
import { ensureBuiltinAutomations } from "./builtin";
import { enqueueAutomationFire } from "./dbos-sync";
import { fireAutomationWorkflow, setAutomationRuntime } from "./dbos-workflow";

describe("findActiveAlertOpenedTriggers (real Postgres)", () => {
  let database: StudioDatabase;
  let storage: AutomationsStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    storage = createAutomationsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const alertTrigger = async (
    orgId: string,
    opts: { active?: boolean; params?: Record<string, string> } = {},
  ) => {
    const automation = await storage.create({
      organization_id: orgId,
      name: `${orgId} alerts`,
      active: opts.active ?? true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `vir_${orgId}`,
    });
    return storage.addTrigger({
      automation_id: automation.id,
      type: "alert_opened",
      params: opts.params ? JSON.stringify(opts.params) : null,
    });
  };

  it("finds the active triggers of the org, with their params", async () => {
    const any = await alertTrigger("org_1");
    const cancel = await alertTrigger("org_1", {
      params: { rule: "cancel_spike" },
    });
    await alertTrigger("org_1", { active: false });
    await alertTrigger("org_123");

    const found = await storage.findActiveAlertOpenedTriggers("org_1");
    expect(found.map((t) => t.id).sort()).toEqual([any.id, cancel.id].sort());
    expect(found.every((t) => t.automation.organization_id === "org_1")).toBe(
      true,
    );
    expect(found.find((t) => t.id === cancel.id)?.params).toBe(
      '{"rule":"cancel_spike"}',
    );
  });

  it("finds nothing in an org without alert starters", async () => {
    await alertTrigger("org_1");
    expect(await storage.findActiveAlertOpenedTriggers("org_456")).toEqual([]);
  });

  it("rejects when an enqueue failed, after the others settled, so the step retries", async () => {
    const ok = await alertTrigger("org_1");
    const down = await alertTrigger("org_1");
    const fired: string[] = [];
    const dispatcher = new AutomationEventDispatcher(
      storage,
      async ({ trigger }) => {
        if (trigger.id === down.id) throw new Error("queue down");
        fired.push(trigger.id);
      },
    );
    await expect(
      dispatcher.dispatchAlertOpened({
        organizationId: "org_1",
        id: "alert_1",
        source: "order_monitor",
        subjectId: "conn_store",
        rule: "cancel_spike",
        title: "cancel_spike at Store",
        body: "",
        link: null,
        createdAt: "2026-12-07T17:00:00.000Z",
      }),
    ).rejects.toThrow("1 of 2 alert_opened runs not enqueued");
    expect(fired).toEqual([ok.id]);
  });
});

describe("dispatchAlertsOpened in a DBOS step (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let storage: AutomationsStorage;

  // The monitors' step, alone in a workflow: enqueueing from inside DBOS
  // goes through the client, as it does in the sweep.
  const dispatchWorkflow = DBOS.registerWorkflow(
    async (alerts: OpenedAlert[]) => {
      await DBOS.runStep(() => dispatchAlertsOpened(alerts), {
        name: "dispatchAlertsOpened",
      });
    },
    { name: "alertOpenedDispatchTestWorkflow" },
  );

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    storage = createAutomationsStorage(database.db);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    setAutomationRuntime({
      storage,
      studioContextFactory: async () => null,
      systemDatabaseUrl: databaseUrl,
    });
    // As app.ts wires it.
    const dispatcher = new AutomationEventDispatcher(
      storage,
      ({ automation, trigger, contextMessages, idempotencyKey }) =>
        enqueueAutomationFire(
          {
            automationId: automation.id,
            organizationId: automation.organization_id,
            triggerId: trigger.id,
            contextMessages,
          },
          { idempotencyKey },
        ),
    );
    setAlertOpenedDispatcher((alert) => dispatcher.dispatchAlertOpened(alert));
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
  });

  afterAll(async () => {
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  });

  it("enqueues one run per alert and trigger, however often the step runs", async () => {
    const automation = await storage.create({
      organization_id: "org_1",
      name: "investigate alerts",
      active: true,
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "vir_org_1",
    });
    const any = await storage.addTrigger({
      automation_id: automation.id,
      type: "alert_opened",
      params: null,
    });
    const cancels = await storage.addTrigger({
      automation_id: automation.id,
      type: "alert_opened",
      params: JSON.stringify({ rule: "cancel_spike" }),
    });
    // Ids of this run, so the system schema's rows of earlier runs don't count.
    const run = crypto.randomUUID().slice(0, 8);
    const alert = (id: string, rule: string): OpenedAlert => ({
      organizationId: "org_1",
      id: `alert_${run}_${id}`,
      source: "order_monitor",
      subjectId: "conn_store",
      rule,
      title: `${rule} at Store`,
      body: "",
      link: null,
      createdAt: "2026-12-07T17:00:00.000Z",
    });
    const alerts = [alert("a", "cancel_spike"), alert("b", "orders_drop")];

    // A tick's step, then the same step run again by a recovered tick (a
    // crash before DBOS recorded it) and by a replay of the first tick.
    const first = `alert-dispatch-${run}`;
    await (
      await DBOS.startWorkflow(dispatchWorkflow, { workflowID: first })(alerts)
    ).getResult();
    await (
      await DBOS.startWorkflow(dispatchWorkflow, {
        workflowID: `${first}-recovered`,
      })(alerts)
    ).getResult();
    await (
      await DBOS.startWorkflow(dispatchWorkflow, { workflowID: first })(alerts)
    ).getResult();

    const { rows } = await sql<{ workflow_uuid: string; name: string }>`
      SELECT workflow_uuid, name FROM dbos.workflow_status
      WHERE workflow_uuid LIKE ${`auto:%:evt:alert:alert_${run}_%`}
    `.execute(database.db);
    expect(rows.every((r) => r.name === "fireAutomationWorkflow")).toBe(true);
    expect(rows.map((r) => r.workflow_uuid).sort()).toEqual(
      [
        [alerts[0]!.id, any.id],
        [alerts[0]!.id, cancels.id],
        [alerts[1]!.id, any.id],
      ]
        .map(([a, t]) => `auto:${automation.id}:evt:alert:${a}:trig:${t}`)
        .sort(),
    );
    const steps = await DBOS.listWorkflowSteps(first);
    expect(steps?.map((s) => s.name)).toEqual(["dispatchAlertsOpened"]);
  });

  it("runs Dex: alerts as Dex where Dex is a member, and skips it elsewhere", async () => {
    await sql`
      insert into "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      values ('user_dex', 'dex@deco.bot', true, 'Dex', now(), now())
      on conflict do nothing
    `.execute(database.db);
    await sql`
      insert into member (id, "organizationId", "userId", role, "createdAt")
      values ('mem_dex', 'org_1', 'user_dex', 'member', now())
      on conflict do nothing
    `.execute(database.db);
    for (const id of ["org_1", "org_test"]) {
      await ensureBuiltinAutomations(database.db, { id, createdBy: "user_1" });
    }
    const runsAs: string[] = [];
    setAutomationRuntime({
      storage,
      studioContextFactory: async (_org, userId) => {
        runsAs.push(userId);
        return null;
      },
      systemDatabaseUrl: databaseUrl,
    });

    const fire = async (organizationId: string) => {
      const builtin = await storage.findBuiltinTrigger(
        organizationId,
        "dex_alerts",
      );
      return (
        await DBOS.startWorkflow(fireAutomationWorkflow)({
          automationId: builtin!.automationId,
          organizationId,
          triggerId: builtin!.triggerId,
          contextMessages: [],
        })
      ).getResult();
    };
    // Seeded off; an org turns it on.
    expect(await fire("org_1")).toEqual({ skipped: "inactive" });
    await sql`update automations set active = true where system_key = 'dex_alerts'`.execute(
      database.db,
    );
    expect(await fire("org_test")).toEqual({ skipped: "dex_not_member" });
    // An unverified dex@ address names nobody.
    await sql`update "user" set "emailVerified" = false where id = 'user_dex'`.execute(
      database.db,
    );
    expect(await fire("org_1")).toEqual({ skipped: "dex_not_member" });
    await sql`update "user" set "emailVerified" = true where id = 'user_dex'`.execute(
      database.db,
    );
    expect(runsAs).toEqual([]);
    await fire("org_1");
    expect(runsAs).toEqual(["user_dex"]);
  });
});
