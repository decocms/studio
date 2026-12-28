import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessStreamInputWire } from "@decocms/sandbox/dispatch/schemas";

/**
 * Which CLI turn a result closes. The scripted messages are what Claude Code
 * 2.1.x writes: a result names the messages its turn read
 * (`user_message_uuids`), and one for a turn nobody sent carries an `origin`.
 */

type Message = Record<string, unknown>;
/** One CLI process: reads the turns it is sent, writes its messages. */
type Cli = (next: () => Promise<SDKUserMessage>) => AsyncGenerator<Message>;

/** The CLI each `query` call starts, in order. */
let clis: Cli[] = [];
let queries = 0;
let ended = 0;

mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  // The runner imports these too; no test here reaches them.
  forkSession: async () => ({ sessionId: "" }),
  getSessionMessages: async () => [],
  query: ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
    const cli = clis[queries++];
    if (!cli) throw new Error("unexpected query");
    const turns = prompt[Symbol.asyncIterator]();
    const messages = cli(async () => (await turns.next()).value);
    return {
      [Symbol.asyncIterator]: () => messages,
      interrupt: async () => {},
      // A silent CLI never settles a generator's own `return`.
      return: async () => {
        ended++;
        return { done: true, value: undefined };
      },
    };
  },
}));

const init = {
  type: "system",
  subtype: "init",
  tools: [],
  skills: [],
  mcp_servers: [],
};

function* answer(id: string, text: string): Generator<Message> {
  const stream = (event: Message) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event,
  });
  yield stream({ type: "message_start", message: { id } });
  yield stream({
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  yield stream({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });
  yield stream({ type: "content_block_stop", index: 0 });
  yield {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: `${id}-a`,
    message: { id, content: [{ type: "text", text }] },
  };
}

const result = (extra: Message = {}): Message => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  result: "",
  uuid: crypto.randomUUID(),
  usage: { input_tokens: 1, output_tokens: 1 },
  ...extra,
});
const resultOf = (turn: SDKUserMessage, extra: Message = {}) =>
  result({ user_message_uuids: [turn.uuid], ...extra });
/** What a resumed CLI writes first for a task that died with its process. */
const deadTaskResult = result({
  num_turns: 0,
  origin: { kind: "task-notification" },
});

/** Never settles: a CLI that writes nothing more. */
const silence = () => new Promise<never>(() => {});

const input = {
  threadId: "thrd_1",
  userMessage: { parts: [{ type: "text", text: "hi" }] },
  harness: {},
  workspace: { cwd: null },
  models: { thinking: { id: "m", title: "M", credentialId: "c" } },
  mcp: { url: "", headers: {}, expiresAt: 1 },
  mode: "default",
  temperature: 0,
  toolApprovalLevel: "auto",
  user: { id: "u", email: "e@x.com" },
  organizationId: "org_1",
  agent: { id: "agent_1" },
} as HarnessStreamInputWire;

let copies = 0;
/** A private copy of the runner: it keeps one SDK session per process. */
async function runner() {
  const { runClaudeCode }: typeof import("./claude-code") = await import(
    `./claude-code?turn-results-${copies++}`
  );
  /** One Studio turn: its text, how it finished, and what failed it. */
  return async () => {
    const chunks: { type: string; delta?: string; finishReason?: string }[] =
      [];
    let error: string | undefined;
    await runClaudeCode(input, (frame) => {
      chunks.push(...(frame.chunks as typeof chunks));
      error ??= frame.error?.message;
    });
    return {
      text: chunks
        .filter((chunk) => chunk.type === "text-delta")
        .map((chunk) => chunk.delta),
      finish: chunks
        .filter((chunk) => chunk.type === "finish")
        .map((chunk) => chunk.finishReason),
      error,
    };
  };
}

const realSetTimeout = globalThis.setTimeout;
/** The minute-long waits the runner armed; each one elapses in milliseconds. */
let waits: number[] = [];

beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "runner-"));
  process.env.HARNESS_RUNNER_PERSISTENT = "1";
  clis = [];
  queries = 0;
  ended = 0;
  waits = [];
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    if (ms < 60_000) return realSetTimeout(fn, ms);
    waits.push(ms);
    return realSetTimeout(fn, 20);
  }) as typeof setTimeout;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  delete process.env.HARNESS_RUNNER_PERSISTENT;
});

describe("a result that closes another turn", () => {
  test.each([
    ["a task the resumed session left behind", deadTaskResult],
    [
      "a message that is not this run's",
      result({ user_message_uuids: [crypto.randomUUID()] }),
    ],
  ])("%s: the run goes on to its own answer", async (_, early) => {
    clis = [
      async function* (next) {
        const first = await next();
        yield init;
        yield early;
        yield init;
        yield* answer("msg_1", "First");
        yield resultOf(first);
        const second = await next();
        yield* answer("msg_2", "Second");
        yield resultOf(second);
      },
    ];
    const turn = await runner();
    expect(await turn()).toEqual({
      text: ["First"],
      finish: ["stop"],
      error: undefined,
    });
    // The kept session answers the next message with that message's output.
    expect((await turn()).text).toEqual(["Second"]);
    expect(queries).toBe(1);
  });

  test("nothing after it: the run fails in a bounded time and the session is not reused", async () => {
    clis = [
      async function* (next) {
        await next();
        yield init;
        yield deadTaskResult;
        await silence();
      },
      async function* (next) {
        const own = await next();
        yield init;
        yield* answer("msg_2", "Second");
        yield resultOf(own);
      },
    ];
    const turn = await runner();
    const failed = await turn();
    expect(failed.error).toBe("claude-code ended without a result");
    expect(failed.text).toEqual([]);
    expect(waits).toEqual([120_000]);
    expect(ended).toBeGreaterThan(0);
    expect((await turn()).text).toEqual(["Second"]);
    expect(queries).toBe(2);
  });

  test("the bound ends once the CLI takes the message, however slow the model is", async () => {
    clis = [
      async function* (next) {
        const own = await next();
        yield init;
        yield deadTaskResult;
        yield {
          type: "system",
          subtype: "status",
          status: "requesting",
          user_message_uuids: [own.uuid],
        };
        await Bun.sleep(60);
        yield* answer("msg_1", "Slow");
        yield resultOf(own);
      },
    ];
    const turn = await runner();
    expect(await turn()).toEqual({
      text: ["Slow"],
      finish: ["stop"],
      error: undefined,
    });
  });
});

describe("a result that closes this run's turn", () => {
  test.each([
    ["names the message", (turn: SDKUserMessage) => resultOf(turn)],
    ["names nothing, from an older CLI", () => result()],
  ])("%s: the run ends on it, output or not", async (_, own) => {
    clis = [
      async function* (next) {
        const first = await next();
        yield init;
        yield* answer("msg_1", "First");
        yield own(first);
        // A command like /compact: a turn with no output at all.
        yield own(await next());
        await silence();
      },
    ];
    const turn = await runner();
    expect((await turn()).text).toEqual(["First"]);
    expect(await turn()).toEqual({
      text: [],
      finish: ["stop"],
      error: undefined,
    });
    expect(waits).toEqual([]);
    expect(queries).toBe(1);
  });

  test("a command's printed output is its answer", async () => {
    clis = [
      async function* (next) {
        const own = await next();
        yield init;
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          uuid: "a1",
          message: { id: "a1", content: [{ type: "text", text: "$0.00" }] },
        };
        yield resultOf(own, { num_turns: 0, local_command: "cost" });
      },
    ];
    const turn = await runner();
    expect(await turn()).toEqual({
      text: ["$0.00"],
      finish: ["stop"],
      error: undefined,
    });
  });

  test("an interrupted turn ends at once, as an error", async () => {
    clis = [
      async function* (next) {
        const own = await next();
        yield init;
        yield resultOf(own, {
          subtype: "error_during_execution",
          is_error: true,
          terminal_reason: "aborted_streaming",
        });
        await silence();
      },
    ];
    const turn = await runner();
    expect((await turn()).finish).toEqual(["error"]);
    expect(waits).toEqual([]);
  });
});

describe("a run with a background task", () => {
  const started = {
    type: "system",
    subtype: "task_started",
    task_id: "t1",
    is_backgrounded: true,
  };
  const settled = {
    type: "system",
    subtype: "task_notification",
    task_id: "t1",
  };

  test("goes on to the turn that reports it", async () => {
    clis = [
      async function* (next) {
        const own = await next();
        yield init;
        yield started;
        yield* answer("msg_1", "Waiting");
        yield resultOf(own);
        yield settled;
        yield* answer("msg_2", "Done");
        yield result({ origin: { kind: "task-notification" } });
      },
    ];
    const turn = await runner();
    expect(await turn()).toEqual({
      text: ["Waiting", "Done"],
      finish: ["stop"],
      error: undefined,
    });
  });

  const state = (value: string) => ({
    type: "system",
    subtype: "session_state_changed",
    state: value,
  });

  test.each([
    ["unread: goes on to the turn that reports it", ["Waiting", "Done"]],
    ["read in that turn: ends as the CLI goes idle", ["Done"]],
  ])("settled before the turn ended, %s", async (_, [first, ...reported]) => {
    clis = [
      async function* (next) {
        const own = await next();
        yield state("running");
        yield init;
        yield started;
        yield settled;
        yield* answer("msg_1", first ?? "");
        yield resultOf(own);
        for (const text of reported) {
          yield* answer("msg_2", text);
          yield result({ origin: { kind: "task-notification" } });
        }
        yield state("idle");
        // Only a run that missed the idle event reads this.
        yield* answer("msg_late", "Late");
        await silence();
      },
    ];
    const turn = await runner();
    expect((await turn()).text).toEqual([first, ...reported]);
  });

  test("a CLI that never says it is idle: its late report never answers the next message", async () => {
    clis = [
      async function* (next) {
        const own = await next();
        yield init;
        yield started;
        yield settled;
        yield* answer("msg_1", "First");
        yield resultOf(own);
        // The CLI reports the task in a turn nobody is reading.
        yield* answer("msg_2", "Leftover");
        yield result({ origin: { kind: "task-notification" } });
      },
      async function* (next) {
        const own = await next();
        yield init;
        yield* answer("msg_3", "Second");
        yield resultOf(own);
      },
    ];
    const turn = await runner();
    expect((await turn()).text).toEqual(["First"]);
    expect((await turn()).text).toEqual(["Second"]);
    expect(queries).toBe(2);
  });
});
