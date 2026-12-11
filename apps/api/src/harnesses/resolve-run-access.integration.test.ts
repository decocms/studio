/**
 * A run's conversation scope, read from what Studio stored, against real
 * Postgres: the thread's channel origin and every conversation on the path of
 * the cards the thread runs for.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { conversationEpicKey } from "../channel-dispatch/conversation-card";
import type { StudioContext } from "../core/studio-context";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../database/test-db-pg";
import { TaskBoardStorage } from "../storage/task-board";
import { OrgScopedThreadStorage, SqlThreadStorage } from "../storage/threads";
import { resolveRunAccess } from "./resolve-run-access";
import { sandboxRunScope } from "./run-sandbox-scope";

describe("resolveRunAccess", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let threads: OrgScopedThreadStorage;
  const suffix = randomUUID().slice(0, 8);
  const userId = `user_${suffix}`;
  const orgId = `org_${suffix}`;
  const organization = { id: orgId, slug: `run-access-${suffix}` };
  const conn = `conn_${suffix}`;
  const ids = {} as Record<
    "epic1" | "epic2" | "cardIn1" | "cardIn2" | "subIn1" | "deepIn1",
    string
  >;

  const ctx = () =>
    ({ storage: { taskBoard, threads } }) as unknown as StudioContext;

  const thread = async (metadata?: Record<string, unknown>) => {
    const created = await threads.create({
      organization_id: orgId,
      created_by: userId,
      title: "run",
    });
    if (metadata) await threads.update(created.id, { metadata });
    return (await threads.get(created.id))!;
  };

  const card = (
    title: string,
    extra: { parentId?: string; isEpic?: boolean; externalKey?: string } = {},
  ) =>
    taskBoard
      .create({ organizationId: orgId, title, by: userId, ...extra })
      .then((item) => item.id);

  const scopeOf = async (
    t: { id: string; metadata?: Record<string, unknown> | null },
    runClass: string | undefined = "new_task",
  ) =>
    (
      await resolveRunAccess(ctx(), {
        organization,
        thread: t,
        runClass,
      })
    ).conversations;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    taskBoard = new TaskBoardStorage(database.db);
    threads = new OrgScopedThreadStorage(
      new SqlThreadStorage(database.db),
      orgId,
    );
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@example.test`}, false, 'Run access test', ${now}, ${now})`.execute(
      database.db,
    );
    await database.db
      .insertInto("organization")
      .values({
        id: orgId,
        name: "Run access",
        slug: organization.slug,
        createdAt: now,
      })
      .execute();
    ids.epic1 = await card("Conversation 1", {
      isEpic: true,
      externalKey: conversationEpicKey(conn, "conv_1@g.us"),
    });
    ids.epic2 = await card("Conversation 2", {
      isEpic: true,
      externalKey: conversationEpicKey(conn, "conv_2@g.us"),
    });
    ids.cardIn1 = await card("Asked in 1", { parentId: ids.epic1 });
    ids.cardIn2 = await card("Asked in 2", { parentId: ids.epic2 });
    ids.subIn1 = await card("Subtask in 1", { parentId: ids.cardIn1 });
    // Nesting rules stop at a subtask; written straight to the table.
    ids.deepIn1 = await card("Three levels under 1");
    await database.db
      .updateTable("task_board_items")
      .set({ parent_id: ids.subIn1 })
      .where("id", "=", ids.deepIn1)
      .execute();
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const only1 = { conversations: [`${conn}:conv_1@g.us`], canSend: true };
  const nothing = { conversations: [], canSend: false };

  it("a card under a conversation epic runs scoped to it, with send", async () => {
    const t = await thread();
    await taskBoard.linkThread(ids.cardIn1, t.id, orgId);
    expect(await scopeOf(t)).toEqual(only1);
    // A retry, or a durable resume, reads the same rows.
    expect(await scopeOf(t, "retry")).toEqual(only1);
  });

  it("a card at any depth under a conversation epic runs scoped to it", async () => {
    for (const id of [ids.subIn1, ids.deepIn1]) {
      const t = await thread();
      await taskBoard.linkThread(id, t.id, orgId);
      expect(await scopeOf(t)).toEqual(only1);
    }
  });

  it("a card three levels under a conversation epic gets a sandbox of that conversation", async () => {
    const t = await thread();
    await taskBoard.linkThread(ids.deepIn1, t.id, orgId);
    const access = await resolveRunAccess(ctx(), {
      organization,
      thread: t,
      runClass: "new_task",
    });
    // What `SandboxDispatchClient.stream` hands `ensureSandbox` as `runScope`.
    expect(sandboxRunScope(access, t.id)).toEqual({
      key: expect.stringMatching(/^run-[0-9a-f]{16}$/),
      conversations: [{ connectionId: conn, conversationId: "conv_1@g.us" }],
      threadId: t.id,
    });

    const plain = await thread();
    await taskBoard.linkThread(
      await card("Not from a channel"),
      plain.id,
      orgId,
    );
    const unscoped = await resolveRunAccess(ctx(), {
      organization,
      thread: plain,
      runClass: "new_task",
    });
    expect(sandboxRunScope(unscoped, plain.id)).toBeUndefined();
  });

  it("a card whose path carries one conversation twice runs scoped to it", async () => {
    const opened = await card("Opened in 1, filed in 1", {
      parentId: ids.epic1,
    });
    await taskBoard.setChannelOrigin(orgId, opened, {
      conn,
      conv: "conv_1@g.us",
      msg: "msg_2",
      author: null,
      thread: null,
    });
    const t = await thread();
    await taskBoard.linkThread(opened, t.id, orgId);
    expect(await scopeOf(t)).toEqual(only1);
  });

  it("a card whose own path carries two conversations reads no channel data", async () => {
    // Its nearest conversation is 1, but it sits in conversation 2's tree.
    const opened = await card("Opened in 1, filed in 2", {
      parentId: ids.epic2,
    });
    await taskBoard.setChannelOrigin(orgId, opened, {
      conn,
      conv: "conv_1@g.us",
      msg: "msg_3",
      author: null,
      thread: null,
    });
    const sub = await card("Its subtask", { parentId: opened });
    for (const id of [opened, sub]) {
      const t = await thread();
      await taskBoard.linkThread(id, t.id, orgId);
      expect(await scopeOf(t)).toEqual(nothing);
    }
  });

  it("a card whose nearest conversation reads but an ancestor's can't reads no channel data", async () => {
    const broken = await card("Broken epic above", {
      isEpic: true,
      externalKey: "channel:",
    });
    const opened = await card("Opened in 1, under a broken epic", {
      parentId: broken,
    });
    await taskBoard.setChannelOrigin(orgId, opened, {
      conn,
      conv: "conv_1@g.us",
      msg: "msg_4",
      author: null,
      thread: null,
    });
    const t = await thread();
    await taskBoard.linkThread(opened, t.id, orgId);
    expect(await scopeOf(t)).toEqual(nothing);
  });

  it("a card a channel opened runs scoped to its own origin", async () => {
    const opened = await card("Opened from 1");
    await taskBoard.setChannelOrigin(orgId, opened, {
      conn,
      conv: "conv_1@g.us",
      msg: "msg_1",
      author: null,
      thread: null,
    });
    const t = await thread();
    await taskBoard.linkThread(opened, t.id, orgId);
    expect(await scopeOf(t)).toEqual(only1);
  });

  it("a card of no conversation runs unscoped", async () => {
    const plain = await card("Not from a channel");
    const t = await thread();
    await taskBoard.linkThread(plain, t.id, orgId);
    expect(await scopeOf(t)).toBeUndefined();
  });

  it("a thread on cards of two conversations reads no channel data", async () => {
    const t = await thread();
    await taskBoard.linkThread(ids.cardIn1, t.id, orgId);
    await taskBoard.linkThread(ids.cardIn2, t.id, orgId);
    expect(await scopeOf(t)).toEqual(nothing);
  });

  it("a thread origin and its card disagreeing read no channel data", async () => {
    const t = await thread({
      channel_origin: { connection: conn, conversation: "conv_2@g.us" },
    });
    await taskBoard.linkThread(ids.cardIn1, t.id, orgId);
    expect(await scopeOf(t)).toEqual(nothing);
  });

  it("a card under an epic whose key can't be read reads no channel data", async () => {
    const broken = await card("Broken epic", {
      isEpic: true,
      externalKey: "channel:",
    });
    const child = await card("Under it", { parentId: broken });
    const t = await thread();
    await taskBoard.linkThread(child, t.id, orgId);
    expect(await scopeOf(t)).toEqual(nothing);
  });

  it("a chat with a stored origin runs scoped to it", async () => {
    const t = await thread({
      channel_origin: { connection: conn, conversation: "conv_1@g.us" },
    });
    expect(await scopeOf(t, undefined)).toEqual(only1);
  });

  it("a stored origin in a shape that can't be read reads no channel data", async () => {
    const t = await thread({ channel_origin: { connection: conn } });
    expect(await scopeOf(t, undefined)).toEqual(nothing);
  });

  it("a chat without an origin runs unscoped", async () => {
    expect(await scopeOf(await thread(), undefined)).toBeUndefined();
    expect(
      await scopeOf(await thread({ channel_origin: null }), undefined),
    ).toBeUndefined();
  });
});
