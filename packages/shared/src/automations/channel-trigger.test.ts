import { describe, expect, test } from "bun:test";
import {
  ChannelMessageEventParamsSchema,
  ChannelMessageTriggerConfigSchema,
} from "./channel-message.ts";
import {
  conversationOn,
  conversationTriggerConfig,
  referencedTriggerConfig,
} from "./channel-trigger.ts";

const defaults = ChannelMessageTriggerConfigSchema.parse({});

/** The event types the providers would declare conversational. */
const CONVERSATIONAL = new Set(["message"]);

const conversationTrigger = (
  params: Record<string, unknown> | null = { conversation: true },
) => ({
  type: "channel_trigger",
  connection_id: "chan_a",
  event_type: "message",
  params: params === null ? null : JSON.stringify(params),
});

describe("ChannelMessageEventParamsSchema", () => {
  test("is the message filter's config without connection_ids, and the conversation switch", () => {
    expect(ChannelMessageEventParamsSchema.parse({})).toEqual(defaults);
    expect(
      ChannelMessageEventParamsSchema.parse({ conversation: false }),
    ).toEqual({ ...defaults, conversation: false });
    expect(
      ChannelMessageEventParamsSchema.safeParse({ connection_ids: ["chan_a"] })
        .success,
    ).toBe(false);
    expect(
      ChannelMessageEventParamsSchema.safeParse({ regex: "x" }).success,
    ).toBe(false);
    expect(
      ChannelMessageEventParamsSchema.safeParse({ conversation: "yes" })
        .success,
    ).toBe(false);
  });

  test("the earlier channel_message config takes no conversation switch", () => {
    expect(
      ChannelMessageTriggerConfigSchema.safeParse({ conversation: true })
        .success,
    ).toBe(false);
  });
});

describe("conversationOn", () => {
  test("only a stored true", () => {
    expect(conversationOn('{"conversation":true}')).toBe(true);
    for (const params of [
      null,
      "{}",
      '{"conversation":false}',
      '{"conversation":"true"}',
      "[true]",
      "{not json",
    ]) {
      expect(conversationOn(params)).toBe(false);
    }
  });
});

describe("conversationTriggerConfig", () => {
  test("reads a channel_trigger with its conversation on, narrowed to its connection", () => {
    expect(
      conversationTriggerConfig(conversationTrigger(), CONVERSATIONAL),
    ).toEqual({ ...defaults, connection_ids: ["chan_a"] });
    expect(
      conversationTriggerConfig(
        conversationTrigger({ conversation: true, conversation_ids: ["g-1"] }),
        CONVERSATIONAL,
      ),
    ).toMatchObject({ connection_ids: ["chan_a"], conversation_ids: ["g-1"] });
  });

  test("goes by the event types it is given, not by the name message", () => {
    const comment = { ...conversationTrigger(), event_type: "comment" };
    expect(conversationTriggerConfig(comment, CONVERSATIONAL)).toBeNull();
    expect(
      conversationTriggerConfig(comment, new Set(["comment"])),
    ).toMatchObject({ connection_ids: ["chan_a"] });
    expect(
      conversationTriggerConfig(conversationTrigger(), new Set(["comment"])),
    ).toBeNull();
  });

  test("is null with the conversation off or not stored", () => {
    for (const params of [null, {}, { conversation: false }]) {
      expect(
        conversationTriggerConfig(conversationTrigger(params), CONVERSATIONAL),
      ).toBeNull();
    }
  });

  test("is null for params that don't parse or try to widen the connection", () => {
    expect(
      conversationTriggerConfig(
        { ...conversationTrigger(), params: "{not json" },
        CONVERSATIONAL,
      ),
    ).toBeNull();
    expect(
      conversationTriggerConfig(
        conversationTrigger({ conversation: true, connection_ids: ["chan_b"] }),
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });

  test("is null for any other trigger, an old channel_message row included", () => {
    expect(
      conversationTriggerConfig(
        { ...conversationTrigger(), connection_id: null },
        CONVERSATIONAL,
      ),
    ).toBeNull();
    expect(
      conversationTriggerConfig(
        {
          type: "channel_message",
          connection_id: null,
          event_type: null,
          params: JSON.stringify({ connection_ids: ["chan_a"] }),
        },
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });
});

describe("referencedTriggerConfig", () => {
  test("also reads an old channel_message row a segment still names", () => {
    expect(
      referencedTriggerConfig(
        {
          type: "channel_message",
          connection_id: null,
          event_type: null,
          params: JSON.stringify({
            connection_ids: ["chan_a"],
            max_age_s: 60,
          }),
        },
        CONVERSATIONAL,
      ),
    ).toEqual({ ...defaults, connection_ids: ["chan_a"], max_age_s: 60 });
    expect(
      referencedTriggerConfig(conversationTrigger(), CONVERSATIONAL),
    ).toEqual({ ...defaults, connection_ids: ["chan_a"] });
    expect(
      referencedTriggerConfig(
        { type: "cron", connection_id: null, event_type: null, params: null },
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });
});
