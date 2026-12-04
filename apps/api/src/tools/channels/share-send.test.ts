import { describe, expect, test } from "bun:test";
import { shareSendOf, shareSendResult } from "./share-send";

describe("shareSendOf", () => {
  test("names the conversation the way each worker does and keeps only the message", () => {
    expect(
      shareSendOf("whatsapp", "send_message", {
        group_jid: "g1@g.us",
        text: "hello",
        image: "aGk=",
        mimetype: "image/png",
        reply_to: "m1",
      }),
    ).toEqual({
      conversationId: "g1@g.us",
      replyTo: "m1",
      arguments: {
        group_jid: "g1@g.us",
        text: "hello",
        image: "aGk=",
        mimetype: "image/png",
        reply_to: "m1",
      },
    });
    expect(
      shareSendOf("discord", "send_message", { channel_id: "c1", text: "hi" }),
    ).toEqual({
      conversationId: "c1",
      replyTo: null,
      arguments: { channel_id: "c1", text: "hi" },
    });
    expect(
      shareSendOf("slack", "send_message", {
        conversation_id: "C1",
        text: "hi",
        thread: "C1/1.2",
      }),
    ).toEqual({
      conversationId: "C1",
      replyTo: "C1/1.2",
      arguments: { conversation_id: "C1", text: "hi", thread: "C1/1.2" },
    });
  });

  test("refuses every send action but send_message", () => {
    for (const tool of ["list_outbox", "cancel_message", "update_message"]) {
      expect(() => shareSendOf("whatsapp", tool, { id: 1 })).toThrow(
        "can only run send_message",
      );
    }
  });

  test("refuses a source whose send it doesn't know", () => {
    expect(() =>
      shareSendOf("gchat", "send_message", { space: "s", text: "hi" }),
    ).toThrow("can't send through gchat");
  });

  test("refuses the sending account, another target and fields only Studio writes", () => {
    const forged: [string, Record<string, unknown>][] = [
      ["whatsapp", { group_jid: "g1@g.us", text: "hi", bot: "other" }],
      ["whatsapp", { group_jid: "g1@g.us", text: "hi", source: "someone" }],
      ["whatsapp", { group_jid: "g1@g.us", text: "hi", _org: "o" }],
      ["whatsapp", { group_jid: "g1@g.us", text: "hi", channel_id: "c2" }],
      ["discord", { channel_id: "c1", text: "hi", user_id: "u1" }],
      ["discord", { channel_id: "c1", text: "hi", components: [] }],
      ["slack", { conversation_id: "C1", text: "hi", installation: "i2" }],
    ];
    for (const [source, args] of forged) {
      expect(() => shareSendOf(source, "send_message", args)).toThrow(
        "can't set",
      );
    }
  });

  test("refuses a missing or non-text conversation and reply", () => {
    expect(() =>
      shareSendOf("whatsapp", "send_message", { text: "hi" }),
    ).toThrow("'group_jid' must name the conversation");
    expect(() =>
      shareSendOf("discord", "send_message", { channel_id: ["c1"], text: "x" }),
    ).toThrow("'channel_id' must name the conversation");
    expect(() =>
      shareSendOf("slack", "send_message", {
        conversation_id: "C1",
        text: "x",
        thread: 12,
      }),
    ).toThrow("'thread' must be a message id");
  });
});

describe("shareSendResult", () => {
  test("keeps the outcome and drops the sending account", () => {
    expect(
      shareSendResult({
        id: 7,
        status: "queued",
        position: 3,
        bot: "account-1",
        eta_seconds: 12,
      }),
    ).toEqual({ id: 7, status: "queued", eta_seconds: 12 });
    expect(shareSendResult("done")).toEqual({});
    expect(shareSendResult(null)).toEqual({});
  });
});
