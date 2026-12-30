import { describe, expect, test } from "bun:test";
import {
  ChannelMessageEventParamsSchema,
  ChannelMessageTriggerConfigSchema,
} from "./channel-message.ts";
import {
  conversationOn,
  conversationTriggerConfig,
  DEX_DEFAULT_EVENTS,
  DexOverridesSchema,
  dexCatchAllOn,
  dexEventOn,
  dexOverrides,
  isAddedDexTrigger,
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

  test("the message filter's config takes no conversation switch", () => {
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

describe("isAddedDexTrigger", () => {
  const params = { conversation: true, conversation_ids: ["group-1"] };

  test("one that names conversations of a connection, its params stored or parsed", () => {
    expect(isAddedDexTrigger(conversationTrigger(params))).toBe(true);
    expect(isAddedDexTrigger({ ...conversationTrigger(), params })).toBe(true);
  });

  test("never one that names none, a label alone included", () => {
    for (const trigger of [
      conversationTrigger({ conversation: true }),
      conversationTrigger({ conversation: true, conversation_ids: [] }),
      conversationTrigger({ conversation: true, label_value_ids: ["lbv_1"] }),
    ]) {
      expect(isAddedDexTrigger(trigger)).toBe(false);
    }
  });

  test("never Dex's own on every connection, a direct chat's, one that runs no conversation, or one with chats or instructions of its own", () => {
    for (const trigger of [
      { ...conversationTrigger(params), connection_id: null },
      conversationTrigger({ ...params, thread_id: "thrd_1" }),
      conversationTrigger({ ...params, segmentation: { idle_gap_s: null } }),
      conversationTrigger({ ...params, instruction_files: ["prompt.md"] }),
      conversationTrigger({ ...params, conversation: false }),
      conversationTrigger({ conversation_ids: ["group-1"] }),
      conversationTrigger(null),
      { ...conversationTrigger(), params: "{not json" },
      { ...conversationTrigger(params), type: "event" },
    ]) {
      expect(isAddedDexTrigger(trigger)).toBe(false);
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

  test("reads one with no connection as on every connection of the org", () => {
    expect(
      conversationTriggerConfig(
        { ...conversationTrigger(), connection_id: null },
        CONVERSATIONAL,
      ),
    ).toEqual(defaults);
    expect(
      conversationTriggerConfig(
        {
          ...conversationTrigger({ conversation: false }),
          connection_id: null,
        },
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });

  test("lets only one with no connection store overrides", () => {
    const overrides = { sources: { whatsapp: { message: true } } };
    expect(
      conversationTriggerConfig(
        {
          ...conversationTrigger({ conversation: true, overrides }),
          connection_id: null,
        },
        CONVERSATIONAL,
      ),
    ).toEqual(defaults);
    expect(
      conversationTriggerConfig(
        conversationTrigger({ conversation: true, overrides }),
        CONVERSATIONAL,
      ),
    ).toBeNull();
    expect(
      conversationTriggerConfig(
        {
          ...conversationTrigger({
            conversation: true,
            overrides: { sources: { whatsapp: { message: "yes" } } },
          }),
          connection_id: null,
        },
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });

  test("is null for any other trigger", () => {
    expect(
      conversationTriggerConfig(
        { type: "cron", connection_id: null, event_type: null, params: null },
        CONVERSATIONAL,
      ),
    ).toBeNull();
  });
});

describe("DexOverridesSchema", () => {
  test("takes per source and event, and per connection, on or off", () => {
    const overrides = {
      sources: { whatsapp: { message: true }, chat: { message: false } },
      connections: { chan_a1B2: false, "chan_x-y_z": true },
    };
    expect(DexOverridesSchema.parse(overrides)).toEqual(overrides);
    expect(DexOverridesSchema.parse({})).toEqual({});
  });

  test("refuses anything else", () => {
    for (const value of [
      { sources: { whatsapp: { message: null } } },
      { sources: { whatsapp: { message: "on" } } },
      { sources: { whatsapp: true } },
      { sources: { whatsapp: {} } },
      { sources: {} },
      { sources: { WhatsApp: { message: true } } },
      { sources: { "": { message: true } } },
      { sources: { whatsapp: { "": true } } },
      { sources: { __proto__x: { message: true } } },
      { connections: {} },
      { connections: { chan_a: "on" } },
      { connections: { chan_a: null } },
      { connections: { "": true } },
      { connections: { "chan a": true } },
      { connections: { _chan: true } },
      {
        connections: Object.fromEntries(
          Array.from({ length: 501 }, (_, i) => [`chan_${i}`, true]),
        ),
      },
      { whatsapp: { message: true } },
      ["whatsapp"],
      null,
    ]) {
      expect(DexOverridesSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("dexEventOn", () => {
  test("the default with no override: deco.chat and Jira messages, nothing else", () => {
    expect(DEX_DEFAULT_EVENTS).toEqual({
      chat: { message: true },
      jira: { comment_created: true },
    });
    expect(dexEventOn({}, "chat", "message")).toBe(true);
    expect(dexEventOn({}, "jira", "comment_created")).toBe(true);
    expect(dexEventOn({}, "jira", "message")).toBe(false);
    expect(dexEventOn({}, "whatsapp", "message")).toBe(false);
    expect(dexEventOn({}, "slack", "message")).toBe(false);
    expect(dexEventOn({}, "chat", "reaction")).toBe(false);
    expect(dexEventOn({}, "toString", "message")).toBe(false);
  });

  test("a source override wins over the default either way, per event", () => {
    const overrides = {
      sources: { whatsapp: { message: true }, chat: { message: false } },
    };
    expect(dexEventOn(overrides, "whatsapp", "message")).toBe(true);
    expect(dexEventOn(overrides, "chat", "message")).toBe(false);
    expect(dexEventOn(overrides, "jira", "comment_created")).toBe(true);
    expect(dexEventOn(overrides, "whatsapp", "reaction")).toBe(false);
    expect(dexEventOn(overrides, "slack", "message")).toBe(false);
  });
});

describe("dexCatchAllOn", () => {
  const event = (connectionId: string, source: string) => ({
    connectionId,
    source,
    eventType: "message",
  });

  test("a connection's entry wins over its source's, override or default", () => {
    const overrides = {
      sources: { whatsapp: { message: true } },
      connections: { chan_off: false, chan_on: true },
    };
    expect(dexCatchAllOn(overrides, event("chan_off", "whatsapp"))).toBe(false);
    expect(dexCatchAllOn(overrides, event("chan_off", "chat"))).toBe(false);
    expect(dexCatchAllOn(overrides, event("chan_on", "slack"))).toBe(true);
    expect(dexCatchAllOn(overrides, event("chan_other", "whatsapp"))).toBe(
      true,
    );
    expect(dexCatchAllOn(overrides, event("chan_other", "slack"))).toBe(false);
    expect(dexCatchAllOn({}, event("chan_other", "chat"))).toBe(true);
    expect(dexCatchAllOn({}, event("constructor", "slack"))).toBe(false);
  });
});

describe("dexOverrides", () => {
  test("reads them from stored params, raw or parsed; none when absent or invalid", () => {
    const overrides = {
      sources: { whatsapp: { message: true } },
      connections: { chan_a: false },
    };
    const params = { conversation: true, overrides };
    expect(dexOverrides(JSON.stringify(params))).toEqual(overrides);
    expect(dexOverrides(params)).toEqual(overrides);
    expect(dexOverrides('{"conversation":true}')).toEqual({});
    expect(dexOverrides(null)).toEqual({});
    expect(dexOverrides("{not json")).toEqual({});
    expect(dexOverrides({ overrides: { connections: { chan_a: 1 } } })).toEqual(
      {},
    );
  });
});
