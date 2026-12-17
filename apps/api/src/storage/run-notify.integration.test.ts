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
  createRunAnswerNotifier,
  createRunEndNotifier,
  createRunProgressNotifier,
  PROGRESS_EVERY_MS,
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
const URL_A = "https://hooks.example.com/run-done";

describe("run-end notify", () => {
  let database: StudioDatabase;
  let threads: SqlThreadStorage;
  let storage: RunNotifyStorage;
  let vault: CredentialVault;
  let sent: {
    target: { url: string; secret: string };
    payload: RunNotifyPayload;
  }[];
  let runEnded: (run: {
    runId: string;
    fenceToken: string;
    status: RunEndStatus;
  }) => Promise<void>;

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
    runEnded = createRunEndNotifier({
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

  const newThread = async () =>
    (
      await threads.create({
        organization_id: ORG,
        created_by: USER,
        status: "in_progress",
      })
    ).id;

  /** What the thread gate does when a run posted with notify claims its fence. */
  const arm = async (
    threadId: string,
    fenceToken: string,
    messageId: string,
    url = URL_A,
  ) =>
    storage.arm({
      threadId,
      organizationId: ORG,
      messageId,
      fenceToken,
      url,
      encryptedSecret: await vault.encrypt(SECRET),
    });

  for (const status of ["completed", "requires_action", "failed"] as const) {
    it(`fires once when the run ends ${status}, however often its end is seen`, async () => {
      const id = await newThread();
      await arm(id, "fence-1", "msg-1");
      await runEnded({ runId: id, fenceToken: "fence-1", status });
      // A projector retry of the same fence.
      await runEnded({ runId: id, fenceToken: "fence-1", status });
      expect(sent).toEqual([
        {
          target: { url: URL_A, secret: SECRET },
          payload: { thread_id: id, message_id: "msg-1", status, org: ORG },
        },
      ]);
    });
  }

  it("sends the thread's own end when a cancel's force-fail settled this run first", async () => {
    const id = await newThread();
    await database.db
      .updateTable("threads")
      .set({ status: "failed", run_fence_token: "fence-1" })
      .where("id", "=", id)
      .execute();
    await arm(id, "fence-1", "msg-1");
    await runEnded({ runId: id, fenceToken: "fence-1", status: "completed" });
    expect(sent.map((s) => s.payload.status)).toEqual(["failed"]);
  });

  it("fires nothing for a run posted without notify", async () => {
    const id = await newThread();
    await runEnded({ runId: id, fenceToken: "fence-1", status: "completed" });
    expect(sent).toEqual([]);
  });

  it("an earlier run's end never takes a later run's target, nor the other way round", async () => {
    const id = await newThread();
    // Run A is stopped; run B, queued behind it, starts before A's end is written.
    await arm(id, "fence-a", "msg-a");
    await arm(id, "fence-b", "msg-b", "https://hooks.example.com/b");
    await runEnded({ runId: id, fenceToken: "fence-a", status: "failed" });
    expect(sent.map((s) => [s.payload.message_id, s.payload.status])).toEqual([
      ["msg-a", "failed"],
    ]);
    await runEnded({ runId: id, fenceToken: "fence-b", status: "completed" });
    expect(sent.map((s) => [s.payload.message_id, s.target.url])).toEqual([
      ["msg-a", URL_A],
      ["msg-b", "https://hooks.example.com/b"],
    ]);
  });

  it("a target whose run never ended is swept after a week", async () => {
    const id = await newThread();
    await arm(id, "fence-old", "msg-old");
    await database.db
      .updateTable("thread_run_notify")
      .set({ created_at: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
      .where("thread_id", "=", id)
      .execute();
    await arm(await newThread(), "fence-new", "msg-new");
    expect(await storage.claim(id, "fence-old")).toBeNull();
  });

  it("stores the secret encrypted and goes with its thread", async () => {
    const id = await newThread();
    await arm(id, "fence-1", "msg-1");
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

  it("while a run streams, its target hears in_progress at most every 20 s, once per try, until the run ends", async () => {
    const id = await newThread();
    await arm(id, "fence-1", "msg-1");
    let t = 1_000_000;
    const tries: Record<string, unknown>[] = [];
    const progress = createRunProgressNotifier({
      db: database.db,
      vault,
      now: () => t,
      send: async (target, payload, deps) => {
        sent.push({ target, payload });
        tries.push({ attempts: deps?.attempts });
      },
    });
    const settle = () => new Promise((r) => setTimeout(r, 50));
    progress({ runId: id, fenceToken: "fence-1" });
    t += 3_000;
    progress({ runId: id, fenceToken: "fence-1" });
    await settle();
    t += PROGRESS_EVERY_MS;
    progress({ runId: id, fenceToken: "fence-1" });
    await settle();
    expect(sent).toEqual([
      {
        target: { url: URL_A, secret: SECRET },
        payload: {
          thread_id: id,
          message_id: "msg-1",
          status: "in_progress",
          org: ORG,
        },
      },
      {
        target: { url: URL_A, secret: SECRET },
        payload: {
          thread_id: id,
          message_id: "msg-1",
          status: "in_progress",
          org: ORG,
        },
      },
    ]);
    expect(tries).toEqual([{ attempts: 1 }, { attempts: 1 }]);
    // A run posted without notify, or another fence: nothing.
    const other = await newThread();
    progress({ runId: other, fenceToken: "fence-1" });
    progress({ runId: id, fenceToken: "fence-2" });
    await settle();
    expect(sent).toHaveLength(2);
    // The run's end still fires, once, with its target.
    await runEnded({ runId: id, fenceToken: "fence-1", status: "completed" });
    expect(sent.map((s) => s.payload.status)).toEqual([
      "in_progress",
      "in_progress",
      "completed",
    ]);
  });

  it("a turn's answer goes to the target as in_progress with its text, in order, and the run's end waits for them", async () => {
    const id = await newThread();
    await arm(id, "fence-1", "msg-1");
    const order: string[] = [];
    let release: () => void = () => {};
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const send = async (
      target: { url: string; secret: string },
      payload: RunNotifyPayload,
    ) => {
      if (payload.text === "first") await slow;
      order.push(payload.text ?? payload.status);
      sent.push({ target, payload });
    };
    const answer = createRunAnswerNotifier({ db: database.db, vault, send });
    const ended = createRunEndNotifier({ db: database.db, vault, send });
    answer({ runId: id, fenceToken: "fence-1", text: "first" });
    answer({ runId: id, fenceToken: "fence-1", text: "second" });
    const end = ended({
      runId: id,
      fenceToken: "fence-1",
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]);
    release();
    await end;
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(["first", "second", "completed"]);
    expect(sent[0]).toEqual({
      target: { url: URL_A, secret: SECRET },
      payload: {
        thread_id: id,
        message_id: "msg-1",
        status: "in_progress",
        org: ORG,
        text: "first",
      },
    });
    // A run posted without notify sends nothing.
    const other = await newThread();
    answer({ runId: other, fenceToken: "fence-1", text: "nobody" });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toHaveLength(3);
  });
});
