/**
 * Studio threads under a run's conversation scope, against real Postgres: a
 * run reads its own thread, the bot chats of its conversation and the threads
 * of cards it sees in a conversation; any other thread, one on no card
 * included, answers as an unknown id.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { conversationEpicKey } from "../../channel-dispatch/conversation-card";
import { mintRunScopeGrant } from "../../core/run-scope";
import type { StudioContext } from "../../core/studio-context";
import { validateThreadOwnership } from "../../api/routes/decopilot/helpers";
import { createThreadMcpRoutes } from "../../api/routes/thread-mcp";
import { ChannelsStorage } from "../../storage/channels";
import type { TaskBoardStorage } from "../../storage/task-board";
import { GLOBAL_SEARCH } from "../search/global-search";
import { TASK_BOARD_ITEM_UPDATE } from "../task-board/update";
import { COLLECTION_THREADS_DELETE } from "./delete";
import { COLLECTION_THREADS_GET } from "./get";
import { COLLECTION_THREADS_LIST } from "./list";
import { COLLECTION_THREAD_MESSAGES_LIST } from "./list-messages";
import { threadsHiddenByRunScope } from "./run-scope";
import { buildThreadTestContext, type ThreadTestEnv } from "./test-helpers";
import { COLLECTION_THREADS_UPDATE } from "./update";

describe("threads under a run's conversation scope", () => {
  let env: ThreadTestEnv;
  let channels: ChannelsStorage;
  let taskBoard: TaskBoardStorage;
  let connectionId: string;

  const threads = {
    own: "thrd_scope_own",
    inScope: "thrd_scope_in",
    deep: "thrd_scope_deep",
    outOfScope: "thrd_scope_out",
    plainCard: "thrd_scope_plain",
    noCard: "thrd_scope_none",
  };
  // Titles outside the "scope " search, so the lists above stay as they are.
  const botChats = {
    in: "thrd_bot_in",
    out: "thrd_bot_out",
    outOnInCard: "thrd_bot_out_on_in_card",
    inOnOutCard: "thrd_bot_in_on_out_card",
    unreadable: "thrd_bot_unreadable",
  };
  const cards = {} as Record<"epicIn" | "plain", string>;

  const ctxFor = (
    metadata?: Record<string, unknown>,
    boundThreadId?: string,
  ): StudioContext =>
    ({
      ...env.ctx,
      auth: {
        ...env.ctx.auth,
        ...(metadata
          ? {
              apiKey: {
                id: "key_run",
                name: "run",
                userId: env.userId,
                metadata,
              },
            }
          : {}),
        ...(boundThreadId ? { boundThreadId } : {}),
      },
      storage: { ...env.ctx.storage, channels },
    }) as unknown as StudioContext;

  const scope = () => ({
    runScope: mintRunScopeGrant(
      {
        conversations: [{ connectionId, conversationId: "in@g.us" }],
        canSend: false,
      },
      env.orgId,
      Date.now() + 60_000,
    ),
  });
  const scoped = () => ctxFor(scope(), threads.own);

  beforeAll(async () => {
    env = await buildThreadTestContext();
    channels = new ChannelsStorage(env.database.db);
    taskBoard = env.ctx.storage.taskBoard;
    const created = await channels.createConnection({
      organizationId: env.orgId,
      source: "whatsapp",
      externalId: "+5500000000001",
    });
    if (!created) throw new Error("connection not created");
    connectionId = created.connection.id;
    await channels.ingest(env.orgId, connectionId, [
      { type: "conversation.upsert", conversation: { id: "in@g.us" } },
      { type: "conversation.upsert", conversation: { id: "out@g.us" } },
    ]);

    const card = (
      title: string,
      extra: { parentId?: string; isEpic?: boolean; externalKey?: string } = {},
    ) =>
      taskBoard
        .create({ organizationId: env.orgId, title, by: env.userId, ...extra })
        .then((item) => item.id);
    cards.epicIn = await card("Conversation in", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "in@g.us"),
    });
    const cardIn = await card("Card in", { parentId: cards.epicIn });
    const subIn = await card("Subtask in", { parentId: cardIn });
    const epicOut = await card("Conversation out", {
      isEpic: true,
      externalKey: conversationEpicKey(connectionId, "out@g.us"),
    });
    const cardOut = await card("Card out", { parentId: epicOut });
    cards.plain = await card("Not from a channel");

    for (const id of Object.values(threads)) {
      await env.ctx.storage.threads.create({
        id,
        title: `scope ${id}`,
        created_by: env.userId,
      });
    }
    await taskBoard.linkThread(cardIn, threads.inScope, env.orgId);
    await taskBoard.linkThread(subIn, threads.deep, env.orgId);
    await taskBoard.linkThread(cardOut, threads.outOfScope, env.orgId);
    await taskBoard.linkThread(cards.plain, threads.plainCard, env.orgId);

    const origins: Record<string, unknown> = {
      [botChats.in]: { connection: connectionId, conversation: "in@g.us" },
      [botChats.out]: { connection: connectionId, conversation: "out@g.us" },
      [botChats.outOnInCard]: {
        connection: connectionId,
        conversation: "out@g.us",
      },
      [botChats.inOnOutCard]: {
        connection: connectionId,
        conversation: "in@g.us",
      },
      [botChats.unreadable]: { connection: connectionId },
    };
    for (const [id, origin] of Object.entries(origins)) {
      await env.ctx.storage.threads.create({
        id,
        title: `bot chat ${id}`,
        created_by: env.userId,
      });
      await env.ctx.storage.threads.update(id, {
        metadata: { channel_origin: origin },
      });
    }
    await taskBoard.linkThread(cardIn, botChats.outOnInCard, env.orgId);
    await taskBoard.linkThread(cardOut, botChats.inOnOutCard, env.orgId);
    await taskBoard.linkThread(cardIn, botChats.unreadable, env.orgId);
  });

  afterAll(async () => {
    await env.close();
  });

  const hiddenThreads = [threads.outOfScope, threads.plainCard, threads.noCard];
  const visibleThreads = [threads.own, threads.inScope, threads.deep];

  const listed = async (ctx: StudioContext) =>
    (
      await COLLECTION_THREADS_LIST.handler(
        { limit: 100, offset: 0, search: "scope " },
        ctx,
      )
    ).items
      .map((t) => t.id)
      .sort();

  it("lists the key's own thread and the threads of in-scope cards", async () => {
    expect(await listed(scoped())).toEqual([...visibleThreads].sort());
    const page = await COLLECTION_THREADS_LIST.handler(
      { limit: 100, offset: 0, search: "scope " },
      scoped(),
    );
    expect(page.totalCount).toBe(visibleThreads.length);
  });

  it("without a scope, lists every thread", async () => {
    expect(await listed(ctxFor())).toEqual(Object.values(threads).sort());
  });

  it("decides a page in one pass", async () => {
    const hidden = await threadsHiddenByRunScope(
      scoped(),
      Object.values(threads),
    );
    expect([...hidden].sort()).toEqual([...hiddenThreads].sort());
    // A child key of a run carries the scope, not the thread.
    expect(
      await threadsHiddenByRunScope(ctxFor(scope()), [threads.own]),
    ).toEqual(new Set([threads.own]));
    expect((await threadsHiddenByRunScope(ctxFor(), hiddenThreads)).size).toBe(
      0,
    );
  });

  it("reads a bot chat of its own conversation, never one of another", async () => {
    const hiddenChats = [
      botChats.out,
      botChats.outOnInCard,
      botChats.inOnOutCard,
      botChats.unreadable,
    ];
    expect(
      [
        ...(await threadsHiddenByRunScope(scoped(), Object.values(botChats))),
      ].sort(),
    ).toEqual([...hiddenChats].sort());
    expect(
      (await COLLECTION_THREADS_GET.handler({ id: botChats.in }, scoped())).item
        ?.id,
    ).toBe(botChats.in);
    for (const id of hiddenChats) {
      expect(
        (await COLLECTION_THREADS_GET.handler({ id }, scoped())).item,
      ).toBeNull();
    }
    expect(
      (await threadsHiddenByRunScope(ctxFor(), Object.values(botChats))).size,
    ).toBe(0);
  });

  it("reads a hidden thread and its messages as unknown ids", async () => {
    for (const id of hiddenThreads) {
      expect(
        (await COLLECTION_THREADS_GET.handler({ id }, scoped())).item,
      ).toBeNull();
      expect(
        await COLLECTION_THREAD_MESSAGES_LIST.handler(
          { thread_id: id } as Parameters<
            typeof COLLECTION_THREAD_MESSAGES_LIST.handler
          >[0],
          scoped(),
        ),
      ).toEqual({ items: [], totalCount: 0, hasMore: false });
    }
    for (const id of visibleThreads) {
      expect(
        (await COLLECTION_THREADS_GET.handler({ id }, scoped())).item?.id,
      ).toBe(id);
    }
    for (const id of hiddenThreads) {
      expect(
        (await COLLECTION_THREADS_GET.handler({ id }, ctxFor())).item?.id,
      ).toBe(id);
    }
  });

  it("drops hidden threads from global search", async () => {
    const found = async (ctx: StudioContext) =>
      (
        await GLOBAL_SEARCH.handler(
          { query: "scope", types: ["thread"], limit: 50 } as Parameters<
            typeof GLOBAL_SEARCH.handler
          >[0],
          ctx,
        )
      ).items
        .map((i) => i.id)
        .sort();
    expect(await found(scoped())).toEqual([...visibleThreads].sort());
    expect(await found(ctxFor())).toEqual(Object.values(threads).sort());
  });

  it("refuses updating or deleting a hidden thread as an unknown id", async () => {
    await expect(
      COLLECTION_THREADS_UPDATE.handler(
        { id: threads.outOfScope, data: { title: "renamed" } },
        scoped(),
      ),
    ).rejects.toThrow("Thread not found in organization");
    await expect(
      COLLECTION_THREADS_DELETE.handler({ id: threads.noCard }, scoped()),
    ).rejects.toThrow(`Thread not found: ${threads.noCard}`);
    expect((await env.ctx.storage.threads.get(threads.outOfScope))?.title).toBe(
      `scope ${threads.outOfScope}`,
    );
    expect(await env.ctx.storage.threads.get(threads.noCard)).not.toBeNull();
    const renamed = await COLLECTION_THREADS_UPDATE.handler(
      { id: threads.inScope, data: { title: "scope renamed" } },
      scoped(),
    );
    expect(renamed.item.title).toBe("scope renamed");
  });

  it("refuses the owner-only thread routes (cancel, queue, voice) on a hidden thread", async () => {
    let current = scoped();
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use(async (c, next) => {
      c.set("studioContext", current);
      await next();
    });
    app.post("/:org/decopilot/cancel/:threadId", async (c) => {
      await validateThreadOwnership(c);
      return c.json({ ok: true });
    });
    const cancel = (id: string) =>
      app.request(`/test-org/decopilot/cancel/${id}`, { method: "POST" });
    for (const id of hiddenThreads) {
      const res = await cancel(id);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Thread not found");
    }
    expect((await cancel(threads.inScope)).status).toBe(200);
    expect((await cancel("thrd_missing")).status).toBe(404);
    current = ctxFor();
    expect((await cancel(threads.outOfScope)).status).toBe(200);
  });

  it("refuses a hidden thread's MCP endpoint, as another thread's", async () => {
    let current = ctxFor(scope());
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use(async (c, next) => {
      c.set("studioContext", current);
      await next();
    });
    app.route("/mcp/thread", createThreadMcpRoutes());
    const post = (id: string) =>
      app.request(`/mcp/thread/${id}`, { method: "POST", body: "{}" });
    for (const id of hiddenThreads) {
      const res = await post(id);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "This key is bound to another thread",
      });
    }
    expect((await post(threads.inScope)).status).not.toBe(403);
    current = ctxFor();
    expect((await post(threads.outOfScope)).status).not.toBe(403);
  });

  it("refuses linking a hidden thread, and moving a card that would open one", async () => {
    await expect(
      TASK_BOARD_ITEM_UPDATE.handler(
        { id: cards.epicIn, linkThreadId: threads.noCard },
        scoped(),
      ),
    ).rejects.toThrow(`Thread not found: ${threads.noCard}`);
    // Filing the plain card under the in-scope epic would open its thread.
    await expect(
      TASK_BOARD_ITEM_UPDATE.handler(
        { id: cards.plain, parentId: cards.epicIn },
        scoped(),
      ),
    ).rejects.toThrow("can't move a card linked to a thread it doesn't read");
    expect(await listed(scoped())).toEqual([...visibleThreads].sort());
  });
});
