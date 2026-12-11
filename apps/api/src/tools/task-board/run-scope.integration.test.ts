/**
 * The board under a run's conversation scope, against real Postgres: a
 * conversation epic, its cards and a card a channel opened are hidden when
 * their conversation is out of scope; cards of no conversation stay.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { conversationEpicKey } from "../../channel-dispatch/conversation-card";
import { mintRunScopeGrant, type RunScopeInput } from "../../core/run-scope";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { ChannelsStorage } from "../../storage/channels";
import { ConnectionStorage } from "../../storage/connection";
import { DemoBoardStorage } from "../../storage/demo-board";
import { RepositoryStorage } from "../../storage/repositories";
import { createAutomationsStorage } from "../../storage/automations";
import { NotificationStorage } from "../../storage/notifications";
import { TaskBoardStorage } from "../../storage/task-board";
import { TASK_BOARD_ACTIVITY_LIST } from "./activity";
import {
  TASK_BOARD_COMMENT_CREATE,
  TASK_BOARD_COMMENT_DELETE,
  TASK_BOARD_COMMENT_LIST,
  TASK_BOARD_COMMENT_UPDATE,
} from "./comments";
import { TASK_BOARD_ITEM_CREATE } from "./create";
import { TASK_BOARD_ITEM_DELETE } from "./delete";
import { TASK_BOARD_ITEM_LIST } from "./list";
import { TASK_BOARD_ITEM_RERUN } from "./rerun";
import { hiddenByRunScope } from "./run-scope-filter";
import { TASK_BOARD_ITEM_UPDATE } from "./update";

type ListInput = Parameters<typeof TASK_BOARD_ITEM_LIST.handler>[0];

describe("the board under a run's conversation scope", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let channels: ChannelsStorage;
  let connectionId: string;
  const suffix = randomUUID().slice(0, 8);
  const userId = `user_${suffix}`;
  const orgId = `org_${suffix}`;
  const orgSlug = `run-scope-${suffix}`;

  const ids = {} as Record<
    | "epicA"
    | "cardA"
    | "epicB"
    | "cardB"
    | "openedFromB"
    | "unreadable"
    | "plain",
    string
  >;

  const ctxFor = (metadata?: Record<string, unknown>) =>
    ({
      auth: {
        user: { id: userId, email: `${userId}@example.test` },
        ...(metadata
          ? { apiKey: { id: "key_run", name: "run", userId, metadata } }
          : {}),
      },
      organization: { id: orgId, slug: orgSlug, name: "Run scope test" },
      db: database.db,
      storage: {
        taskBoard,
        channels,
        connections: new ConnectionStorage(
          database.db,
          new CredentialVault("task-board-run-scope-test"),
        ),
        repositories: new RepositoryStorage(database.db),
        demoBoard: new DemoBoardStorage(database.db),
      },
      access: { check: async () => {}, getRole: () => "owner" },
    }) as unknown as StudioContext;

  const runKey = (scope: RunScopeInput) => ({
    runScope: mintRunScopeGrant(scope, orgId, Date.now() + 60_000),
  });

  const listed = async (metadata?: Record<string, unknown>) =>
    (
      await TASK_BOARD_ITEM_LIST.handler(
        TASK_BOARD_ITEM_LIST.inputSchema.parse({}) as ListInput,
        ctxFor(metadata),
      )
    ).items
      .map((i) => i.id)
      .sort();

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    taskBoard = new TaskBoardStorage(database.db);
    channels = new ChannelsStorage(database.db);
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@example.test`}, false, 'Run scope test', ${now}, ${now})`.execute(
      database.db,
    );
    await database.db
      .insertInto("organization")
      .values({ id: orgId, name: "Run scope", slug: orgSlug, createdAt: now })
      .execute();
    const created = await channels.createConnection({
      organizationId: orgId,
      source: "whatsapp",
      externalId: `+55000${suffix}`,
    });
    if (!created) throw new Error("connection not created");
    connectionId = created.connection.id;
    await channels.ingest(orgId, connectionId, [
      { type: "conversation.upsert", conversation: { id: "a@g.us" } },
      { type: "conversation.upsert", conversation: { id: "b@g.us" } },
    ]);

    const card = (
      title: string,
      extra: { parentId?: string; isEpic?: boolean; externalKey?: string } = {},
    ) =>
      taskBoard
        .create({ organizationId: orgId, title, by: userId, ...extra })
        .then((item) => item.id);
    ids.epicA = await card("Conversation A", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "a@g.us"),
    });
    ids.cardA = await card("Asked in A", { parentId: ids.epicA });
    ids.epicB = await card("Conversation B", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "b@g.us"),
    });
    ids.cardB = await card("Asked in B", { parentId: ids.epicB });
    ids.openedFromB = await card("Opened from B");
    await taskBoard.setChannelOrigin(orgId, ids.openedFromB, {
      conn: connectionId,
      conv: "b@g.us",
      msg: "m1",
      author: null,
      thread: null,
    });
    ids.unreadable = await card("Unreadable conversation", {
      isEpic: true,
      externalKey: "channel:",
    });
    ids.plain = await card("Not from a channel");
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("without a scope, every card shows", async () => {
    expect(await listed()).toEqual(Object.values(ids).sort());
    expect(await listed({})).toEqual(Object.values(ids).sort());
  });

  it("shows the conversations in scope and the cards of none", async () => {
    const onlyA = runKey({
      conversations: [{ connectionId, conversationId: "a@g.us" }],
      canSend: false,
    });
    expect(await listed(onlyA)).toEqual(
      [ids.epicA, ids.cardA, ids.plain].sort(),
    );
  });

  it("an empty or unsigned scope shows only the cards of no conversation", async () => {
    expect(await listed(runKey({ canSend: false }))).toEqual([ids.plain]);
    expect(
      await listed({
        runScope: { conversations: [`${connectionId}:b@g.us`] },
      }),
    ).toEqual([ids.plain]);
  });

  it("a hidden card's comments and history read as a card that isn't there", async () => {
    await taskBoard.createComment({
      taskBoardItemId: ids.cardB,
      organizationId: orgId,
      authorId: userId,
      body: "about B",
    });
    await taskBoard.recordActivity({
      taskBoardItemId: ids.cardB,
      action: "created",
      actorId: userId,
    });
    const onlyA = runKey({
      conversations: [{ connectionId, conversationId: "a@g.us" }],
      canSend: false,
    });
    const comments = (metadata?: Record<string, unknown>) =>
      TASK_BOARD_COMMENT_LIST.handler(
        { taskBoardItemId: ids.cardB },
        ctxFor(metadata),
      );
    expect((await comments()).comments).toHaveLength(1);
    expect((await comments(onlyA)).comments).toEqual([]);
    const activity = (metadata?: Record<string, unknown>) =>
      TASK_BOARD_ACTIVITY_LIST.handler(
        { taskBoardItemId: ids.cardB },
        ctxFor(metadata),
      );
    expect((await activity()).activity.length).toBeGreaterThan(0);
    expect((await activity(onlyA)).activity).toEqual([]);
  });
});

/**
 * A run's scope over the whole path: a card at any depth under an epic, the
 * card's own origin and its epic's both count, and writes that name a hidden
 * card answer as if it weren't there.
 */
describe("the board path under a run's conversation scope", () => {
  let database: StudioDatabase;
  let taskBoard: TaskBoardStorage;
  let channels: ChannelsStorage;
  let connectionId: string;
  const suffix = randomUUID().slice(0, 8);
  const userId = `user_${suffix}`;
  const orgId = `org_${suffix}`;
  const orgSlug = `run-path-${suffix}`;

  const ids = {} as Record<
    | "epicIn"
    | "cardIn"
    | "subIn"
    | "epicOut"
    | "cardOut"
    | "subOut"
    | "inOriginUnderOut"
    | "plain",
    string
  >;

  const ctxFor = (metadata?: Record<string, unknown>) =>
    ({
      timings: {
        measure: async <T>(_name: string, cb: () => Promise<T>) => await cb(),
      },
      auth: {
        user: { id: userId, email: `${userId}@example.test`, name: "Run" },
        ...(metadata
          ? { apiKey: { id: "key_run", name: "run", userId, metadata } }
          : {}),
      },
      organization: { id: orgId, slug: orgSlug, name: "Run path test" },
      db: database.db,
      storage: {
        taskBoard,
        channels,
        notifications: new NotificationStorage(database.db),
        automations: createAutomationsStorage(database.db),
        connections: new ConnectionStorage(
          database.db,
          new CredentialVault("task-board-run-path-test"),
        ),
        repositories: new RepositoryStorage(database.db),
        demoBoard: new DemoBoardStorage(database.db),
      },
      access: { check: async () => {}, getRole: () => "owner" },
    }) as unknown as StudioContext;

  const inScope = () => ({
    runScope: mintRunScopeGrant(
      {
        conversations: [{ connectionId, conversationId: "in@g.us" }],
        canSend: false,
      },
      orgId,
      Date.now() + 60_000,
    ),
  });

  const listed = async (metadata?: Record<string, unknown>) =>
    (
      await TASK_BOARD_ITEM_LIST.handler(
        TASK_BOARD_ITEM_LIST.inputSchema.parse({}) as ListInput,
        ctxFor(metadata),
      )
    ).items
      .map((i) => i.id)
      .sort();

  const card = (
    title: string,
    extra: { parentId?: string; isEpic?: boolean; externalKey?: string } = {},
  ) =>
    taskBoard
      .create({ organizationId: orgId, title, by: userId, ...extra })
      .then((item) => item.id);

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    taskBoard = new TaskBoardStorage(database.db);
    channels = new ChannelsStorage(database.db);
    const now = new Date().toISOString();
    await sql`INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${`${userId}@example.test`}, false, 'Run path test', ${now}, ${now})`.execute(
      database.db,
    );
    await database.db
      .insertInto("organization")
      .values({ id: orgId, name: "Run path", slug: orgSlug, createdAt: now })
      .execute();
    const created = await channels.createConnection({
      organizationId: orgId,
      source: "whatsapp",
      externalId: `+55111${suffix}`,
    });
    if (!created) throw new Error("connection not created");
    connectionId = created.connection.id;
    await channels.ingest(orgId, connectionId, [
      { type: "conversation.upsert", conversation: { id: "in@g.us" } },
      { type: "conversation.upsert", conversation: { id: "out@g.us" } },
    ]);

    ids.epicIn = await card("Conversation in", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "in@g.us"),
    });
    ids.cardIn = await card("Card in", { parentId: ids.epicIn });
    ids.subIn = await card("Subtask in", { parentId: ids.cardIn });
    ids.epicOut = await card("Conversation out", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "out@g.us"),
    });
    ids.cardOut = await card("Card out", { parentId: ids.epicOut });
    ids.subOut = await card("Subtask out", { parentId: ids.cardOut });
    ids.inOriginUnderOut = await card("Opened in, filed out", {
      parentId: ids.epicOut,
    });
    await taskBoard.setChannelOrigin(orgId, ids.inOriginUnderOut, {
      conn: connectionId,
      conv: "in@g.us",
      msg: "m1",
      author: null,
      thread: null,
    });
    ids.plain = await card("Not from a channel");
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("hides every level under an out-of-scope epic and a mixed path", async () => {
    expect(await listed(inScope())).toEqual(
      [ids.epicIn, ids.cardIn, ids.subIn, ids.plain].sort(),
    );
    expect(await listed()).toEqual(Object.values(ids).sort());
  });

  it("names each item's conversations nearest first", async () => {
    const paths = await taskBoard.conversationsOfItems(orgId, [
      ids.subOut,
      ids.inOriginUnderOut,
      ids.plain,
    ]);
    const out = { connectionId, conversationId: "out@g.us" };
    const inside = { connectionId, conversationId: "in@g.us" };
    expect(paths.get(ids.subOut)).toEqual([out]);
    expect(paths.get(ids.inOriginUnderOut)).toEqual([inside, out]);
    expect(paths.has(ids.plain)).toBe(false);
  });

  it("finds the nearest conversation of a card", async () => {
    const nearest = (id: string) => taskBoard.nearestConversationOf(orgId, id);
    expect(await nearest(ids.subIn)).toEqual({
      connectionId,
      conversationId: "in@g.us",
    });
    expect(await nearest(ids.inOriginUnderOut)).toEqual({
      connectionId,
      conversationId: "in@g.us",
    });
    expect(await nearest(ids.epicOut)).toEqual({
      connectionId,
      conversationId: "out@g.us",
    });
    expect(await nearest(ids.plain)).toBeNull();
    expect(await nearest("tbi_missing")).toBeNull();
  });

  it("hides a card whose path is cut, and one past the depth cap", async () => {
    // Nesting rules can't build either; written straight to the table.
    const loopA = await card("Loop A");
    const loopB = await card("Loop B");
    await database.db
      .updateTable("task_board_items")
      .set({ parent_id: loopB })
      .where("id", "=", loopA)
      .execute();
    await database.db
      .updateTable("task_board_items")
      .set({ parent_id: loopA })
      .where("id", "=", loopB)
      .execute();
    let deep = await card("Deep root");
    for (let i = 0; i < 40; i++) {
      const next = await card(`Deep ${i}`);
      await database.db
        .updateTable("task_board_items")
        .set({ parent_id: deep })
        .where("id", "=", next)
        .execute();
      deep = next;
    }
    const hidden = await hiddenByRunScope(ctxFor(inScope()), orgId, [
      loopA,
      deep,
      ids.plain,
    ]);
    expect([...hidden].sort()).toEqual([loopA, deep].sort());
    expect((await hiddenByRunScope(ctxFor(), orgId, [loopA, deep])).size).toBe(
      0,
    );
    for (const id of [loopA, loopB]) {
      await database.db
        .updateTable("task_board_items")
        .set({ parent_id: null })
        .where("id", "=", id)
        .execute();
    }
  });

  it("refuses writes on a hidden card as on an unknown id", async () => {
    const scoped = ctxFor(inScope());
    const unknown = (id: string) => `Task board item not found: ${id}`;
    for (const id of [ids.subOut, ids.inOriginUnderOut, ids.epicOut]) {
      await expect(
        TASK_BOARD_ITEM_UPDATE.handler({ id, title: "renamed" }, scoped),
      ).rejects.toThrow(unknown(id));
    }
    await expect(
      TASK_BOARD_ITEM_RERUN.handler({ id: ids.cardOut }, scoped),
    ).rejects.toThrow(unknown(ids.cardOut));
    await expect(
      TASK_BOARD_ITEM_DELETE.handler({ id: ids.cardOut }, scoped),
    ).rejects.toThrow(unknown(ids.cardOut));
    await expect(
      TASK_BOARD_COMMENT_CREATE.handler(
        { taskBoardItemId: ids.cardOut, body: "hi", audience: "internal" },
        scoped,
      ),
    ).rejects.toThrow("Task board item not found");
    expect((await taskBoard.getById(ids.cardOut, orgId))?.title).toBe(
      "Card out",
    );
    expect(await taskBoard.listComments(ids.cardOut, orgId)).toEqual([]);
  });

  it("refuses moving a card under a hidden one", async () => {
    await expect(
      TASK_BOARD_ITEM_UPDATE.handler(
        { id: ids.plain, parentId: ids.epicOut },
        ctxFor(inScope()),
      ),
    ).rejects.toThrow(`Parent card not found: ${ids.epicOut}`);
    expect((await taskBoard.getById(ids.plain, orgId))?.parentId).toBeNull();
  });

  it("refuses edits and deletes of a hidden card's comments", async () => {
    const comment = await taskBoard.createComment({
      taskBoardItemId: ids.cardOut,
      organizationId: orgId,
      authorId: userId,
      body: "about out",
    });
    if (!comment) throw new Error("comment not created");
    const scoped = ctxFor(inScope());
    await expect(
      TASK_BOARD_COMMENT_UPDATE.handler(
        { id: comment.id, body: "edited" },
        scoped,
      ),
    ).rejects.toThrow("Comment not found");
    expect(
      await TASK_BOARD_COMMENT_DELETE.handler({ id: comment.id }, scoped),
    ).toEqual({ success: false });
    expect((await taskBoard.getComment(comment.id, orgId))?.body).toBe(
      "about out",
    );
    // Without a scope the same edit and delete go through.
    const edited = await TASK_BOARD_COMMENT_UPDATE.handler(
      { id: comment.id, body: "edited" },
      ctxFor(),
    );
    expect(edited.comment.body).toBe("edited");
    expect(
      await TASK_BOARD_COMMENT_DELETE.handler({ id: comment.id }, ctxFor()),
    ).toEqual({ success: true });
  });

  it("allows writes on an in-scope card and its comments", async () => {
    const scoped = ctxFor(inScope());
    const updated = await TASK_BOARD_ITEM_UPDATE.handler(
      { id: ids.subIn, title: "Subtask in, renamed" },
      scoped,
    );
    expect(updated.item.title).toBe("Subtask in, renamed");
    const { comment } = await TASK_BOARD_COMMENT_CREATE.handler(
      { taskBoardItemId: ids.cardIn, body: "on it", audience: "internal" },
      scoped,
    );
    const edited = await TASK_BOARD_COMMENT_UPDATE.handler(
      { id: comment.id, body: "on it, edited" },
      scoped,
    );
    expect(edited.comment.body).toBe("on it, edited");
    expect(
      await TASK_BOARD_COMMENT_DELETE.handler({ id: comment.id }, scoped),
    ).toEqual({ success: true });
    // Past the scope guard: refused for what the card is, not as unknown.
    await expect(
      TASK_BOARD_ITEM_RERUN.handler({ id: ids.cardIn }, scoped),
    ).rejects.toThrow("Only a task assigned to the Super Agent");
    const doomed = await card("Doomed", { parentId: ids.epicIn });
    expect(
      await TASK_BOARD_ITEM_DELETE.handler({ id: doomed }, scoped),
    ).toEqual({ success: true });
  });

  it("creates under an in-scope epic and refuses under a hidden one", async () => {
    const scoped = ctxFor(inScope());
    const create = (parentId: string, metadata = scoped) =>
      TASK_BOARD_ITEM_CREATE.handler(
        TASK_BOARD_ITEM_CREATE.inputSchema.parse({
          title: "Filed by a run",
          parentId,
        }) as Parameters<typeof TASK_BOARD_ITEM_CREATE.handler>[0],
        metadata,
      );
    const under = await create(ids.epicIn);
    expect(under.item.parentId).toBe(ids.epicIn);
    expect(await listed(inScope())).toContain(under.item.id);
    await expect(create(ids.epicOut)).rejects.toThrow(
      `Parent card not found: ${ids.epicOut}`,
    );
    await expect(create(ids.cardOut)).rejects.toThrow(
      `Parent card not found: ${ids.cardOut}`,
    );
    // Without a scope, the same create goes through.
    const unscoped = await create(ids.epicOut, ctxFor());
    expect(unscoped.item.parentId).toBe(ids.epicOut);
  });

  it("without a scope, writes on any card go through", async () => {
    const updated = await TASK_BOARD_ITEM_UPDATE.handler(
      { id: ids.subOut, title: "Subtask out, renamed" },
      ctxFor(),
    );
    expect(updated.item.title).toBe("Subtask out, renamed");
    const { comment } = await TASK_BOARD_COMMENT_CREATE.handler(
      { taskBoardItemId: ids.cardOut, body: "noted", audience: "internal" },
      ctxFor(),
    );
    expect(comment.taskBoardItemId).toBe(ids.cardOut);
    await expect(
      TASK_BOARD_ITEM_RERUN.handler({ id: ids.cardOut }, ctxFor()),
    ).rejects.toThrow("Only a task assigned to the Super Agent");
    const doomed = await card("Doomed out", { parentId: ids.epicOut });
    expect(
      await TASK_BOARD_ITEM_DELETE.handler({ id: doomed }, ctxFor()),
    ).toEqual({ success: true });
  });
});
