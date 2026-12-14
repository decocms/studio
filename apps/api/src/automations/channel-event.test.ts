import { describe, expect, it } from "bun:test";
import {
  ChannelEventFilterSchema,
  type ChannelMessageEvent,
  channelFireKey,
  channelMessageEvents,
  channelTriggerMatches,
} from "./channel-event";

const NOW = Date.parse("2026-12-14T12:00:00.000Z");

const event = (
  extra: Partial<ChannelMessageEvent> = {},
): ChannelMessageEvent => ({
  source: "slack",
  connectionId: "chan_a",
  conversationId: "C1",
  threadId: null,
  messageId: "m-1",
  ts: "2026-12-14T11:59:00.000Z",
  kind: null,
  authorId: "U1",
  authorName: "Ana",
  text: "Please deploy the storefront",
  addressed: false,
  addressedConnectionId: null,
  ...extra,
});

const trigger = (
  extra: Partial<Parameters<typeof channelTriggerMatches>[0]> = {},
) => ({
  event_type: "message",
  params: null,
  channel_connection_id: "chan_a",
  channel_conversation_id: null,
  created_at: "2026-12-14T11:00:00.000Z",
  ...extra,
});

describe("channelMessageEvents", () => {
  it("normalizes what a batch stored for the first time", () => {
    expect(
      channelMessageEvents("whatsapp", [
        {
          connectionId: "chan_b",
          conversationId: "group-1",
          externalId: "m-9",
          ts: new Date("2026-12-14T11:58:00.000Z"),
          threadId: "t-1",
          authorId: "5511",
          authorName: null,
          kind: "text",
          text: "@bot hi",
          addressedConnectionId: "chan_a",
        },
      ]),
    ).toEqual([
      {
        source: "whatsapp",
        connectionId: "chan_b",
        conversationId: "group-1",
        threadId: "t-1",
        messageId: "m-9",
        ts: "2026-12-14T11:58:00.000Z",
        kind: "text",
        authorId: "5511",
        authorName: null,
        text: "@bot hi",
        addressed: true,
        addressedConnectionId: "chan_a",
      },
    ]);
    expect(channelMessageEvents("slack", [])).toEqual([]);
  });
});

describe("channelTriggerMatches", () => {
  it("answers a new message of its connection, in any conversation by default", () => {
    expect(channelTriggerMatches(trigger(), event(), NOW)).toBe(true);
    expect(
      channelTriggerMatches(trigger(), event({ conversationId: "C2" }), NOW),
    ).toBe(true);
    expect(
      channelTriggerMatches(trigger(), event({ connectionId: "chan_b" }), NOW),
    ).toBe(false);
  });

  it("answers only its conversation when it names one", () => {
    const one = trigger({ channel_conversation_id: "C1" });
    expect(channelTriggerMatches(one, event(), NOW)).toBe(true);
    expect(
      channelTriggerMatches(one, event({ conversationId: "C2" }), NOW),
    ).toBe(false);
  });

  it("an addressed trigger answers what is addressed to its connection's bot", () => {
    const addressed = trigger({ event_type: "addressed" });
    expect(channelTriggerMatches(addressed, event(), NOW)).toBe(false);
    expect(
      channelTriggerMatches(
        addressed,
        event({ addressed: true, addressedConnectionId: "chan_a" }),
        NOW,
      ),
    ).toBe(true);
    // Held by another connection, addressed to this one's bot.
    expect(
      channelTriggerMatches(
        addressed,
        event({
          connectionId: "chan_b",
          addressed: true,
          addressedConnectionId: "chan_a",
        }),
        NOW,
      ),
    ).toBe(true);
    // Addressed to another connection's bot.
    expect(
      channelTriggerMatches(
        addressed,
        event({ addressed: true, addressedConnectionId: "chan_b" }),
        NOW,
      ),
    ).toBe(false);
  });

  it("ignores what was said before it existed, or long ago", () => {
    expect(
      channelTriggerMatches(
        trigger(),
        event({ ts: "2026-12-14T10:59:59.000Z" }),
        NOW,
      ),
    ).toBe(false);
    expect(
      channelTriggerMatches(
        trigger({ created_at: "2026-12-01T00:00:00.000Z" }),
        event({ ts: "2026-12-14T10:30:00.000Z" }),
        NOW,
      ),
    ).toBe(false);
  });

  it("matches nothing without a connection or with an unknown event", () => {
    expect(
      channelTriggerMatches(
        trigger({ channel_connection_id: null }),
        event(),
        NOW,
      ),
    ).toBe(false);
    expect(
      channelTriggerMatches(
        trigger({ event_type: "state_change" }),
        event(),
        NOW,
      ),
    ).toBe(false);
    expect(
      channelTriggerMatches(trigger({ event_type: null }), event(), NOW),
    ).toBe(false);
  });

  it("filters on the message's fields like an event trigger's params", () => {
    const filtered = (filter: unknown) =>
      trigger({ params: JSON.stringify(filter) });
    expect(
      channelTriggerMatches(
        filtered({ text: { op: "contains", value: "DEPLOY" } }),
        event(),
        NOW,
      ),
    ).toBe(true);
    expect(
      channelTriggerMatches(
        filtered({ text: { op: "contains", value: "rollback" } }),
        event(),
        NOW,
      ),
    ).toBe(false);
    expect(
      channelTriggerMatches(
        filtered({
          authorId: { op: "in", value: ["U2", "U1"] },
          addressed: false,
        }),
        event(),
        NOW,
      ),
    ).toBe(true);
    expect(
      channelTriggerMatches(filtered({ authorId: "U2" }), event(), NOW),
    ).toBe(false);
    // A message with no text never contains anything.
    expect(
      channelTriggerMatches(
        filtered({ text: { op: "contains", value: "deploy" } }),
        event({ text: null }),
        NOW,
      ),
    ).toBe(false);
  });
});

describe("channelFireKey", () => {
  it("is the same for the same trigger and message, and bounded", () => {
    const key = channelFireKey("trg_1", event());
    expect(key).toBe(channelFireKey("trg_1", event({ text: "edited" })));
    expect(key).toMatch(/^channel:trg_1:[0-9a-f]{32}$/);
    expect(
      channelFireKey("trg_1", event({ messageId: "m".repeat(512) })),
    ).toHaveLength(key.length);
  });

  it("differs per trigger, message, conversation and connection", () => {
    const keys = new Set([
      channelFireKey("trg_1", event()),
      channelFireKey("trg_2", event()),
      channelFireKey("trg_1", event({ messageId: "m-2" })),
      channelFireKey("trg_1", event({ conversationId: "C2" })),
      channelFireKey("trg_1", event({ connectionId: "chan_b" })),
      // The separator keeps ids from running into each other.
      channelFireKey(
        "trg_1",
        event({ conversationId: "C", messageId: "1m-1" }),
      ),
    ]);
    expect(keys.size).toBe(6);
  });
});

describe("ChannelEventFilterSchema", () => {
  it("accepts scalars and the matcher operators on known fields", () => {
    expect(
      ChannelEventFilterSchema.safeParse({
        text: { op: "contains", value: "deploy" },
        authorId: { op: "in", value: ["U1", "U2"] },
        kind: { op: "eq", value: "text" },
        addressed: true,
      }).success,
    ).toBe(true);
    expect(ChannelEventFilterSchema.safeParse({}).success).toBe(true);
  });

  it("refuses unknown fields, unknown operators and empty matchers", () => {
    expect(ChannelEventFilterSchema.safeParse({ txt: "x" }).success).toBe(
      false,
    );
    expect(
      ChannelEventFilterSchema.safeParse({ text: { op: "regex", value: "x" } })
        .success,
    ).toBe(false);
    expect(
      ChannelEventFilterSchema.safeParse({
        text: { op: "contains", value: "" },
      }).success,
    ).toBe(false);
    expect(
      ChannelEventFilterSchema.safeParse({ authorId: { op: "in", value: [] } })
        .success,
    ).toBe(false);
    expect(
      ChannelEventFilterSchema.safeParse({ text: { nested: true } }).success,
    ).toBe(false);
  });

  it("refuses an oversized filter", () => {
    expect(
      ChannelEventFilterSchema.safeParse({ text: "x".repeat(1001) }).success,
    ).toBe(false);
    expect(
      ChannelEventFilterSchema.safeParse({
        authorId: { op: "in", value: Array.from({ length: 101 }, String) },
      }).success,
    ).toBe(false);
  });
});
