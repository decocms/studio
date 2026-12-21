import { describe, expect, test } from "bun:test";
import {
  ChannelMessageEventParamsSchema,
  ChannelMessageTriggerConfigSchema,
} from "./channel-message.ts";
import {
  messageTriggerConfig,
  referencedTriggerConfig,
} from "./channel-trigger.ts";

const defaults = ChannelMessageTriggerConfigSchema.parse({});

const messageTrigger = (params: Record<string, unknown> | null = {}) => ({
  type: "channel_trigger",
  connection_id: "chan_a",
  event_type: "message",
  params: params === null ? null : JSON.stringify(params),
});

describe("ChannelMessageEventParamsSchema", () => {
  test("is the message filter's config without connection_ids", () => {
    expect(ChannelMessageEventParamsSchema.parse({})).toEqual(defaults);
    expect(
      ChannelMessageEventParamsSchema.safeParse({ connection_ids: ["chan_a"] })
        .success,
    ).toBe(false);
    expect(
      ChannelMessageEventParamsSchema.safeParse({ regex: "x" }).success,
    ).toBe(false);
  });
});

describe("messageTriggerConfig", () => {
  test("reads a channel_trigger on message, narrowed to its connection", () => {
    expect(messageTriggerConfig(messageTrigger(null))).toEqual({
      ...defaults,
      connection_ids: ["chan_a"],
    });
    expect(
      messageTriggerConfig(messageTrigger({ conversation_ids: ["g-1"] })),
    ).toMatchObject({ connection_ids: ["chan_a"], conversation_ids: ["g-1"] });
  });

  test("is null for params that don't parse or try to widen the connection", () => {
    expect(
      messageTriggerConfig({ ...messageTrigger(), params: "{not json" }),
    ).toBeNull();
    expect(
      messageTriggerConfig(messageTrigger({ connection_ids: ["chan_b"] })),
    ).toBeNull();
  });

  test("is null for any other trigger, an old channel_message row included", () => {
    expect(
      messageTriggerConfig({ ...messageTrigger(), event_type: "other" }),
    ).toBeNull();
    expect(
      messageTriggerConfig({ ...messageTrigger(), connection_id: null }),
    ).toBeNull();
    expect(
      messageTriggerConfig({
        type: "channel_message",
        connection_id: null,
        event_type: null,
        params: JSON.stringify({ connection_ids: ["chan_a"] }),
      }),
    ).toBeNull();
  });
});

describe("referencedTriggerConfig", () => {
  test("also reads an old channel_message row a segment still names", () => {
    expect(
      referencedTriggerConfig({
        type: "channel_message",
        connection_id: null,
        event_type: null,
        params: JSON.stringify({ connection_ids: ["chan_a"], max_age_s: 60 }),
      }),
    ).toEqual({ ...defaults, connection_ids: ["chan_a"], max_age_s: 60 });
    expect(referencedTriggerConfig(messageTrigger())).toEqual({
      ...defaults,
      connection_ids: ["chan_a"],
    });
    expect(
      referencedTriggerConfig({
        type: "cron",
        connection_id: null,
        event_type: null,
        params: null,
      }),
    ).toBeNull();
  });
});
