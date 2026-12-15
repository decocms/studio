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
import { TaskBoardStorage } from "../../storage/task-board";
import { TASK_BOARD_ACTIVITY_LIST } from "./activity";
import { TASK_BOARD_COMMENT_LIST } from "./comments";
import { TASK_BOARD_ITEM_LIST } from "./list";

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
