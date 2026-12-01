import { describe, expect, test } from "bun:test";
import { CodexChunkTranslator } from "./codex-to-ui-chunks";

describe("Codex chunks", () => {
  test("maps native plan progress to chat todos", () => {
    const chunks = new CodexChunkTranslator().translate("turn/plan/updated", {
      plan: [
        { step: "Read files", status: "completed" },
        { step: "Run tests", status: "inProgress" },
      ],
    });
    expect(chunks[0]).toMatchObject({
      type: "tool-input-available",
      toolName: "todo_write",
      input: {
        todos: [
          {
            content: "Read files",
            activeForm: "Read files",
            status: "completed",
          },
          {
            content: "Run tests",
            activeForm: "Run tests",
            status: "in_progress",
          },
        ],
      },
    });
    expect(chunks[1]).toMatchObject({
      type: "tool-output-available",
      output: { ok: true, count: 2 },
    });
  });
  test("streams text once and closes it before tool steps", () => {
    const translator = new CodexChunkTranslator();
    expect(
      translator.translate("item/agentMessage/delta", {
        itemId: "message_example",
        delta: "Hello",
      }),
    ).toEqual([
      { type: "text-start", id: "message_example" },
      { type: "text-delta", id: "message_example", delta: "Hello" },
    ]);
    expect(
      translator.translate("item/completed", {
        item: { type: "agentMessage", id: "message_example", text: "Hello" },
      }),
    ).toEqual([{ type: "text-end", id: "message_example" }]);
    expect(
      translator.translate("item/completed", {
        item: { type: "agentMessage", id: "message_example", text: "Hello" },
      }),
    ).toEqual([]);
    expect(translator.close()).toEqual([]);
  });

  test("a completed tool without its start still emits input before output", () => {
    const translator = new CodexChunkTranslator();
    const chunks = translator.translate("item/completed", {
      item: {
        id: "call_example",
        type: "mcpToolCall",
        server: "studio",
        tool: "TASK_BOARD_ITEM_LIST",
        arguments: {},
        result: { items: [] },
        status: "completed",
      },
    });
    expect(chunks).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "call_example",
        toolName: "TASK_BOARD_ITEM_LIST",
        input: {},
      },
      {
        type: "tool-output-available",
        toolCallId: "call_example",
        output: { items: [] },
      },
      { type: "finish-step" },
      { type: "start-step" },
    ]);
  });

  test("overlapping tool calls retain their own outputs and errors", () => {
    const translator = new CodexChunkTranslator();
    for (const id of ["call_a", "call_b"])
      translator.translate("item/started", {
        item: {
          id,
          type: "commandExecution",
          command: "bun test",
          cwd: "/repo",
          status: "inProgress",
        },
      });
    expect(
      translator.translate("item/completed", {
        item: {
          id: "call_b",
          type: "commandExecution",
          status: "failed",
          error: "command failed",
        },
      })[0],
    ).toEqual({
      type: "tool-output-error",
      toolCallId: "call_b",
      errorText: "command failed",
    });
    expect(
      translator.translate("item/completed", {
        item: {
          id: "call_a",
          type: "commandExecution",
          status: "completed",
          aggregatedOutput: "ok",
          exitCode: 0,
        },
      })[0],
    ).toEqual({
      type: "tool-output-available",
      toolCallId: "call_a",
      output: { stdout: "ok", exitCode: 0 },
    });
  });

  test("questions and plans wait for a follow-up without inventing an answer", () => {
    const translator = new CodexChunkTranslator();
    expect(
      translator.question({
        itemId: "question_example",
        questions: [
          {
            question: "Which option?",
            options: [{ label: "A" }, { label: "B" }],
          },
        ],
      }),
    ).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "question_example",
        toolName: "user_ask",
        input: { prompt: "Which option?", type: "choice", options: ["A", "B"] },
      },
    ]);
    expect(translator.awaitingUser).toBeTrue();
    expect(
      new CodexChunkTranslator().translate("item/completed", {
        item: { id: "plan_example", type: "plan", text: "Run tests" },
      }),
    ).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "plan_example",
        toolName: "propose_plan",
        input: { plan: "Run tests" },
      },
    ]);
  });

  test("usage excludes previous turns and accumulates requests within this turn", () => {
    const translator = new CodexChunkTranslator();
    const usage = (
      inputTokens: number,
      outputTokens: number,
      cachedInputTokens: number,
    ) => ({ inputTokens, outputTokens, cachedInputTokens });
    translator.translate("thread/tokenUsage/updated", {
      tokenUsage: {
        total: usage(150, 30, 80),
        last: usage(50, 10, 30),
        modelContextWindow: 272000,
      },
    });
    expect(translator.contextWindow).toBe(272000);
    expect(translator.usage).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
      cachedInputTokens: 30,
      contextTokens: 50,
    });
    translator.translate("thread/tokenUsage/updated", {
      tokenUsage: { total: usage(210, 45, 120), last: usage(60, 15, 40) },
    });
    expect(translator.usage).toEqual({
      inputTokens: 110,
      outputTokens: 25,
      totalTokens: 135,
      cachedInputTokens: 70,
      contextTokens: 60,
    });
    expect(translator.contextWindow).toBe(272000);
  });
});

describe("Codex chunks with studioCli", () => {
  const command = `/bin/bash -lc 'decocms tools call TASK_BOARD_ITEM_CREATE --org example-org -d '"'"'{"title":"x"}'"'"''`;
  const item = (extra: Record<string, unknown>) => ({
    item: {
      type: "commandExecution",
      id: "cmd_1",
      command,
      cwd: "/repo",
      ...extra,
    },
  });

  test("one plain call renders as the tool, with its JSON result", () => {
    const translator = new CodexChunkTranslator({ studioCli: true });
    expect(
      translator.translate("item/started", item({ status: "inProgress" })),
    ).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "cmd_1",
        toolName: "TASK_BOARD_ITEM_CREATE",
        input: { title: "x" },
      },
    ]);
    expect(
      translator.translate(
        "item/completed",
        item({
          status: "completed",
          exitCode: 0,
          aggregatedOutput: '{"item":{"id":"card_1"}}',
        }),
      ),
    ).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "cmd_1",
        output: { item: { id: "card_1" } },
      },
      { type: "finish-step" },
      { type: "start-step" },
    ]);
  });

  const connectionCall = (extra: Record<string, unknown>) => ({
    item: {
      type: "commandExecution",
      id: "cmd_2",
      command: `/bin/bash -lc 'decocms tools call CONNECTION_TOOL_CALL --org example-org -d '"'"'{"connectionId":"conn_1","toolName":"open_site_editor","arguments":{}}'"'"''`,
      cwd: "/repo",
      ...extra,
    },
  });

  test("CONNECTION_TOOL_CALL stays as it is with editor v8 off", () => {
    const translator = new CodexChunkTranslator({ studioCli: true });
    expect(
      translator.translate(
        "item/started",
        connectionCall({ status: "inProgress" }),
      )[0],
    ).toMatchObject({
      toolName: "CONNECTION_TOOL_CALL",
      input: {
        connectionId: "conn_1",
        toolName: "open_site_editor",
        arguments: {},
      },
    });
    expect(
      translator.translate(
        "item/completed",
        connectionCall({
          status: "completed",
          exitCode: 0,
          aggregatedOutput: "{}",
        }),
      ),
    ).toEqual([
      { type: "tool-output-available", toolCallId: "cmd_2", output: {} },
      { type: "finish-step" },
      { type: "start-step" },
    ]);
  });

  test("CONNECTION_TOOL_CALL renders as the connection's tool with editor v8", () => {
    const translator = new CodexChunkTranslator({
      studioCli: true,
      connectionApps: true,
    });
    expect(
      translator.translate(
        "item/started",
        connectionCall({ status: "inProgress" }),
      ),
    ).toEqual([
      {
        type: "tool-input-available",
        toolCallId: "cmd_2",
        toolName: "open_site_editor",
        input: {},
      },
    ]);
    expect(
      translator.translate(
        "item/completed",
        connectionCall({
          status: "completed",
          exitCode: 0,
          aggregatedOutput: '{"content":[]}',
        }),
      ),
    ).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "cmd_2",
        output: { content: [] },
      },
      {
        type: "data-tool-metadata",
        id: "cmd_2",
        data: { _meta: { connectionId: "conn_1" } },
      },
      { type: "finish-step" },
      { type: "start-step" },
    ]);
  });

  test("a non-zero exit is the tool's error", () => {
    const translator = new CodexChunkTranslator({ studioCli: true });
    translator.translate("item/started", item({ status: "inProgress" }));
    expect(
      translator.translate(
        "item/completed",
        item({
          status: "failed",
          exitCode: 1,
          aggregatedOutput: 'HTTP 404 Not Found\n{"error":"Unknown tool"}\n',
        }),
      )[0],
    ).toEqual({
      type: "tool-output-error",
      toolCallId: "cmd_1",
      errorText: 'HTTP 404 Not Found\n{"error":"Unknown tool"}',
    });
  });

  test("a compound command, or a run without studioCli, stays bash", () => {
    const piped = new CodexChunkTranslator({ studioCli: true });
    expect(
      piped.translate("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd_2",
          command: `bash -lc 'decocms tools call web_search --org o | jq .'`,
        },
      })[0],
    ).toMatchObject({ toolName: "bash" });
    expect(
      new CodexChunkTranslator().translate(
        "item/started",
        item({ status: "inProgress" }),
      )[0],
    ).toMatchObject({ toolName: "bash" });
  });
});
