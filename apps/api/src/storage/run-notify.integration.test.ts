import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import {
  createRunEndNotifier,
  type RunEndStatus,
  type RunNotifyPayload,
} from "@/api/routes/decopilot/run-notify";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { RunNotifyStorage } from "./run-notify";
import { SqlThreadStorage } from "./threads";

const ORG = `org_notify_${crypto.randomUUID()}`;
const USER = `user_notify_${crypto.randomUUID()}`;
const SECRET = "notify-secret-example-0123456789abcdef";

describe("run-end notify", () => {
  let database: StudioDatabase;
  let threads: SqlThreadStorage;
  let storage: RunNotifyStorage;
  let vault: CredentialVault;
  let sent: {
    target: { url: string; secret: string };
    payload: RunNotifyPayload;
  }[];
  let notifyRunEnd: (threadId: string, status: RunEndStatus) => Promise<void>;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt") VALUES (${USER}, ${`${USER}@example.com`}, false, 'Notify test', ${now}, ${now})`.execute(
      database.db,
    );
    await database.db
      .insertInto("organization")
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now })
      .execute();
    threads = new SqlThreadStorage(database.db);
    storage = new RunNotifyStorage(database.db);
    vault = new CredentialVault(CredentialVault.generateKey());
    notifyRunEnd = createRunEndNotifier({
      db: database.db,
      vault,
      send: async (target, payload) => {
        sent.push({ target, payload });
      },
    });
  });

  beforeEach(() => {
    sent = [];
  });

  afterAll(async () => {
    if (database) {
      await database.db
        .deleteFrom("organization")
        .where("id", "=", ORG)
        .execute();
      await database.db.deleteFrom("user").where("id", "=", USER).execute();
      await closeTestPgDatabase(database);
    }
  });

  /** A thread whose run claimed `fence` and armed a notify, as the gate does. */
  async function runningThread(
    fence: string = crypto.randomUUID(),
    arm = true,
  ) {
    const thread = await threads.create({
      organization_id: ORG,
      created_by: USER,
      status: "in_progress",
    });
    await threads.setRunFence(thread.id, fence);
    if (arm) {
      await storage.arm({
        threadId: thread.id,
        organizationId: ORG,
        messageId: `msg_${thread.id}`,
        fenceToken: fence,
        url: "https://hooks.example.com/run-done",
        encryptedSecret: await vault.encrypt(SECRET),
      });
    }
    return thread.id;
  }

  /** The terminal writers, wired the way app.ts wires them. */
  const writers: Record<
    string,
    { status: RunEndStatus; flip: (id: string) => Promise<unknown> }
  > = {
    completed: {
      status: "completed",
      flip: (id) => threads.completeRunIfNotCompleted(id, ORG),
    },
    requires_action: {
      status: "requires_action",
      flip: (id) => threads.requiresActionIfInProgress(id, ORG),
    },
    failed: {
      status: "failed",
      flip: (id) => threads.markRunFailed(id, ORG, "boom", "harness"),
    },
    "force-failed (cancel / reaped)": {
      status: "failed",
      flip: (id) => threads.forceFailIfInProgress(id, ORG),
    },
  };

  for (const [name, { status, flip }] of Object.entries(writers)) {
    it(`fires once when a run ends ${name}`, async () => {
      const id = await runningThread();
      for (let i = 0; i < 2; i++) {
        if (await flip(id)) await notifyRunEnd(id, status);
      }
      // A second writer racing the same end, after the flip.
      await notifyRunEnd(id, "failed");
      expect(sent).toEqual([
        {
          target: { url: "https://hooks.example.com/run-done", secret: SECRET },
          payload: {
            thread_id: id,
            message_id: `msg_${id}`,
            status,
            org: ORG,
          },
        },
      ]);
    });
  }

  it("fires nothing for a run posted without notify", async () => {
    const id = await runningThread(undefined, false);
    if (await threads.completeRunIfNotCompleted(id, ORG)) {
      await notifyRunEnd(id, "completed");
    }
    expect(sent).toEqual([]);
  });

  it("drops a target left by an earlier run without firing it", async () => {
    const id = await runningThread("fence-run-1");
    // Run 1's end was missed; run 2 (no notify) claims a new fence.
    await threads.setRunFence(id, "fence-run-2");
    await notifyRunEnd(id, "completed");
    expect(sent).toEqual([]);
    expect(await storage.claim(id)).toBeNull();
  });

  it("re-arming replaces the thread's target with the newer run's", async () => {
    const id = await runningThread("fence-a");
    await threads.setRunFence(id, "fence-b");
    await storage.arm({
      threadId: id,
      organizationId: ORG,
      messageId: "msg_second",
      fenceToken: "fence-b",
      url: "https://hooks.example.com/second",
      encryptedSecret: await vault.encrypt(SECRET),
    });
    await notifyRunEnd(id, "completed");
    expect(sent.map((s) => [s.target.url, s.payload.message_id])).toEqual([
      ["https://hooks.example.com/second", "msg_second"],
    ]);
  });

  it("stores the secret encrypted and goes with its thread", async () => {
    const id = await runningThread();
    const row = await database.db
      .selectFrom("thread_run_notify")
      .selectAll()
      .where("thread_id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.encrypted_secret).not.toContain(SECRET);
    expect(await vault.decrypt(row.encrypted_secret)).toBe(SECRET);
    await database.db.deleteFrom("threads").where("id", "=", id).execute();
    const left = await database.db
      .selectFrom("thread_run_notify")
      .select("thread_id")
      .where("thread_id", "=", id)
      .execute();
    expect(left).toEqual([]);
  });
});
