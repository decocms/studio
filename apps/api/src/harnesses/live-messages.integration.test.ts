/**
 * Real-Postgres coverage for the Studio half of live messages: which messages
 * may go into a running claude-code turn, and what is stored when they cannot.
 * The daemon's half (delivery, the runner's ack, duplicates) is asserted
 * black-box in `packages/sandbox/daemon-e2e/daemon.dispatch.e2e.test.ts`.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { PartEmitter } from "@/api/routes/decopilot/part-emitter";
import { getSettings, setGlobalSettings } from "@/settings";
import type { Thread } from "@/storage/types";
import {
  setThreadSandboxMapEntry,
  threadBranch,
} from "@/tools/sandbox/thread-repo";
import {
  buildThreadTestContext,
  type ThreadTestEnv,
} from "@/tools/thread/test-helpers";
import {
  daemonRunId,
  deliverLiveMessage,
  liveRunIdOf,
  liveRunSandbox,
} from "./live-messages";

type Message = {
  id: string;
  role: "user";
  parts: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
};

describe("live messages", () => {
  let env: ThreadTestEnv;
  let ctx: StudioContext;
  let thread: Thread;
  let agentId: string;
  let n = 0;

  beforeAll(async () => {
    env = await buildThreadTestContext();
    ctx = env.ctx;
    const agent = await ctx.storage.virtualMcps.create(env.orgId, env.userId, {
      title: "live-messages agent",
      connections: [],
      status: "active",
      pinned: false,
    });
    agentId = agent.id;
  });

  afterAll(async () => {
    await env.close();
  });

  /** A claude-code thread whose turn is running, as dispatch leaves it. */
  beforeEach(async () => {
    const created = await ctx.storage.threads.create({
      id: `thrd_live_${++n}`,
      organization_id: env.orgId,
      created_by: env.userId,
      virtual_mcp_id: agentId,
      harness_id: "claude-code",
      branch: null,
      status: "in_progress",
    });
    await ctx.storage.threads.setRunFence(created.id, "fence-1");
    thread = (await ctx.storage.threads.get(created.id)) as Thread;
  });

  const message = (overrides: Partial<Message> = {}): Message => ({
    id: `msg_${n}_${Math.random().toString(36).slice(2)}`,
    role: "user",
    parts: [{ type: "text", text: "also update the changelog" }],
    metadata: { created_at: new Date().toISOString() },
    ...overrides,
  });

  /** Persist through the real write path, recording what each write stored. */
  function persistence(threadId: string) {
    const emitter = new PartEmitter({
      storage: ctx.storage.threads.messageParts(),
      orgId: env.orgId,
      threadId,
      runId: threadId,
    });
    const written: Array<string | null> = [];
    return {
      written,
      persist: async (m: Message) => {
        written.push(liveRunIdOf(m.metadata));
        await emitter.emitRequestMessage(m);
      },
    };
  }

  async function storedRows(threadId: string, messageId: string) {
    return env.database.db
      .selectFrom("thread_message_parts")
      .select(["kind", "metadata"])
      .where("thread_id", "=", threadId)
      .where("message_id", "=", messageId)
      .execute();
  }

  const deliver = (
    m: Message,
    overrides: Partial<Parameters<typeof deliverLiveMessage<Message>>[0]> = {},
  ) => {
    const { persist, written } = persistence(thread.id);
    return deliverLiveMessage<Message>({
      ctx,
      organizationId: env.orgId,
      thread,
      harnessId: "claude-code",
      userId: env.userId,
      agentId,
      runBranch: threadBranch(thread.id),
      message: m,
      storedLiveRunId: undefined,
      persist,
      ...overrides,
    }).then((result) => ({ ...result, written }));
  };

  /** A run's answer, showing its model read the message. */
  async function answerThatRead(messageId: string) {
    await new PartEmitter({
      storage: ctx.storage.threads.messageParts(),
      orgId: env.orgId,
      threadId: thread.id,
      runId: thread.id,
    }).emitFinal({
      id: `answer_${messageId}`,
      role: "assistant",
      parts: [
        { type: "data-live-message", data: { messageId } },
        { type: "text", text: "Done." },
      ],
    });
  }

  test("a run that cannot be reached falls back to the queue, stored once without a run", async () => {
    const m = message();
    const result = await deliver(m);
    expect(result.outcome).toBe("queue-persisted");
    // Written for the running turn first, then stripped when it refused.
    expect(result.written).toEqual([daemonRunId(thread.id, "fence-1"), null]);
    const rows = await storedRows(thread.id, m.id);
    expect(rows.map((row) => row.kind).sort()).toEqual(["finish", "text"]);
    const finish = rows.find((row) => row.kind === "finish");
    expect(liveRunIdOf(finish?.metadata)).toBeNull();
    expect(liveRunIdOf(result.message.metadata)).toBeNull();
  });

  describe("a run that refuses", () => {
    /**
     * Deliver with the thread's daemon giving `answers` in order, the last one
     * repeating. The waits between attempts run 100 times faster.
     */
    async function deliverTo(
      m: Message,
      answers: Array<() => Response | Promise<Response>>,
      overrides: Parameters<typeof deliver>[1] = {},
    ) {
      await setThreadSandboxMapEntry(
        ctx,
        thread.id,
        env.userId,
        threadBranch(thread.id),
        { sandboxHandle: "sbx-live-retry", previewUrl: null },
      );
      const posts: string[] = [];
      const bodies: unknown[] = [];
      const providers = globalThis as Record<symbol, unknown>;
      const key = Symbol.for("decocms.sandbox.lifecycle.agent-sandbox-runner");
      const provider = providers[key];
      providers[key] = {
        proxyDaemonRequest: async (
          _handle: string,
          path: string,
          init: { body: string },
        ) => {
          posts.push(decodeURIComponent(path));
          bodies.push(JSON.parse(init.body));
          return (answers[posts.length - 1] ?? answers.at(-1))?.();
        },
      };
      const settings = getSettings();
      setGlobalSettings({ ...settings, agentSandboxEnabled: true });
      const realSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: () => void,
        ms = 0,
      ) => realSetTimeout(fn, ms / 100)) as typeof setTimeout);
      try {
        return { ...(await deliver(m, overrides)), posts, bodies };
      } finally {
        timers.mockRestore();
        setGlobalSettings(settings);
        providers[key] = provider;
      }
    }

    const refused = () =>
      Response.json({ error: "no_live_session" }, { status: 409 });
    const route = () =>
      `/_sandbox/runs/${daemonRunId(thread.id, "fence-1")}/messages`;

    test("is asked again while it starts, and takes the message once ready", async () => {
      const result = await deliverTo(message(), [
        refused,
        refused,
        () => Response.json({ delivered: true }),
      ]);
      expect(result.outcome).toBe("delivered");
      expect(result.posts).toEqual([route(), route(), route()]);
      expect(result.written).toEqual([daemonRunId(thread.id, "fence-1")]);
    });

    test("gets three attempts, then the message is queued", async () => {
      const result = await deliverTo(message(), [refused]);
      expect(result.outcome).toBe("queue-persisted");
      expect(result.posts).toHaveLength(3);
      expect(result.written).toEqual([daemonRunId(thread.id, "fence-1"), null]);
    });

    test("is not asked again once it ended", async () => {
      const result = await deliverTo(message(), [
        async () => {
          await ctx.storage.threads.update(thread.id, { status: "completed" });
          return refused();
        },
      ]);
      expect(result.outcome).toBe("queue-persisted");
      expect(result.posts).toHaveLength(1);
    });

    test("took it, though its word was lost: not queued beside the answer", async () => {
      const m = message();
      const result = await deliverTo(m, [
        async () => {
          await answerThatRead(m.id);
          await ctx.storage.threads.update(thread.id, { status: "completed" });
          throw new Error("connection reset");
        },
      ]);
      expect(result.outcome).toBe("delivered");
      expect(result.posts).toHaveLength(1);
      expect(result.written).toEqual([daemonRunId(thread.id, "fence-1")]);
    });

    test("takes the text given for a message with a part only the chat shows", async () => {
      const m = message({
        parts: [
          { type: "data-trigger-event", data: { source: "channels" } },
          { type: "text", text: "fenced event data" },
        ],
      });
      const taken = [() => Response.json({ delivered: true })];
      const whole = await deliverTo(m, taken);
      expect(whole.outcome).toBe("not-attempted");
      expect(whole.posts).toEqual([]);

      const result = await deliverTo(m, taken, { text: "fenced event data" });
      expect(result.outcome).toBe("delivered");
      expect(result.bodies).toEqual([{ id: m.id, text: "fenced event data" }]);
      expect((await storedRows(thread.id, m.id)).length).toBe(3);
    });
  });

  test("a resend after its run is over: delivered if the model read it, queued if not", async () => {
    for (const read of [true, false]) {
      const m = message();
      await deliver(m);
      if (read) await answerThatRead(m.id);
      const result = await deliver(m, {
        thread: { ...thread, status: "completed" },
        storedLiveRunId: daemonRunId(thread.id, "fence-1"),
      });
      expect(result.outcome).toBe(read ? "delivered" : "queue-persisted");
      expect(result.written.at(-1) ?? null).toBeNull();
    }
  });

  test("a run the message may not join takes nothing, and nothing is stored", async () => {
    const m = message();
    const result = await deliver(m, { canJoin: async () => false });
    expect(result.outcome).toBe("not-attempted");
    expect(await storedRows(thread.id, m.id)).toEqual([]);
  });

  test("a resent message that was queued stays queued", async () => {
    const m = message();
    const result = await deliver(m, { storedLiveRunId: null });
    expect(result.outcome).toBe("not-attempted");
    expect(result.written).toEqual([]);
  });

  test("a resent message goes to the run it was sent to, not the current one", async () => {
    await ctx.storage.threads.setRunFence(thread.id, "fence-2");
    const m = message();
    const result = await deliver(m, {
      storedLiveRunId: daemonRunId(thread.id, "fence-1"),
    });
    expect(result.written[0]).toBe(daemonRunId(thread.id, "fence-1"));
    expect(result.outcome).toBe("queue-persisted");
  });

  test("another organization's thread is never delivered into", async () => {
    const m = message();
    const result = await deliver(m, {
      thread: { ...thread, organization_id: "org_456" },
    });
    expect(result.outcome).toBe("not-attempted");
    expect(await storedRows(thread.id, m.id)).toEqual([]);
  });

  test("only the thread's creator delivers into its run", async () => {
    const result = await deliver(message(), { userId: "user_1" });
    expect(result.outcome).toBe("not-attempted");
  });

  test("a turn that is not running, or not claude-code, takes nothing", async () => {
    expect(
      (await deliver(message(), { thread: { ...thread, status: "completed" } }))
        .outcome,
    ).toBe("not-attempted");
    expect((await deliver(message(), { harnessId: "decopilot" })).outcome).toBe(
      "not-attempted",
    );
  });

  test("a message with an attachment, or no text, is queued whole", async () => {
    const withFile = message({
      parts: [
        { type: "text", text: "see this" },
        {
          type: "file",
          url: "https://example.com/a.png",
          mediaType: "image/png",
        },
      ],
    });
    expect((await deliver(withFile)).outcome).toBe("not-attempted");
    const blank = message({ parts: [{ type: "text", text: "   " }] });
    expect((await deliver(blank)).outcome).toBe("not-attempted");
    const oversized = message({
      parts: [{ type: "text", text: "x".repeat(32_001) }],
    });
    expect((await deliver(oversized)).outcome).toBe("not-attempted");
  });

  test("the run's sandbox is the one recorded for the thread", async () => {
    await setThreadSandboxMapEntry(
      ctx,
      thread.id,
      env.userId,
      threadBranch(thread.id),
      { sandboxHandle: "sbx-live-1", previewUrl: null },
    );
    expect(
      await liveRunSandbox(ctx, {
        threadId: thread.id,
        agentId,
        runBranch: threadBranch(thread.id),
        organizationId: env.orgId,
      }),
    ).toBe("sbx-live-1");
    // An agent with no sandbox for this branch has nothing to deliver into.
    expect(
      await liveRunSandbox(ctx, {
        threadId: thread.id,
        agentId,
        runBranch: "some-other-branch",
        organizationId: env.orgId,
      }),
    ).toBeNull();
    // An agent id belonging to another org must not resolve its sandbox.
    expect(
      await liveRunSandbox(ctx, {
        threadId: thread.id,
        agentId,
        runBranch: threadBranch(thread.id),
        organizationId: "org_456",
      }),
    ).toBeNull();
  });
});
