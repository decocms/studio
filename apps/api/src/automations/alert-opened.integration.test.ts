/**
 * Real-Postgres coverage for which `alert_opened` triggers an alert reaches:
 * an active automation of the alert's own org, never another org's.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../storage/automations";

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
});
