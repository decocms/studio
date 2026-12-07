import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { deleteExpiredApiKeys } from "./expired-api-keys";

const NOW = new Date("2026-06-01T12:00:00Z");
const HOUR = 60 * 60 * 1000;

describe("deleteExpiredApiKeys", () => {
  let database: StudioDatabase;

  async function insertKey(id: string, expiresAt: Date | null) {
    await sql`
      INSERT INTO apikey (id, key, "userId", "expiresAt", "createdAt", "updatedAt")
      VALUES (${id}, 'hashed', 'user_1', ${expiresAt}, now(), now())
    `.execute(database.db);
  }

  async function remainingIds(): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM apikey ORDER BY id
    `.execute(database.db);
    return rows.map((row) => row.id);
  }

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("deletes expired keys and keeps live and never-expiring ones", async () => {
    await insertKey("expired_run", new Date(NOW.getTime() - HOUR));
    await insertKey("live_run", new Date(NOW.getTime() + HOUR));
    await insertKey("no_expiry", null);

    const deleted = await deleteExpiredApiKeys(database.db, { now: NOW });

    expect(deleted).toBe(1);
    expect(await remainingIds()).toEqual(["live_run", "no_expiry"]);
  });

  it("works through a backlog larger than one batch", async () => {
    for (let i = 0; i < 5; i++) {
      await insertKey(`expired_${i}`, new Date(NOW.getTime() - (i + 1) * HOUR));
    }
    await insertKey("no_expiry", null);

    const deleted = await deleteExpiredApiKeys(database.db, {
      now: NOW,
      batchSize: 2,
    });

    expect(deleted).toBe(5);
    expect(await remainingIds()).toEqual(["no_expiry"]);
  });

  it("is a no-op when nothing has expired", async () => {
    await insertKey("live_run", new Date(NOW.getTime() + HOUR));

    expect(await deleteExpiredApiKeys(database.db, { now: NOW })).toBe(0);
    expect(await remainingIds()).toEqual(["live_run"]);
  });
});
