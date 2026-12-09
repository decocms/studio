import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
} from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { getSettings, setGlobalSettings } from "@/settings";
import { resolveConfig } from "@/settings/resolve-config";
import { chatToolContext } from "@/tools/chat/test-helpers";
import {
  type ChannelOrigin,
  conversationEpicKey,
  formatOrigin,
  parseOrigin,
} from "./conversation-card";
import { AccessControl } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import type { CallTool } from "./tools";

/**
 * Plans on through the real settings and the gateway adapter's one method, as
 * in `enqueue-task-run.test.ts`, so the budget gate runs its real code.
 */
const previousSettings = (() => {
  try {
    return getSettings();
  } catch {
    return null;
  }
})();
setGlobalSettings(
  resolveConfig({
    STUDIO_PLANS_ENABLED: "true",
    STUDIO_JWT_SECRET: "test-shared-secret",
    STUDIO_PROVISION_SECRET_KEY: "test-service-key",
    DECO_AI_GATEWAY_ENABLED: "true",
  }),
);
afterAll(() => {
  if (previousSettings) setGlobalSettings(previousSettings);
});

let entitlements: unknown = { features: {} };
const { decoAiGatewayAdapter } = await import(
  "@/ai-providers/adapters/deco-ai-gateway"
);
const realGetEntitlements = decoAiGatewayAdapter.getEntitlements;
(decoAiGatewayAdapter as { getEntitlements: unknown }).getEntitlements =
  async () => entitlements;
afterAll(() => {
  (decoAiGatewayAdapter as { getEntitlements: unknown }).getEntitlements =
    realGetEntitlements;
});

const jwt = await import("@/auth/jwt");
mock.module("@/auth/jwt", () => ({
  ...jwt,
  mintGatewayJwt: async () => "jwt",
}));

const { runChannelDispatcher } = await import("./harness");
const { invalidateOrgFeaturesCache } = await import("@/core/plan-feature-gate");
const { NOT_ITS_MESSAGE } = await import("@/tools/channels");

const EPIC = "epic_conv";
const ORIGIN = {
  conn: "conn_1",
  conv: "1203630001@g.us",
  msg: "msg_9",
  author: "author_1",
  thread: null,
};

const input = {
  organizationId: "org_1",
  source: "whatsapp",
  connectionId: ORIGIN.conn,
  conversationId: ORIGIN.conv,
  epicId: EPIC,
  replyTo: { messageId: ORIGIN.msg, authorId: ORIGIN.author, threadId: null },
  system: "You are the bot.",
  contextText: "<conversation>Can someone fix the checkout?</conversation>",
};

type Round = LanguageModelV4Content[];

function toolCall(
  toolName: string,
  args: unknown,
  id = `call_${toolName}`,
): LanguageModelV4Content {
  return {
    type: "tool-call",
    toolCallId: id,
    toolName,
    input: JSON.stringify(args),
  };
}

/** A model that answers each call with the next round, then plain text. */
function scriptedContext(rounds: Round[]) {
  const prompts: LanguageModelV4CallOptions[] = [];
  const activations: string[] = [];
  const origins = new Map<string, ChannelOrigin>();
  /** How many origin-column writes fail before one lands. */
  const originFailures = { left: 0 };
  const epicKeys: string[] = [];
  /** Epic ids by external key; any other key finds EPIC. */
  const epics = new Map<string, string | undefined>();
  const ctx = chatToolContext({
    aiProviders: {
      listModels: async () => [],
      activate: async (credentialId: string) => {
        activations.push(credentialId);
        return {
          info: { id: "openrouter" },
          aiSdk: {
            languageModel: () =>
              new MockLanguageModelV4({
                doGenerate: async (options) => {
                  prompts.push(options);
                  const content = rounds[prompts.length - 1] ?? [
                    { type: "text", text: "done" },
                  ];
                  const calls = content.some((c) => c.type === "tool-call");
                  return {
                    content,
                    finishReason: calls
                      ? { unified: "tool-calls", raw: "tool_calls" }
                      : { unified: "stop", raw: "stop" },
                    usage: {
                      inputTokens: {
                        total: 10,
                        noCache: 10,
                        cacheRead: 0,
                        cacheWrite: 0,
                      },
                      outputTokens: { total: 3, text: 3, reasoning: 0 },
                    },
                    warnings: [],
                  };
                },
              }),
          },
        };
      },
    },
    storage: {
      ...(chatToolContext().storage as object),
      taskBoard: {
        // setChannelOrigin's contract: written once, the stored one returned.
        setChannelOrigin: async (
          _org: string,
          cardId: string,
          origin: ChannelOrigin,
        ) => {
          if (originFailures.left > 0) {
            originFailures.left--;
            throw new Error("db down");
          }
          if (!origins.has(cardId)) origins.set(cardId, origin);
          return origins.get(cardId) ?? null;
        },
        getChannelOrigin: async (_org: string, cardId: string) =>
          origins.get(cardId) ?? null,
        findByExternalKey: async (_org: string, key: string) => {
          epicKeys.push(key);
          const id = epics.has(key) ? epics.get(key) : EPIC;
          return id ? { id } : null;
        },
      },
    },
  });
  return {
    ctx,
    prompts,
    activations,
    origins,
    originFailures,
    epicKeys,
    epics,
  };
}

/** Studio tools answered in memory, keyed by name; every call recorded. */
function fakeTools(answers: Record<string, (input: never) => unknown>) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const callTool = (async (tool: { name: string }, toolInput: unknown) => {
    calls.push({
      name: tool.name,
      input: toolInput as Record<string, unknown>,
    });
    const answer = answers[tool.name];
    if (!answer) throw new Error(`unexpected ${tool.name}`);
    return answer(toolInput as never);
  }) as unknown as CallTool;
  return { calls, callTool };
}

/** `value[key]` when `value` is an object holding `key`. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value
    ? Reflect.get(value, key)
    : undefined;
}

const steps: string[] = [];
const runStep = <T>(name: string, fn: () => Promise<T>) => {
  steps.push(name);
  return fn();
};

/** The tool results the model was sent in its last call. */
function lastToolResults(prompts: LanguageModelV4CallOptions[]) {
  const prompt = prompts.at(-1)!.prompt;
  return prompt
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((p) => p.type === "tool-result");
}

beforeEach(() => {
  steps.length = 0;
  entitlements = { features: {} };
  invalidateOrgFeaturesCache("org_1");
});

describe("runChannelDispatcher", () => {
  it("replies in the conversation, quoting the message it was called for", async () => {
    const { ctx, prompts, activations } = scriptedContext([
      [toolCall("reply", { text: "Oi! 👋" })],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: { ok: true } }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(activations).toEqual(["key_1", "key_1"]);
    expect(calls).toEqual([
      {
        name: "CHANNELS_ACTION_SEND",
        input: {
          connection_id: ORIGIN.conn,
          tool: "send_message",
          arguments: {
            group_jid: ORIGIN.conv,
            text: "Oi! 👋",
            reply_to: ORIGIN.msg,
          },
        },
      },
    ]);
    expect(steps).toEqual([
      "dispatcher-epic",
      "dispatcher-model-1",
      "dispatcher-tool-1-0-reply-intent",
      "dispatcher-tool-1-0-reply",
      "dispatcher-model-2",
    ]);
    expect(prompts[0]!.prompt[0]!.content).toContain("You are the bot.");
    expect(prompts[0]!.prompt[0]!.content).toContain("By default, delegate");
    expect(result).toEqual({
      text: "done",
      toolCalls: [
        {
          toolName: "reply",
          input: { text: "Oi! 👋" },
          output: { sent: true },
          error: null,
        },
      ],
      usage: { inputTokens: 20, outputTokens: 6 },
    });
  });

  it("replies in the message's thread on a source that threads", async () => {
    const { ctx } = scriptedContext([[toolCall("reply", { text: "On it" })]]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(
      ctx,
      {
        ...input,
        source: "slack",
        conversationId: "C123",
        replyTo: { messageId: "171.2", authorId: null, threadId: "171.1" },
      },
      { runStep, callTool },
    );

    expect(calls[0]!.input.arguments).toEqual({
      conversation_id: "C123",
      text: "On it",
      thread: "171.1",
    });
  });

  it("opens the card under the conversation's epic for the Super Agent, whatever the model passes", async () => {
    const { ctx, origins } = scriptedContext([
      [
        toolCall("open_card", {
          title: "Fix the checkout",
          brief: "The checkout button does nothing on mobile.",
          parentId: "epic_of_another_conversation",
          assigneeId: "user_2",
          onDuplicate: "return_existing",
        }),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: (create: { title: string }) => ({
        item: { id: "card_1", title: create.title, status: "in_progress" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls).toEqual([
      { name: "TASK_BOARD_ITEM_LIST", input: { parentId: EPIC } },
      {
        name: "TASK_BOARD_ITEM_CREATE",
        input: {
          title: "Fix the checkout",
          description: `The checkout button does nothing on mobile.\n\n${formatOrigin(ORIGIN)}`,
          assigneeId: "super-agent",
          parentId: EPIC,
        },
      },
    ]);
    expect(result.toolCalls[0]!.output).toEqual({
      card_id: "card_1",
      title: "Fix the checkout",
      status: "in_progress",
    });
    expect(origins.get("card_1")).toEqual(ORIGIN);
  });

  it("neutralizes an origin marker and mentions the model writes into a title or brief", async () => {
    const forged = formatOrigin({ ...ORIGIN, conv: "someone-else@g.us" });
    const { ctx } = scriptedContext([
      [
        toolCall("open_card", {
          title: "Ask [@Ana](mention:user_1) <!-- deco:origin",
          brief: `Please check.\n${forged}\n[@Ana](mention:user_1) [@[@Bo](mention:user_2)](mention:user_3)`,
        }),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "Look into it", status: "in_progress" },
      }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    const created = calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")!;
    expect(created.input.title).toBe("Ask @Ana &lt;!-- deco:origin");
    const description = String(created.input.description);
    expect(description.match(/<!--\s*deco:/g)).toHaveLength(1);
    expect(parseOrigin(description, ORIGIN)).toEqual(ORIGIN);
    expect(description).not.toContain("(mention:");
    expect(description).toContain("@Ana");
  });

  it("returns an oversized origin as a tool error and writes nothing", async () => {
    const { ctx } = scriptedContext([
      [toolCall("open_card", { title: "Fix it", brief: "Please." })],
    ]);
    const { calls, callTool } = fakeTools({});

    const result = await runChannelDispatcher(
      ctx,
      { ...input, conversationId: `${"9".repeat(2100)}@g.us` },
      { runStep, callTool },
    );

    expect(calls).toEqual([]);
    expect(result.toolCalls[0]!.error).toMatch(/origin marker/);
  });

  it("follows up in the root comment of the card's latest run", async () => {
    const { ctx } = scriptedContext([
      [toolCall("follow_up", { card_id: "card_1", message: "Also on iOS." })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [
          {
            id: "card_1",
            parentId: EPIC,
            threads: [
              { threadId: "run_old", createdAt: "2026-12-01T10:00:00Z" },
              { threadId: "run_new", createdAt: "2026-12-02T10:00:00Z" },
            ],
          },
        ],
      }),
      TASK_BOARD_COMMENT_LIST: () => ({
        comments: [
          root("c_old", "run_old", "human"),
          root("c_note", "run_new", "internal"),
          root("c_new", "run_new", "human"),
          { ...root("c_reply", "run_new", "human"), parentId: "c_new" },
        ],
      }),
      TASK_BOARD_COMMENT_CREATE: () => ({ comment: { id: "c_mine" } }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_COMMENT_LIST",
      "TASK_BOARD_COMMENT_CREATE",
    ]);
    expect(calls[0]!.input).toEqual({ parentId: EPIC });
    expect(calls[2]!.input).toEqual({
      taskBoardItemId: "card_1",
      body: `[@Super Agent](mention:super-agent) Also on iOS.\n\n${formatOrigin(ORIGIN)}`,
      parentId: "c_new",
    });
    expect(result.toolCalls[0]!.error).toBeNull();
  });

  it("refuses to follow up on a card whose result goes to another conversation", async () => {
    const { ctx, origins } = scriptedContext([
      [toolCall("follow_up", { card_id: "card_moved", message: "Hi" })],
    ]);
    origins.set("card_moved", { ...ORIGIN, conv: "other@g.us" });
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [{ id: "card_moved", parentId: EPIC, threads: [] }],
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual(["TASK_BOARD_ITEM_LIST"]);
    expect(result.toolCalls[0]!.error).toMatch(
      /isn't one of this conversation/,
    );
  });

  it("follows up with a top-level mention when the card has no run yet", async () => {
    const { ctx } = scriptedContext([
      [toolCall("follow_up", { card_id: "card_1", message: "Any news?" })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [{ id: "card_1", parentId: EPIC, threads: [] }],
      }),
      TASK_BOARD_COMMENT_LIST: () => ({ comments: [] }),
      TASK_BOARD_COMMENT_CREATE: () => ({ comment: { id: "c_mine" } }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_COMMENT_LIST",
      "TASK_BOARD_COMMENT_CREATE",
    ]);
    expect(calls[2]!.input.parentId).toBeNull();
  });

  it("refuses to follow up on a card outside the conversation's epic", async () => {
    const { ctx, prompts } = scriptedContext([
      [toolCall("follow_up", { card_id: "card_elsewhere", message: "Hi" })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [{ id: "card_1", parentId: EPIC, threads: [] }],
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual(["TASK_BOARD_ITEM_LIST"]);
    expect(result.toolCalls[0]!.error).toMatch(
      /isn't one of this conversation/,
    );
    expect(lastToolResults(prompts)).toEqual([
      expect.objectContaining({
        toolCallId: "call_follow_up",
        output: expect.objectContaining({ type: "error-text" }),
      }),
    ]);
  });

  it("sends a failing tool's error back to the model instead of throwing", async () => {
    const { ctx, prompts } = scriptedContext([
      [toolCall("reply", { text: "Oi" })],
    ]);
    const { callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => {
        throw new Error("The channel worker is unreachable.");
      },
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(result.toolCalls).toEqual([
      {
        toolName: "reply",
        input: { text: "Oi" },
        output: null,
        error: "The channel worker is unreachable.",
      },
    ]);
    expect(lastToolResults(prompts)).toEqual([
      expect.objectContaining({
        output: {
          type: "error-text",
          value: "The channel worker is unreachable.",
        },
      }),
    ]);
  });

  it("sends an invalid tool input back as an error without running anything", async () => {
    const { ctx, prompts } = scriptedContext([[toolCall("reply", {})]]);
    const { calls, callTool } = fakeTools({});

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls).toEqual([]);
    expect(result.toolCalls[0]!.error).toBeTruthy();
    expect(lastToolResults(prompts)).toHaveLength(1);
  });

  it("stops after four rounds", async () => {
    const listing = (round: number) => [
      toolCall("list_cards", {}, `call_${round}`),
    ];
    const { ctx, prompts } = scriptedContext([1, 2, 3, 4, 5].map(listing));
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [], compactItems: [] }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(prompts).toHaveLength(4);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.input).toEqual({
      parentId: EPIC,
      status: undefined,
      fields: "compact",
    });
    expect(result.toolCalls).toHaveLength(4);
  });

  it("refuses an exhausted AI allowance before calling the model", async () => {
    entitlements = {
      features: {},
      usage: { state: "exhausted" },
      credits: { remainingUsd: 0 },
    };
    invalidateOrgFeaturesCache("org_1");
    const { ctx, prompts, activations } = scriptedContext([]);
    const { callTool } = fakeTools({});

    await expect(
      runChannelDispatcher(ctx, input, { runStep, callTool }),
    ).rejects.toMatchObject({ name: "AiBudgetExhaustedError" });
    expect(activations).toEqual([]);
    expect(prompts).toEqual([]);
    expect(steps).toEqual(["dispatcher-epic", "dispatcher-model-1"]);
  });
  it("quotes only the message it was called for, whatever reply_to the model adds", async () => {
    const { ctx } = scriptedContext([
      [toolCall("reply", { text: "On it", reply_to: "msg_someone_else" })],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    expect(calls[0]!.input.arguments).toEqual({
      group_jid: ORIGIN.conv,
      text: "On it",
      reply_to: ORIGIN.msg,
    });
  });

  it.each(["gchat", "teams", "fax"])(
    "offers no reply tool on %s, which has no send_message",
    async (source) => {
      const { ctx, prompts } = scriptedContext([]);

      await runChannelDispatcher(
        ctx,
        { ...input, source },
        { runStep, callTool: fakeTools({}).callTool },
      );

      expect(prompts[0]!.tools?.map((t) => t.name)).not.toContain("reply");
    },
  );

  it("retries a failed origin-column write after create until it lands", async () => {
    const { ctx, origins, originFailures } = scriptedContext([
      [toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." })],
    ]);
    originFailures.left = 1;
    const { callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "Fix the checkout", status: "todo" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(originFailures.left).toBe(0);
    expect(origins.get("card_1")).toEqual(ORIGIN);
    expect(result.toolCalls[0]).toMatchObject({
      output: { card_id: "card_1" },
      error: null,
    });
  });

  it("returns the card when its origin column can't be written", async () => {
    const { ctx, origins, originFailures } = scriptedContext([
      [toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." })],
    ]);
    originFailures.left = Number.POSITIVE_INFINITY;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const { callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "Fix the checkout", status: "todo" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(result.toolCalls[0]).toMatchObject({
      output: { card_id: "card_1" },
      error: null,
    });
    expect(logged).toHaveBeenCalledWith(
      "[channel-dispatch] setChannelOrigin failed",
      "card_1",
      expect.any(Error),
    );
    expect(origins.has("card_1")).toBe(false);
    logged.mockRestore();
  });

  it("returns the card a re-run step already opened for this message instead of a second one", async () => {
    const { ctx, origins } = scriptedContext([
      [
        toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." }),
        toolCall("open_card", { title: "Fix search", brief: "Typos." }, "c2"),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [
          {
            id: "card_same_msg",
            title: "Fix the checkout",
            status: "in_progress",
            assigneeId: "super-agent",
            description: `Mobile.\n\n${formatOrigin(ORIGIN)}`,
          },
          {
            id: "card_other_msg",
            title: "Fix search",
            status: "in_progress",
            assigneeId: "super-agent",
            description: `Typos.\n\n${formatOrigin({ ...ORIGIN, msg: "msg_1" })}`,
          },
        ],
      }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_new", title: "Fix search", status: "in_progress" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_CREATE",
    ]);
    expect(result.toolCalls.map((c) => field(c.output, "card_id"))).toEqual([
      "card_same_msg",
      "card_new",
    ]);
    // Cut off between create and set: the column is filled on the way.
    expect(origins.get("card_same_msg")).toEqual(ORIGIN);
    expect(origins.get("card_new")).toEqual(ORIGIN);
  });

  it("finds the card it opened by its column after the Super Agent retitled and reassigned it", async () => {
    const { ctx, origins } = scriptedContext([
      [toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." })],
    ]);
    origins.set("card_renamed", ORIGIN);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [
          {
            id: "card_renamed",
            title: "Checkout fails on Safari",
            status: "in_progress",
            assigneeId: "user_1",
            description: `Mobile.\n\n${formatOrigin(ORIGIN)}`,
          },
        ],
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual(["TASK_BOARD_ITEM_LIST"]);
    expect(result.toolCalls[0]!.output).toEqual({
      card_id: "card_renamed",
      title: "Checkout fails on Safari",
      status: "in_progress",
    });
  });

  it("doesn't take a card someone reassigned away from the Super Agent", async () => {
    const { ctx, origins } = scriptedContext([
      [toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [
          {
            id: "card_taken",
            title: "Fix the checkout",
            status: "in_progress",
            assigneeId: "user_1",
            description: `Mobile.\n\n${formatOrigin(ORIGIN)}`,
          },
        ],
      }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_new", title: "Fix the checkout", status: "todo" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_CREATE",
    ]);
    expect(field(result.toolCalls[0]!.output, "card_id")).toBe("card_new");
    expect(origins.has("card_taken")).toBe(false);
  });

  it("doesn't take a card whose marker names this message but whose column names another", async () => {
    const { ctx, origins } = scriptedContext([
      [toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." })],
    ]);
    origins.set("card_copied", { ...ORIGIN, msg: "msg_1" });
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [
          {
            id: "card_copied",
            title: "Fix the checkout",
            status: "in_progress",
            assigneeId: "super-agent",
            description: `Mobile.\n\n${formatOrigin(ORIGIN)}`,
          },
        ],
      }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_new", title: "Fix the checkout", status: "todo" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_CREATE",
    ]);
    expect(field(result.toolCalls[0]!.output, "card_id")).toBe("card_new");
    expect(origins.get("card_copied")!.msg).toBe("msg_1");
  });

  it("allows one reply and five card writes per dispatch", async () => {
    const opens = [1, 2, 3, 4].map((n) =>
      toolCall("open_card", { title: `Card ${n}`, brief: "b" }, `open_${n}`),
    );
    const { ctx, prompts } = scriptedContext([
      [
        toolCall("reply", { text: "one" }, "reply_1"),
        toolCall("reply", { text: "two" }, "reply_2"),
        ...opens,
      ],
      [
        toolCall("follow_up", { card_id: "card_1", message: "m" }, "f1"),
        toolCall("open_card", { title: "Card 6", brief: "b" }, "open_6"),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
      TASK_BOARD_ITEM_LIST: () => ({
        items: [{ id: "card_1", parentId: EPIC, threads: [] }],
      }),
      TASK_BOARD_ITEM_CREATE: (create: { title: string }) => ({
        item: { id: create.title, title: create.title, status: "in_progress" },
      }),
      TASK_BOARD_COMMENT_LIST: () => ({ comments: [] }),
      TASK_BOARD_COMMENT_CREATE: () => ({ comment: { id: "c_1" } }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.filter((c) => c.name === "CHANNELS_ACTION_SEND")).toHaveLength(
      1,
    );
    expect(
      calls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE"),
    ).toHaveLength(4);
    expect(
      calls.filter((c) => c.name === "TASK_BOARD_COMMENT_CREATE"),
    ).toHaveLength(1);
    expect(result.toolCalls.map((c) => c.error)).toEqual([
      null,
      "You already replied to this message.",
      null,
      null,
      null,
      null,
      null,
      "This message already opened or followed up on 5 cards.",
    ]);
    expect(prompts).toHaveLength(3);
  });

  it("replays recorded steps without running any tool or model again", async () => {
    const script: Round[] = [
      [
        toolCall("open_card", { title: "Fix the checkout", brief: "Mobile." }),
        toolCall("reply", { text: "Opened a card." }),
      ],
    ];
    const recorded = new Map<string, string>();
    const names: string[][] = [[], []];
    const memoizing =
      (run: number) =>
      async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        names[run]!.push(name);
        const hit = recorded.get(name);
        if (hit !== undefined) return JSON.parse(hit);
        const value = await fn();
        recorded.set(name, JSON.stringify(value));
        return JSON.parse(JSON.stringify(value));
      };

    const first = scriptedContext(script);
    const firstTools = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "Fix the checkout", status: "todo" },
      }),
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });
    const firstResult = await runChannelDispatcher(first.ctx, input, {
      runStep: memoizing(0),
      callTool: firstTools.callTool,
    });

    const second = scriptedContext(script);
    // Replaced since: the replay keeps the answer the dispatch started with.
    second.epics.set(conversationEpicKey(ORIGIN.conn, ORIGIN.conv), "epic_new");
    const secondTools = fakeTools({});
    const secondResult = await runChannelDispatcher(second.ctx, input, {
      runStep: memoizing(1),
      callTool: secondTools.callTool,
    });

    expect(firstTools.calls).toHaveLength(3);
    expect(secondTools.calls).toEqual([]);
    expect(second.prompts).toEqual([]);
    expect(second.activations).toEqual([]);
    expect(second.epicKeys).toEqual([]);
    expect(names[1]).toEqual(names[0]!);
    expect(secondResult).toEqual(firstResult);
  });
});
describe("runChannelDispatcher at-most-once and limits", () => {
  /** A `runStep` like DBOS's: a recorded step returns its record unrun. */
  function recordingStep(recorded: Map<string, string>, names: string[]) {
    return async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      names.push(name);
      const hit = recorded.get(name);
      if (hit !== undefined) return JSON.parse(hit);
      const value = await fn();
      recorded.set(name, JSON.stringify(value));
      return JSON.parse(JSON.stringify(value));
    };
  }

  it("skips a reply whose intent was recorded but whose send was not", async () => {
    const script: Round[] = [[toolCall("reply", { text: "Oi" })]];
    const recorded = new Map<string, string>();
    const first = scriptedContext(script);
    const firstTools = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });
    await runChannelDispatcher(first.ctx, input, {
      runStep: recordingStep(recorded, []),
      callTool: firstTools.callTool,
    });
    // The process died after sending, before the send step was recorded.
    recorded.delete("dispatcher-tool-1-0-reply");
    recorded.delete("dispatcher-model-2");

    const second = scriptedContext([]);
    const secondTools = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });
    const result = await runChannelDispatcher(second.ctx, input, {
      runStep: recordingStep(recorded, []),
      callTool: secondTools.callTool,
    });

    expect(firstTools.calls).toHaveLength(1);
    expect(secondTools.calls).toEqual([]);
    expect(result.toolCalls[0]!.output).toEqual({ skipped: "possibly_sent" });
  });

  it("lets a reply refused as too long be retried shorter", async () => {
    const { ctx } = scriptedContext([
      [toolCall("reply", { text: "a".repeat(2_001) }, "r1")],
      [toolCall("reply", { text: "On it" }, "r2")],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    const result = await runChannelDispatcher(
      ctx,
      { ...input, source: "discord", conversationId: "123456" },
      { runStep, callTool },
    );

    expect(calls.map((c) => c.name)).toEqual(["CHANNELS_ACTION_SEND"]);
    expect(result.toolCalls.map((c) => c.error)).toEqual([
      "The reply is 2001 characters and discord takes 2000: shorten it.",
      null,
    ]);
  });

  it.each([
    ["slack", "C123", "a".repeat(4_001), 4_001],
    // Neutralizing the ping adds a character past WhatsApp's 4096.
    ["whatsapp", ORIGIN.conv, `@everyone ${"a".repeat(4_086)}`, 4_097],
  ])(
    "refuses a reply longer than %s takes",
    async (source, conversationId, text, length) => {
      const { ctx } = scriptedContext([[toolCall("reply", { text })]]);
      const { calls, callTool } = fakeTools({});

      const result = await runChannelDispatcher(
        ctx,
        {
          ...input,
          source,
          conversationId,
          replyTo: { messageId: "171.2", authorId: null, threadId: null },
        },
        { runStep, callTool },
      );

      expect(calls).toEqual([]);
      expect(result.toolCalls[0]!.error).toContain(
        `The reply is ${length} characters`,
      );
    },
  );

  it("doesn't count card writes refused before writing", async () => {
    const refused = [1, 2, 3, 4, 5].map((n) =>
      toolCall("follow_up", { card_id: "elsewhere", message: "m" }, `f${n}`),
    );
    const { ctx } = scriptedContext([
      [...refused, toolCall("open_card", { title: "T", brief: "B" })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "T", status: "in_progress" },
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(
      calls.filter((c) => c.name === "TASK_BOARD_ITEM_CREATE"),
    ).toHaveLength(1);
    expect(result.toolCalls.at(-1)!.error).toBeNull();
  });

  it("returns the follow-up a re-run step already posted instead of a second one", async () => {
    const body = `[@Super Agent](mention:super-agent) Also on iOS.\n\n${formatOrigin(ORIGIN)}`;
    const { ctx } = scriptedContext([
      [toolCall("follow_up", { card_id: "card_1", message: "Also on iOS." })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({
        items: [{ id: "card_1", parentId: EPIC, threads: [] }],
      }),
      TASK_BOARD_COMMENT_LIST: () => ({
        comments: [{ ...root("c_posted", "run_1", "human"), body }],
      }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_COMMENT_LIST",
    ]);
    expect(result.toolCalls[0]!.output).toEqual({
      comment_id: "c_posted",
      card_id: "card_1",
    });
  });

  it("runs at most eight tool calls per round", async () => {
    const reads = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
      toolCall("list_cards", {}, `l${n}`),
    );
    const { ctx } = scriptedContext([reads]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [], compactItems: [] }),
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls).toHaveLength(8);
    expect(result.toolCalls.at(-1)!.error).toBe(
      "At most 8 tool calls run per round.",
    );
  });

  it("gives a read's error to the model once its step throws", async () => {
    const { ctx } = scriptedContext([[toolCall("read_feed", {})]]);
    const { callTool } = fakeTools({
      CHANNELS_MESSAGE_FEED: () => {
        throw new Error("feed unavailable");
      },
    });
    const thrown: string[] = [];
    const throwingStep = async <T>(name: string, fn: () => Promise<T>) =>
      fn().catch((err: Error) => {
        thrown.push(name);
        throw err;
      });

    const result = await runChannelDispatcher(ctx, input, {
      runStep: throwingStep,
      callTool,
    });

    expect(thrown).toEqual(["dispatcher-tool-1-0-read_feed"]);
    expect(result.toolCalls[0]!.error).toBe("feed unavailable");
  });

  it.each([
    ["a word starting with everyone", "@everyone_x", "@\u200Beveryone_x"],
    ["a word starting with here", "@hereabouts", "@\u200Bhereabouts"],
    ["a Slack user group", "<!subteam^S01AB>", "@​subteam^S01AB"],
    ["a labeled Slack user group", "<!subteam^S01AB|devs>", "@​devs"],
    ["any other Slack token", "<!date^1700000000|now>", "@​now"],
    ["a Slack user", "<@U0OTHER>", "@​U0OTHER"],
    ["a labeled Slack user", "<@U0OTHER|bob>", "@​bob"],
    ["a Discord user", "<@111>", "@​111"],
    ["a Discord nickname", "<@!111>", "@​111"],
    ["a Discord role", "<@&222>", "@​222"],
    ["a Discord role named like the author", "<@&author_1>", "@​author_1"],
  ])("sends %s mention as text that notifies no one", async (_, text, sent) => {
    const { ctx } = scriptedContext([[toolCall("reply", { text })]]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    expect(field(calls[0]!.input.arguments, "text")).toBe(sent);
  });

  it.each([
    ["a phone", "hey @5511987654321 look", "hey @\u200B5511987654321 look"],
    ["a 16-digit run", "@1234567890123456", "@1234567890123456"],
    ["the author's phone", "@5511912345678 done", "@5511912345678 done"],
  ])(
    "on WhatsApp, sends %s mention as the worker would",
    async (_, text, sent) => {
      const { ctx } = scriptedContext([[toolCall("reply", { text })]]);
      const { calls, callTool } = fakeTools({
        CHANNELS_ACTION_SEND: () => ({ result: {} }),
      });

      await runChannelDispatcher(
        ctx,
        {
          ...input,
          replyTo: {
            ...input.replyTo,
            authorId: "5511912345678@s.whatsapp.net",
          },
        },
        { runStep, callTool },
      );

      expect(field(calls[0]!.input.arguments, "text")).toBe(sent);
    },
  );

  it("offers no reply tool where the send binding can't reach the conversation", async () => {
    const { ctx, prompts } = scriptedContext([
      [toolCall("reply", { text: "Oi" })],
    ]);
    const { calls, callTool } = fakeTools({});

    const result = await runChannelDispatcher(
      ctx,
      { ...input, conversationId: "5511912345678@s.whatsapp.net" },
      { runStep, callTool },
    );

    expect(prompts[0]!.tools?.map((t) => t.name)).toEqual([
      "open_card",
      "follow_up",
      "list_cards",
      "read_feed",
    ]);
    expect(prompts[0]!.prompt[0]!.content).toContain("no reply tool");
    expect(calls).toEqual([]);
    expect(result.toolCalls[0]!.error).not.toBeNull();
  });

  it("keeps a mention of the author the reply answers", async () => {
    const { ctx } = scriptedContext([
      [toolCall("reply", { text: "<@author_1> <@!author_1> <@author_1|ana>" })],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    expect(field(calls[0]!.input.arguments, "text")).toBe(
      "<@author_1> <@author_1> <@author_1>",
    );
  });

  it("neutralizes a token hidden in another token's label", async () => {
    const { ctx } = scriptedContext([
      [
        toolCall("reply", {
          text: "<@U0OTHER|<!channel>> <@author_1|<!here>>",
        }),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    const sent = field(calls[0]!.input.arguments, "text");
    expect(sent).toBe("@​@​channel <@author_1>>");
  });

  it("frees the reply slot when the send is refused as another message's", async () => {
    const { ctx } = scriptedContext([
      [toolCall("reply", { text: "On it" }, "r1")],
      [toolCall("reply", { text: "On it" }, "r2")],
    ]);
    let sends = 0;
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => {
        if (sends++ === 0) throw new Error(NOT_ITS_MESSAGE);
        return { result: {} };
      },
    });

    const result = await runChannelDispatcher(ctx, input, {
      runStep,
      callTool,
    });

    expect(calls.map((c) => c.name)).toEqual([
      "CHANNELS_ACTION_SEND",
      "CHANNELS_ACTION_SEND",
    ]);
    expect(result.toolCalls.map((c) => c.error)).toEqual([
      NOT_ITS_MESSAGE,
      null,
    ]);
  });

  it("refuses an epic that isn't the conversation's before calling the model", async () => {
    const { ctx, prompts, epicKeys, epics } = scriptedContext([
      [toolCall("reply", { text: "On it" })],
    ]);
    epics.set(conversationEpicKey(ORIGIN.conn, ORIGIN.conv), "epic_other");
    const { calls, callTool } = fakeTools({});

    await expect(
      runChannelDispatcher(ctx, input, { runStep, callTool }),
    ).rejects.toThrow("The epic isn't this conversation's");
    expect(epicKeys).toEqual([conversationEpicKey(ORIGIN.conn, ORIGIN.conv)]);
    expect(prompts).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses a conversation with no epic", async () => {
    const { ctx, prompts, epics } = scriptedContext([
      [toolCall("reply", { text: "On it" })],
    ]);
    epics.set(conversationEpicKey(ORIGIN.conn, ORIGIN.conv), undefined);

    await expect(
      runChannelDispatcher(ctx, input, {
        runStep,
        callTool: fakeTools({}).callTool,
      }),
    ).rejects.toThrow("The epic isn't this conversation's");
    expect(prompts).toEqual([]);
  });

  it("sends channel-wide pings as text that notifies no one", async () => {
    const { ctx } = scriptedContext([
      [
        toolCall("reply", {
          text: "@everyone look, @here too, <!channel> <!here|here> <!everyone>",
        }),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      CHANNELS_ACTION_SEND: () => ({ result: {} }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    const sent = field(calls[0]!.input.arguments, "text");
    expect(sent).toBe("@​everyone look, @​here too, @​channel @​here @​everyone");
  });

  it("keeps a neutralized title within the board's limit", async () => {
    const { ctx } = scriptedContext([
      [toolCall("open_card", { title: "<!-- deco:".repeat(50), brief: "B" })],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "t", status: "in_progress" },
      }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    const title = String(
      calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")!.input.title,
    );
    expect(title).toHaveLength(500);
    expect(title).not.toContain("<!--");
  });

  it("cuts a title before a character it would split", async () => {
    // Neutralizing adds three units, so the emoji straddles the 500th.
    const { ctx } = scriptedContext([
      [
        toolCall("open_card", {
          title: `<!-- deco:${"a".repeat(486)}\u{1F600}`,
          brief: "B",
        }),
      ],
    ]);
    const { calls, callTool } = fakeTools({
      TASK_BOARD_ITEM_LIST: () => ({ items: [] }),
      TASK_BOARD_ITEM_CREATE: () => ({
        item: { id: "card_1", title: "t", status: "in_progress" },
      }),
    });

    await runChannelDispatcher(ctx, input, { runStep, callTool });

    expect(
      calls.find((c) => c.name === "TASK_BOARD_ITEM_CREATE")!.input.title,
    ).toBe(`&lt;!-- deco:${"a".repeat(486)}`);
  });
});
/**
 * The real `callToolAs` and real tools, for a key allowed to list cards but not
 * to send: an earlier tool's grant must not carry over to a later one.
 */
describe("runChannelDispatcher access", () => {
  it("checks each tool call on its own", async () => {
    const { ctx: base } = scriptedContext([
      [toolCall("list_cards", {})],
      [toolCall("reply", { text: "Oi" })],
    ]);
    const boundAuth = {
      isApiKeyPrincipal: true,
      hasPermission: async (permission: Record<string, string[]>) =>
        (permission.self ?? []).every((t) => t === "TASK_BOARD_ITEM_LIST"),
    };
    const ctx = {
      ...base,
      auth: {
        user: { id: "user_1" },
        apiKey: { id: "key_1", userId: "user_1" },
      },
      access: new AccessControl(
        "user_1",
        undefined,
        boundAuth as never,
        undefined,
        "self",
        undefined,
        "org_1",
      ),
      timings: { measure: <T>(_n: string, cb: () => Promise<T>) => cb() },
      tracer: {
        startActiveSpan: (
          _n: string,
          _o: unknown,
          fn: (span: unknown) => unknown,
        ) =>
          fn({ setStatus: () => {}, recordException: () => {}, end: () => {} }),
      },
      meter: {
        createHistogram: () => ({ record: () => {} }),
        createCounter: () => ({ add: () => {} }),
      },
      db: {
        selectFrom: () => ({
          selectAll: () => ({
            where: () => ({
              where: () => ({ executeTakeFirst: async () => undefined }),
            }),
          }),
        }),
      },
      storage: {
        ...base.storage,
        taskBoard: {
          list: async () => [],
          findByExternalKey: async () => ({ id: EPIC }),
        },
        connections: { list: async () => ({ items: [] }) },
        repositories: { listByOrg: async () => [] },
        demoBoard: { frozenItemIds: async () => new Set<string>() },
      },
    } as unknown as StudioContext;

    const result = await runChannelDispatcher(ctx, input, { runStep });

    expect(
      result.toolCalls.map((c) => [c.toolName, c.output, c.error]),
    ).toEqual([
      ["list_cards", { cards: [] }, null],
      ["reply", null, "Access denied to: CHANNELS_ACTION_SEND"],
    ]);
  });
});

function root(id: string, threadId: string, audience: "human" | "internal") {
  return { id, parentId: null, threadId, audience, authorId: "user_1" };
}
