import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { sleep } from "@decocms/shared/std";
import { SUPER_AGENT_ASSIGNEE_ID } from "@decocms/shared/task-board";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import {
  type ChannelOrigin,
  conversationEpicKey,
  formatOrigin,
  parseOrigin,
} from "../channel-dispatch/conversation-card";
import { TaskBoardStorage } from "./task-board";

/**
 * `ensureEpicByExternalKey` against real Postgres: the `external_key` index is
 * not unique, so only the advisory lock keeps concurrent callers from each
 * inserting an epic.
 */
const ORG = "org_ext_key_epic_1";
const OTHER_ORG = "org_ext_key_epic_2";
const USER = "user_ext_key_epic";
const ASSIGNEE = "user_ext_key_epic_assignee";
/** A user who is a member of neither org. */
const OUTSIDER = "user_ext_key_epic_outsider";

/** How long to wait for the second call to reach its lock wait. */
const BLOCKED_TIMEOUT_MS = 5_000;

/** Resolve once a backend is parked waiting on an advisory lock. */
async function waitForAdvisoryLockWait(
  database: StudioDatabase,
): Promise<void> {
  const deadline = Date.now() + BLOCKED_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `.execute(database.db);
    if ((rows[0]?.count ?? 0) > 0) return;
    await sleep(10);
  }
  throw new Error(
    `no backend waited on an advisory lock within ${BLOCKED_TIMEOUT_MS}ms — the second call never queued`,
  );
}

describe("TaskBoardStorage — ensureEpicByExternalKey", () => {
  let database: StudioDatabase;
  let storage: TaskBoardStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const createdAt = new Date().toISOString();
    for (const id of [USER, ASSIGNEE]) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${id}, ${`${id}@test.com`}, false, ${id}, ${createdAt}, ${createdAt})
      `.execute(database.db);
    }
    for (const [id, slug] of [
      [ORG, "ext-key-epic-one"],
      [OTHER_ORG, "ext-key-epic-two"],
    ] as const) {
      await database.db
        .insertInto("organization")
        .values({ id, name: id, slug, createdAt })
        .execute();
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES (${`mem_${id}`}, ${ASSIGNEE}, ${id}, 'member', ${createdAt})
      `.execute(database.db);
    }
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${OUTSIDER}, ${`${OUTSIDER}@test.com`}, false, ${OUTSIDER}, ${createdAt}, ${createdAt})
    `.execute(database.db);
    storage = new TaskBoardStorage(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const ensure = (organizationId: string, externalKey: string) =>
    storage.ensureEpicByExternalKey(organizationId, {
      externalKey,
      title: "Conversation",
      createdBy: USER,
      assigneeId: ASSIGNEE,
    });

  const countByKey = async (organizationId: string, externalKey: string) => {
    const row = await database.db
      .selectFrom("task_board_items")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("organization_id", "=", organizationId)
      .where("external_key", "=", externalKey)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  };

  it("creates an epic owned by the assignee, then returns it again", async () => {
    const key = "channel:conn_1:spaces/AAA";
    expect(await storage.findByExternalKey(ORG, key)).toBeNull();

    const first = await ensure(ORG, key);
    expect(first.isEpic).toBe(true);
    expect(first.assigneeId).toBe(ASSIGNEE);
    expect(first.status).toBe("triage");

    const second = await ensure(ORG, key);
    expect(second.id).toBe(first.id);
    expect((await storage.findByExternalKey(ORG, key))?.id).toBe(first.id);
    expect(await countByKey(ORG, key)).toBe(1);
  });

  it("creates one row for concurrent calls on the same key", async () => {
    const key = "channel:conn_1:1203@g.us";
    const burst = 8;
    const items = await Promise.all(
      Array.from({ length: burst }, () => ensure(ORG, key)),
    );
    expect(new Set(items.map((item) => item.id)).size).toBe(1);
    expect(await countByKey(ORG, key)).toBe(1);
  });

  /**
   * A loopback burst rarely overlaps its round trips, so force the race: hold
   * the first call's transaction open after its insert, and the second call
   * provably runs while that row is still invisible to it.
   */
  it("serializes a call against an uncommitted one", async () => {
    const key = "channel:conn_1:held";
    let releaseFirst: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstInserted: () => void = () => {};
    const inserted = new Promise<void>((resolve) => {
      firstInserted = resolve;
    });

    const first = database.db.transaction().execute(async (trx) => {
      const item = await new TaskBoardStorage(trx).ensureEpicByExternalKey(
        ORG,
        {
          externalKey: key,
          title: "Holds its transaction open",
          createdBy: USER,
          assigneeId: ASSIGNEE,
        },
      );
      firstInserted();
      await held;
      return item;
    });

    await inserted;
    const second = ensure(ORG, key);
    await waitForAdvisoryLockWait(database);
    releaseFirst();

    const [a, b] = await Promise.all([first, second]);
    expect(b.id).toBe(a.id);
    expect(await countByKey(ORG, key)).toBe(1);
  });

  it("files a new epic when the key's card is not an epic", async () => {
    const key = "channel:conn_4:plain";
    const plain = await storage.create({
      organizationId: ORG,
      title: "Plain card",
      externalKey: key,
      by: USER,
    });
    await sql`
      UPDATE task_board_items SET created_at = now() - interval '1 minute'
      WHERE id = ${plain.id}
    `.execute(database.db);
    const epic = await ensure(ORG, key);
    expect(epic.id).not.toBe(plain.id);
    expect(epic.isEpic).toBe(true);
    expect((await ensure(ORG, key)).id).toBe(epic.id);
  });

  it("refuses the Super Agent, no one, or a non-member as the owner", async () => {
    const key = "channel:conn_5:owner";
    for (const assigneeId of [SUPER_AGENT_ASSIGNEE_ID, "", OUTSIDER]) {
      await expect(
        storage.ensureEpicByExternalKey(ORG, {
          externalKey: key,
          title: "Conversation",
          createdBy: USER,
          assigneeId,
        }),
      ).rejects.toThrow();
    }
    expect(await countByKey(ORG, key)).toBe(0);
  });

  it("files a new epic instead of reusing one a board run could take", async () => {
    for (const [conv, assigneeId] of [
      ["unowned", null],
      ["super-agent", SUPER_AGENT_ASSIGNEE_ID],
    ] as const) {
      const key = `channel:conn_6:${conv}`;
      const claimable = await storage.create({
        organizationId: ORG,
        title: "Claimable epic",
        isEpic: true,
        externalKey: key,
        assigneeId,
        by: USER,
      });
      await sql`
        UPDATE task_board_items SET created_at = now() - interval '1 minute'
        WHERE id = ${claimable.id}
      `.execute(database.db);
      const epic = await ensure(ORG, key);
      expect(epic.id).not.toBe(claimable.id);
      expect(epic.assigneeId).toBe(ASSIGNEE);
      expect((await ensure(ORG, key)).id).toBe(epic.id);
      // The claimable card is left as it was.
      expect((await storage.getById(claimable.id, ORG))?.assigneeId).toBe(
        assigneeId,
      );
    }
  });

  it("files a new epic instead of reusing a done, archived or orphaned one", async () => {
    const LEAVER = "user_ext_key_epic_leaver";
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${LEAVER}, ${`${LEAVER}@test.com`}, false, ${LEAVER}, ${now}, ${now})
    `.execute(database.db);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem_leaver', ${LEAVER}, ${ORG}, 'member', ${now})
    `.execute(database.db);

    for (const [conv, status, assigneeId] of [
      ["done", "done", ASSIGNEE],
      ["archived", "archived", ASSIGNEE],
      ["orphaned", "triage", LEAVER],
    ] as const) {
      const key = `channel:conn_7:${conv}`;
      const stale = await storage.create({
        organizationId: ORG,
        title: "Stale epic",
        isEpic: true,
        status,
        externalKey: key,
        assigneeId,
        by: USER,
      });
      await sql`
        UPDATE task_board_items SET created_at = now() - interval '1 minute'
        WHERE id = ${stale.id}
      `.execute(database.db);
      if (assigneeId === LEAVER) {
        await sql`DELETE FROM "member" WHERE id = 'mem_leaver'`.execute(
          database.db,
        );
      }
      const epic = await ensure(ORG, key);
      expect(epic.id).not.toBe(stale.id);
      expect(epic.status).toBe("triage");
      expect(epic.assigneeId).toBe(ASSIGNEE);
      expect((await ensure(ORG, key)).id).toBe(epic.id);
    }
  });

  it("keeps keys apart across organizations", async () => {
    const key = "channel:conn_2:shared";
    const [a, b] = await Promise.all([
      ensure(ORG, key),
      ensure(OTHER_ORG, key),
    ]);
    expect(a.id).not.toBe(b.id);
    expect(a.organizationId).toBe(ORG);
    expect(b.organizationId).toBe(OTHER_ORG);
  });

  it("finds the newest card on the board, skipping dismissed ones", async () => {
    const key = "channel:conn_3:dup";
    const older = await storage.create({
      organizationId: ORG,
      title: "Older",
      externalKey: key,
      by: USER,
    });
    await sql`
      UPDATE task_board_items SET created_at = now() - interval '1 minute'
      WHERE id = ${older.id}
    `.execute(database.db);
    const newer = await storage.create({
      organizationId: ORG,
      title: "Newer",
      externalKey: key,
      by: USER,
    });
    expect((await storage.findByExternalKey(ORG, key))?.id).toBe(newer.id);

    await database.db
      .updateTable("task_board_items")
      .set({ dismissed_at: new Date().toISOString() })
      .where("id", "=", newer.id)
      .execute();
    expect((await storage.findByExternalKey(ORG, key))?.id).toBe(older.id);
    expect(await storage.findByExternalKey(OTHER_ORG, key)).toBeNull();
  });

  describe("channel origin", () => {
    const originA: ChannelOrigin = {
      conn: "conn_a",
      conv: "1203@g.us",
      msg: "msg_a",
      author: "5511999999999@s.whatsapp.net",
      thread: null,
    };
    const originB: ChannelOrigin = {
      conn: "conn_a",
      conv: "spaces/BBB",
      msg: "msg_b",
      author: null,
      thread: "thread_b",
    };

    it("is set once and read back from the column", async () => {
      const card = await storage.create({
        organizationId: ORG,
        title: "Opened from a channel",
        by: USER,
      });
      expect(await storage.getChannelOrigin(ORG, card.id)).toBeNull();
      expect(await storage.setChannelOrigin(ORG, card.id, originA)).toEqual(
        originA,
      );
      expect(await storage.getChannelOrigin(ORG, card.id)).toEqual(originA);
      // A second write keeps the first origin, and a retry of the same one is
      // a no-op that still answers with it.
      expect(await storage.setChannelOrigin(ORG, card.id, originB)).toEqual(
        originA,
      );
      expect(await storage.setChannelOrigin(ORG, card.id, originA)).toEqual(
        originA,
      );
    });

    it("is scoped to the card's org and validated", async () => {
      const card = await storage.create({
        organizationId: ORG,
        title: "Org-scoped origin",
        by: USER,
      });
      expect(
        await storage.setChannelOrigin(OTHER_ORG, card.id, originA),
      ).toBeNull();
      expect(await storage.getChannelOrigin(ORG, card.id)).toBeNull();
      for (const bad of [
        { ...originA, msg: "" },
        { ...originA, author: "" },
        { ...originA, msg: "m".repeat(1_000_000) },
        // Fields under their own cap, too big as a whole.
        { ...originA, msg: "m".repeat(1000), thread: "t".repeat(1000) },
      ]) {
        await expect(
          storage.setChannelOrigin(ORG, card.id, bad),
        ).rejects.toThrow();
      }
      const raw = await database.db
        .selectFrom("task_board_items")
        .select("channel_origin")
        .where("id", "=", card.id)
        .executeTakeFirstOrThrow();
      expect(raw.channel_origin).toBeNull();
      await storage.setChannelOrigin(ORG, card.id, originA);
      expect(await storage.getChannelOrigin(OTHER_ORG, card.id)).toBeNull();
    });

    it("survives a move under another conversation's epic and a forged marker", async () => {
      const epicA = await ensure(
        ORG,
        conversationEpicKey(originA.conn, originA.conv),
      );
      const epicB = await ensure(
        ORG,
        conversationEpicKey(originB.conn, originB.conv),
      );
      const card = await storage.create({
        organizationId: ORG,
        title: "Work for A",
        description: `Brief.\n\n${formatOrigin(originA)}`,
        parentId: epicA.id,
        by: USER,
      });
      await storage.setChannelOrigin(ORG, card.id, originA);

      // What TASK_BOARD_ITEM_UPDATE can do: reparent and rewrite the text.
      const moved = await storage.update(
        card.id,
        ORG,
        {
          parentId: epicB.id,
          description: `${card.description}\n${formatOrigin(originB)}`,
        },
        USER,
      );
      expect(moved.parentId).toBe(epicB.id);
      // The text now binds to B, but the post-back reads the column.
      expect(
        parseOrigin(moved.description ?? "", {
          conn: originB.conn,
          conv: originB.conv,
        }),
      ).toEqual(originB);
      expect(await storage.getChannelOrigin(ORG, card.id)).toEqual(originA);
    });
  });
});
