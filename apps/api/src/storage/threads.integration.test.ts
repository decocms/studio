import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { sql } from "kysely";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import type { StudioDatabase } from "../database";
import { THREAD_EXPIRY_MS } from "../tools/thread/helpers";
import { SqlThreadStorage } from "./threads";

describe("SqlThreadStorage", () => {
  let database: StudioDatabase;
  let storage: SqlThreadStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    // Insert org and user for thread FK constraints
    await database.db
      .insertInto("organization")
      .values([
        {
          id: "org_1",
          name: "Test Org",
          slug: "test-org",
          createdAt: new Date().toISOString(),
        },
        {
          id: "org_2",
          name: "Other Org",
          slug: "other-org",
          createdAt: new Date().toISOString(),
        },
      ])
      .execute();
    // Use raw SQL: the Database schema type still has emailVerified as
    // `number` (matching the old PGlite hand-rolled schema). Real Postgres
    // has it as BOOLEAN per Better Auth's migration. Bypassing the typed
    // builder until storage/types.ts gets regenerated against real PG.
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES ('user_1', 'test@test.com', false, 'Test', ${now}, ${now})
    `.execute(database.db);
    storage = new SqlThreadStorage(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  describe("status", () => {
    it("create() without status defaults to completed", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      expect(thread.status).toBe("completed");
    });

    it("create() with explicit status stores it", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        status: "in_progress",
      });
      expect(thread.status).toBe("in_progress");
    });

    it("update() with status persists it", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      const updated = await storage.update(thread.id, "org_1", {
        status: "failed",
      });
      expect(updated.status).toBe("failed");
      const loaded = await storage.get(thread.id, "org_1");
      expect(loaded?.status).toBe("failed");
    });
  });

  // ==========================================================================
  // Durable Run Operations
  // ==========================================================================

  describe("durable run operations", () => {
    describe("update() with new columns", () => {
      it("persists run_owner_pod", async () => {
        const thread = await storage.create({
          organization_id: "org_1",
          created_by: "user_1",
        });
        const updated = await storage.update(thread.id, "org_1", {
          run_owner_pod: "pod-abc",
        });
        expect(updated.run_owner_pod).toBe("pod-abc");
      });

      it("persists run_config as JSONB", async () => {
        const thread = await storage.create({
          organization_id: "org_1",
          created_by: "user_1",
        });
        const config = { agent: { id: "a1" }, temperature: 0.5 };
        const updated = await storage.update(thread.id, "org_1", {
          run_config: config,
        });
        expect(updated.run_config).toEqual(config);
      });

      it("persists run_started_at", async () => {
        const thread = await storage.create({
          organization_id: "org_1",
          created_by: "user_1",
        });
        const ts = new Date("2024-06-01T00:00:00.000Z").toISOString();
        const updated = await storage.update(thread.id, "org_1", {
          run_started_at: ts,
        });
        expect(updated.run_started_at).toBe(ts);
      });

      it("clears columns when set to null", async () => {
        const thread = await storage.create({
          organization_id: "org_1",
          created_by: "user_1",
        });
        await storage.update(thread.id, "org_1", {
          run_owner_pod: "pod-1",
          run_config: { x: 1 },
          run_started_at: new Date().toISOString(),
        });
        const cleared = await storage.update(thread.id, "org_1", {
          run_owner_pod: null,
          run_config: null,
          run_started_at: null,
        });
        expect(cleared.run_owner_pod).toBeNull();
        expect(cleared.run_config).toBeNull();
        expect(cleared.run_started_at).toBeNull();
      });
    });
  });

  describe("hasActiveRun", () => {
    it("follows the thread's runs, however each one ends", async () => {
      const { id } = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      expect(await storage.hasActiveRun(id, "org_1")).toBe(false);

      const ends = [
        () => storage.completeRunIfNotCompleted(id, "org_1"),
        () => storage.requiresActionIfInProgress(id, "org_1"),
        () => storage.markRunFailed(id, "org_1", "synthetic", "harness"),
        () => storage.forceFailIfInProgress(id, "org_1"),
      ];
      for (const [turn, end] of ends.entries()) {
        await storage.setRunFence(id, `fence_${turn}`);
        expect(await storage.hasActiveRun(id, "org_1")).toBe(true);
        await end();
        expect(await storage.hasActiveRun(id, "org_1")).toBe(false);
      }
    });

    it("counts a run that still streams, not one left in progress", async () => {
      const { id } = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        status: "in_progress",
      });
      const longAgo = new Date(
        Date.now() - THREAD_EXPIRY_MS - 60_000,
      ).toISOString();
      await database.db
        .updateTable("threads")
        .set({ updated_at: longAgo, last_progress_at: longAgo })
        .where("id", "=", id)
        .execute();
      expect(await storage.hasActiveRun(id, "org_1")).toBe(false);

      await storage.bumpProgress(id, "org_1");
      expect(await storage.hasActiveRun(id, "org_1")).toBe(true);
    });

    it("is false for another organization's thread and for a missing one", async () => {
      const { id } = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        status: "in_progress",
      });
      expect(await storage.hasActiveRun(id, "org_2")).toBe(false);
      expect(await storage.hasActiveRun("thrd_missing", "org_1")).toBe(false);
    });
  });

  describe("metadata", () => {
    it("create() defaults metadata to empty object", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      expect(thread.metadata).toEqual({});
    });

    it("update() can patch metadata.expanded_tools", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      const updated = await storage.update(thread.id, "org_1", {
        metadata: {
          expanded_tools: [
            {
              toolName: "my_tool",
              appId: "app_1",
              args: { foo: "bar" },
              expandedAt: "2026-04-17T00:00:00Z",
            },
          ],
        },
      });
      expect(updated.metadata.expanded_tools).toHaveLength(1);
      expect(updated.metadata.expanded_tools?.[0]!.toolName).toBe("my_tool");
      const loaded = await storage.get(thread.id, "org_1");
      expect(loaded?.metadata.expanded_tools).toHaveLength(1);
      expect(loaded?.metadata.expanded_tools?.[0]!.args).toEqual({
        foo: "bar",
      });
    });
  });

  describe("runtime pin", () => {
    it("stores the harness and branch during create", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        branch: "main",
        harness_id: "decopilot",
      });

      expect(thread.harness_id).toBe("decopilot");
      expect(thread.branch).toBe("main");
      expect(thread).not.toHaveProperty("sandbox_provider_kind");
    });

    it("lets exactly one concurrent runtime claim win", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      const pins = [
        {
          harnessId: "decopilot",
          branch: "hosted",
        },
        {
          harnessId: "claude-code",
          branch: "other-hosted",
        },
      ] as const;

      const results = await Promise.all(
        pins.map((pin) => storage.pinRuntimeIfUnset(thread.id, "org_1", pin)),
      );
      expect(results.filter((result) => result.claimed)).toHaveLength(1);

      const winner = results.find((result) => result.claimed)?.thread;
      expect(winner).not.toBeNull();
      for (const result of results) {
        expect(result.thread?.harness_id).toBe(winner?.harness_id);
        expect(result.thread?.branch).toBe(winner?.branch);
      }
    });

    it("preserves branch state written before the runtime claim", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        branch: "already-selected",
      });
      const result = await storage.pinRuntimeIfUnset(thread.id, "org_1", {
        harnessId: "decopilot",
        branch: "stale-branch",
      });

      expect(result.claimed).toBe(true);
      expect(result.thread?.branch).toBe("already-selected");
    });

    it("ignores and preserves a dirty legacy provider value", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        branch: "native-branch",
      });
      await sql`UPDATE threads
        SET sandbox_provider_kind = 'local-api'
        WHERE id = ${thread.id}`.execute(database.db);
      const result = await storage.pinRuntimeIfUnset(thread.id, "org_1", {
        harnessId: "decopilot",
        branch: "hosted-branch",
      });

      expect(result.claimed).toBe(true);
      expect(result.thread?.harness_id).toBe("decopilot");
      expect(result.thread?.branch).toBe("native-branch");
      expect(result.thread).not.toHaveProperty("sandbox_provider_kind");

      const persisted = await sql<{
        harness_id: string | null;
        sandbox_provider_kind: string | null;
      }>`SELECT harness_id, sandbox_provider_kind
        FROM threads
        WHERE id = ${thread.id}`.execute(database.db);
      expect(persisted.rows).toEqual([
        {
          harness_id: "decopilot",
          sandbox_provider_kind: "local-api",
        },
      ]);
    });

    it("returns no row for missing and cross-tenant targets", async () => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      const pin = {
        harnessId: "decopilot",
        branch: "hosted",
      };

      expect(await storage.pinRuntimeIfUnset("missing", "org_1", pin)).toEqual({
        thread: null,
        claimed: false,
      });
      expect(await storage.pinRuntimeIfUnset(thread.id, "org_2", pin)).toEqual({
        thread: null,
        claimed: false,
      });
      expect((await storage.get(thread.id, "org_1"))?.harness_id).toBeNull();
    });
  });
  describe("repinDecopilotToClaudeCode", () => {
    const decopilotThread = async (branch: string | null) => {
      const thread = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        branch,
      });
      await storage.pinRuntimeIfUnset(thread.id, "org_1", {
        harnessId: "decopilot",
        branch,
      });
      return thread;
    };

    it("moves a Decopilot thread exactly once under concurrency", async () => {
      const thread = await decopilotThread(null);
      const branch = `thread:${thread.id}`;
      const results = await Promise.all([
        storage.repinDecopilotToClaudeCode(thread.id, "org_1", branch),
        storage.repinDecopilotToClaudeCode(thread.id, "org_1", branch),
      ]);
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
      for (const result of results) {
        expect(result.thread?.harness_id).toBe("claude-code");
        expect(result.thread?.branch).toBe(branch);
      }
      const again = await storage.repinDecopilotToClaudeCode(
        thread.id,
        "org_1",
        branch,
      );
      expect(again.claimed).toBe(false);
    });

    it("replaces only a repo-less branch", async () => {
      const ephemeral = await decopilotThread("ephemeral");
      expect(
        (
          await storage.repinDecopilotToClaudeCode(
            ephemeral.id,
            "org_1",
            `thread:${ephemeral.id}`,
          )
        ).thread?.branch,
      ).toBe(`thread:${ephemeral.id}`);

      const repo = await decopilotThread("feature-x");
      expect(
        (
          await storage.repinDecopilotToClaudeCode(
            repo.id,
            "org_1",
            `thread:${repo.id}`,
          )
        ).thread?.branch,
      ).toBe("feature-x");
    });

    it("leaves unpinned, other-harness and cross-tenant threads alone", async () => {
      const unpinned = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      const unpinnedResult = await storage.repinDecopilotToClaudeCode(
        unpinned.id,
        "org_1",
        "thread:x",
      );
      expect(unpinnedResult.claimed).toBe(false);
      expect(unpinnedResult.thread?.harness_id).toBeNull();

      const native = await storage.create({
        organization_id: "org_1",
        created_by: "user_1",
      });
      await storage.pinRuntimeIfUnset(native.id, "org_1", {
        harnessId: "codex",
        branch: "main",
      });
      const nativeResult = await storage.repinDecopilotToClaudeCode(
        native.id,
        "org_1",
        "thread:x",
      );
      expect(nativeResult.claimed).toBe(false);
      expect(nativeResult.thread?.harness_id).toBe("codex");

      const other = await decopilotThread(null);
      expect(
        await storage.repinDecopilotToClaudeCode(other.id, "org_2", "thread:x"),
      ).toEqual({ thread: null, claimed: false });
      expect((await storage.get(other.id, "org_1"))?.harness_id).toBe(
        "decopilot",
      );
    });
  });
  describe("stampRuntimeIfAbsent", () => {
    const newThread = () =>
      storage.create({
        organization_id: "org_1",
        created_by: "user_1",
        virtual_mcp_id: "vm_1",
        title: "t",
      });

    it("stamps a thread that has no runtime, and only once", async () => {
      const thread = await newThread();
      expect(
        await storage.stampRuntimeIfAbsent(thread.id, "org_1", "cms"),
      ).toBe(true);
      expect((await storage.get(thread.id, "org_1"))?.metadata?.runtime).toBe(
        "cms",
      );

      // Immutable afterwards: a second call cannot move it.
      expect(
        await storage.stampRuntimeIfAbsent(thread.id, "org_1", "sandbox"),
      ).toBe(false);
      expect((await storage.get(thread.id, "org_1"))?.metadata?.runtime).toBe(
        "cms",
      );
    });

    it("preserves the rest of the metadata blob", async () => {
      const thread = await newThread();
      await storage.update(thread.id, "org_1", {
        metadata: { read_only: true, pinnedRef: "refs/heads/x" },
      });

      expect(
        await storage.stampRuntimeIfAbsent(thread.id, "org_1", "sandbox"),
      ).toBe(true);
      const stored = await storage.get(thread.id, "org_1");
      expect(stored?.metadata?.runtime).toBe("sandbox");
      expect(stored?.metadata?.read_only).toBe(true);
      expect(stored?.metadata?.pinnedRef).toBe("refs/heads/x");
    });

    it("is tenant-scoped and silent on a missing row", async () => {
      const thread = await newThread();
      expect(
        await storage.stampRuntimeIfAbsent(thread.id, "org_2", "cms"),
      ).toBe(false);
      expect(
        await storage.stampRuntimeIfAbsent("missing", "org_1", "cms"),
      ).toBe(false);
      expect(
        (await storage.get(thread.id, "org_1"))?.metadata?.runtime,
      ).toBeUndefined();
    });
  });
});
