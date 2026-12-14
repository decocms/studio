import { describe, expect, test } from "bun:test";
import type { ToolSet } from "ai";
import {
  type ChannelRunPin,
  checkChannelRunCall,
  guardChannelRunTools,
  PINNED_REFUSAL,
} from "./run-pin";

const PIN: ChannelRunPin = {
  connectionId: "chan_a",
  conversationId: "group-1@g.us",
  source: "whatsapp",
  account: "+5500001",
  kind: null,
};

const send = (args: Record<string, unknown>, extra = {}) => ({
  tool: "send_message",
  arguments: args,
  ...extra,
});

describe("checkChannelRunCall", () => {
  test("reads only the pinned conversation", () => {
    const input = {
      connection_id: "chan_a",
      conversation_id: "group-1@g.us",
      limit: 20,
    };
    expect(checkChannelRunCall([PIN], "CHANNELS_MESSAGE_LIST", input)).toEqual(
      input,
    );
    expect(() =>
      checkChannelRunCall([PIN], "CHANNELS_MESSAGE_LIST", {
        connection_id: "chan_a",
        conversation_id: "group-2@g.us",
      }),
    ).toThrow(/its own/);
    expect(() =>
      checkChannelRunCall([PIN], "CHANNELS_MESSAGE_LIST", {
        connection_id: "chan_b",
        conversation_id: "group-1@g.us",
      }),
    ).toThrow(/its own/);
  });

  test("sends into the pinned conversation, on its connection when none is named", () => {
    const reply = send({
      group_jid: "group-1@g.us",
      text: "hi",
      reply_to: "m-1",
    });
    expect(checkChannelRunCall([PIN], "CHANNELS_ACTION_SEND", reply)).toEqual({
      ...reply,
      connection_id: "chan_a",
    });
    expect(
      checkChannelRunCall([PIN], "CHANNELS_ACTION_SEND", {
        ...reply,
        connection_id: "chan_a",
      }),
    ).toMatchObject({ connection_id: "chan_a" });
  });

  test("refuses a send to another conversation or through another connection", () => {
    expect(() =>
      checkChannelRunCall(
        [PIN],
        "CHANNELS_ACTION_SEND",
        send({ group_jid: "group-2@g.us", text: "hi" }),
      ),
    ).toThrow(/its own/);
    expect(() =>
      checkChannelRunCall(
        [PIN],
        "CHANNELS_ACTION_SEND",
        send({ group_jid: "group-1@g.us", text: "hi" }, { connection_id: "x" }),
      ),
    ).toThrow(/its own/);
  });

  test("sends no file from the organization's files", () => {
    expect(() =>
      checkChannelRunCall(
        [PIN],
        "CHANNELS_ACTION_SEND",
        send({
          group_jid: "group-1@g.us",
          text: "here",
          image_path: "/app/org/home/report.png",
        }),
      ),
    ).toThrow(/no file/);
  });

  test("refuses setup actions and every other channels tool", () => {
    expect(() =>
      checkChannelRunCall([PIN], "CHANNELS_ACTION_SEND", {
        tool: "list_outbox",
        arguments: {},
      }),
    ).toThrow();
    for (const tool of [
      "CHANNELS_CONVERSATION_LIST",
      "CHANNELS_MESSAGE_SEARCH",
      "CHANNELS_ACTION_CALL",
      "CHANNELS_SHARE_KEY_CREATE",
    ]) {
      expect(() => checkChannelRunCall([PIN], tool, {})).toThrow(
        PINNED_REFUSAL,
      );
    }
  });
});

describe("guardChannelRunTools", () => {
  const calls: unknown[] = [];
  const tool = (name: string) => ({
    description: name,
    inputSchema: {},
    execute: async (input: unknown) => {
      calls.push(input);
      return { ok: name };
    },
  });
  const tools = {
    CHANNELS_MESSAGE_LIST: tool("list"),
    CHANNELS_ACTION_SEND: tool("send"),
    CHANNELS_CONVERSATION_LIST: tool("conversations"),
    GITHUB_CREATE_ISSUE: tool("github"),
    MYCHANNELS_LIST: tool("lookalike"),
  } as unknown as ToolSet;
  const nameMap = new Map([
    ["org-self_CHANNELS_MESSAGE_LIST", "CHANNELS_MESSAGE_LIST"],
    ["org-self_CHANNELS_ACTION_SEND", "CHANNELS_ACTION_SEND"],
    ["org-self_CHANNELS_CONVERSATION_LIST", "CHANNELS_CONVERSATION_LIST"],
    ["gh_GITHUB_CREATE_ISSUE", "GITHUB_CREATE_ISSUE"],
    ["x_MYCHANNELS_LIST", "MYCHANNELS_LIST"],
  ]);
  const options = { toolCallId: "c1", messages: [] };

  test("leaves a run on any other thread as it is", () => {
    expect(guardChannelRunTools(tools, nameMap, [])).toBe(tools);
  });

  test("drops the other channels tools and checks the two it keeps", async () => {
    const guarded = guardChannelRunTools(tools, nameMap, [PIN]);
    // Namespaced by the self connection (`<slug>_CHANNELS_…`) or not.
    expect(Object.keys(guarded).sort()).toEqual([
      "CHANNELS_ACTION_SEND",
      "CHANNELS_MESSAGE_LIST",
      "GITHUB_CREATE_ISSUE",
      "MYCHANNELS_LIST",
    ]);
    const run = (name: string, input: unknown) =>
      (guarded[name]!.execute as (i: unknown, o: unknown) => Promise<unknown>)(
        input,
        options,
      );
    await expect(
      run("CHANNELS_MESSAGE_LIST", {
        connection_id: "chan_a",
        conversation_id: "group-9@g.us",
      }),
    ).rejects.toThrow(/its own/);
    calls.length = 0;
    await run(
      "CHANNELS_ACTION_SEND",
      send({ group_jid: "group-1@g.us", text: "hi" }),
    );
    expect(calls).toEqual([
      {
        ...send({ group_jid: "group-1@g.us", text: "hi" }),
        connection_id: "chan_a",
      },
    ]);
  });
});
