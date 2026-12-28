import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import {
  ClaudeSubscriptionStorage,
  isLiveSubscription,
} from "./claude-subscriptions";

describe("Plan subscription storage: a token the provider rejected", () => {
  let database: StudioDatabase;
  let storage: ClaudeSubscriptionStorage;
  const userId = `user_plan_${crypto.randomUUID()}`;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    storage = new ClaudeSubscriptionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
      "github_copilot_subscriptions",
    );
  });

  afterAll(async () => {
    if (database) {
      await storage.delete(userId);
      await closeTestPgDatabase(database);
    }
  });

  test("is skipped once rejected and live again after re-linking", async () => {
    await storage.upsert({ userId, accessToken: "github_pat_old" });
    expect(await storage.findLiveToken(userId)).toBe("github_pat_old");

    expect(await storage.markRejected(userId, new Date())).toBe(true);
    expect(await storage.findLiveToken(userId)).toBeNull();
    // The row stays, so the settings UI can say "expired" instead of
    // "never linked".
    const found = await storage.find(userId);
    expect(found).not.toBeNull();
    expect(isLiveSubscription(found!)).toBe(false);

    await storage.upsert({ userId, accessToken: "github_pat_new" });
    expect(await storage.findLiveToken(userId)).toBe("github_pat_new");
    expect(isLiveSubscription((await storage.find(userId))!)).toBe(true);
  });

  test("leaves a token re-linked after the failing run read it", async () => {
    const runReadAt = new Date(Date.now() - 60_000);
    await storage.upsert({ userId, accessToken: "github_pat_relinked" });
    expect(await storage.markRejected(userId, runReadAt)).toBe(false);
    expect(await storage.findLiveToken(userId)).toBe("github_pat_relinked");
  });
});
