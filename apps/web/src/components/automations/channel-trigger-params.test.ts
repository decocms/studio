import { describe, expect, it } from "bun:test";
import {
  conversationParams,
  DEFAULT_CHANNEL_TRIGGER_SETTINGS,
  summarizeChannelParams,
} from "./channel-trigger-params.ts";

describe("conversationParams", () => {
  it("writes only the conversation when nothing is set", () => {
    expect(conversationParams(DEFAULT_CHANNEL_TRIGGER_SETTINGS)).toEqual({
      ok: true,
      params: { conversation: true },
    });
  });

  it("writes the settings that differ from the default", () => {
    expect(
      conversationParams({
        addressed: "mention_or_reply",
        conversationIds: ["c1", "c2", "c1"],
        quietSeconds: "4",
        perMinute: "10",
        maxAgeMinutes: "15",
      }),
    ).toEqual({
      ok: true,
      params: {
        conversation: true,
        addressed: "mention_or_reply",
        conversation_ids: ["c1", "c2"],
        debounce: { quiet_ms: 4000 },
        per_conversation_per_minute: 10,
        max_age_s: 900,
      },
    });
  });

  it("raises the debounce cap with a longer wait", () => {
    const result = conversationParams({
      ...DEFAULT_CHANNEL_TRIGGER_SETTINGS,
      quietSeconds: "30",
    });
    expect(result).toEqual({
      ok: true,
      params: {
        conversation: true,
        debounce: { quiet_ms: 30_000, max_wait_ms: 30_000 },
      },
    });
  });

  it("reads a decimal comma", () => {
    expect(
      conversationParams({
        ...DEFAULT_CHANNEL_TRIGGER_SETTINGS,
        quietSeconds: "2,5",
      }),
    ).toEqual({
      ok: true,
      params: { conversation: true, debounce: { quiet_ms: 2500 } },
    });
  });

  it("refuses a max age of 0, which would ignore every message", () => {
    expect(
      conversationParams({
        ...DEFAULT_CHANNEL_TRIGGER_SETTINGS,
        maxAgeMinutes: "0",
      }),
    ).toEqual({ ok: false, invalid: ["maxAgeMinutes"] });
  });

  it("names the fields out of bounds", () => {
    expect(
      conversationParams({
        ...DEFAULT_CHANNEL_TRIGGER_SETTINGS,
        quietSeconds: "61",
        perMinute: "1.5",
        maxAgeMinutes: "abc",
      }),
    ).toEqual({
      ok: false,
      invalid: ["quietSeconds", "perMinute", "maxAgeMinutes"],
    });
  });
});

describe("summarizeChannelParams", () => {
  it("reads a stored trigger", () => {
    expect(
      summarizeChannelParams({
        conversation: true,
        addressed: "mention_or_reply",
        conversation_ids: ["a", "b"],
      }),
    ).toEqual({ conversation: true, mentionsOnly: true, conversationCount: 2 });
    expect(summarizeChannelParams(null)).toEqual({
      conversation: false,
      mentionsOnly: false,
      conversationCount: 0,
    });
  });
});
