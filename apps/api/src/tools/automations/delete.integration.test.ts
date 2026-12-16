/**
 * AUTOMATION_DELETE against real Postgres: the cascade drops the automation's
 * triggers, and the tool revokes the API keys its webhook triggers owned, the
 * same way AUTOMATION_TRIGGER_REMOVE does.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
// Load the tool registry first: delete reaches it through its imports, and
// importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../../storage/automations";
import { AUTOMATION_DELETE } from "./delete";

const ORG_ID = "org_1";
const USER_ID = "user_1";

describe("AUTOMATION_DELETE (real Postgres)", () => {
  let database: StudioDatabase;
  let storage: AutomationsStorage;
  let liveKeys: Set<string>;
  let deleteCalls: string[];

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    storage = createAutomationsStorage(database.db);
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    liveKeys = new Set();
    deleteCalls = [];
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  // Behaves like the bound auth client: deleting a key that isn't there
  // throws, as Better Auth's NOT_FOUND does.
  const makeCtx = () =>
    ({
      auth: { user: { id: USER_ID } },
      organization: { id: ORG_ID, slug: ORG_ID },
      access: { check: async () => {} },
      storage: { automations: storage },
      boundAuth: {
        apiKey: {
          delete: async (keyId: string) => {
            deleteCalls.push(keyId);
            if (!liveKeys.delete(keyId)) {
              throw new Error("API Key not found");
            }
          },
        },
      },
    }) as unknown as StudioContext;

  const createAutomation = (name: string) =>
    storage.create({
      organization_id: ORG_ID,
      name,
      created_by: USER_ID,
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `vir_${ORG_ID}`,
    });

  const addWebhook = async (automationId: string, keyId: string | null) => {
    if (keyId) liveKeys.add(keyId);
    return storage.addTrigger({
      automation_id: automationId,
      type: "webhook",
      api_key_id: keyId,
    });
  };

  it("revokes the API keys of the automation's webhook triggers", async () => {
    const automation = await createAutomation("webhooks");
    await addWebhook(automation.id, "key_a");
    await addWebhook(automation.id, "key_b");
    const other = await createAutomation("other");
    await addWebhook(other.id, "key_other");

    const result = await AUTOMATION_DELETE.handler(
      { id: automation.id },
      makeCtx(),
    );

    expect(result).toEqual({ success: true });
    expect(await storage.findById(automation.id, ORG_ID)).toBeNull();
    expect(await storage.listTriggers(automation.id)).toEqual([]);
    expect(deleteCalls.sort()).toEqual(["key_a", "key_b"]);
    expect([...liveKeys]).toEqual(["key_other"]);
    expect(await storage.listTriggers(other.id)).toHaveLength(1);
  });

  it("still deletes the automation and the other keys when one key is already gone", async () => {
    const automation = await createAutomation("half revoked");
    await addWebhook(automation.id, "key_live");
    const gone = await addWebhook(automation.id, "key_gone");
    liveKeys.delete(gone.api_key_id ?? "");
    // A webhook trigger without a key and a board column trigger own no key.
    await addWebhook(automation.id, null);
    await storage.addTrigger({
      automation_id: automation.id,
      type: "board_column_transition",
      column_key: "in_progress",
      from_kind: "any",
    });

    const result = await AUTOMATION_DELETE.handler(
      { id: automation.id },
      makeCtx(),
    );

    expect(result).toEqual({ success: true });
    expect(await storage.findById(automation.id, ORG_ID)).toBeNull();
    expect(deleteCalls.sort()).toEqual(["key_gone", "key_live"]);
    expect(liveKeys.size).toBe(0);
  });
});
