import { describe, expect, it } from "bun:test";
import {
  conversationParams,
  DEFAULT_CHANNEL_TRIGGER_SETTINGS,
  issueCreatedParams,
  summarizeChannelParams,
  summarizeDexChannels,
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
        conversation: true,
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

  it("with the conversation off, writes it off and only the message filter's settings", () => {
    expect(
      conversationParams({
        conversation: false,
        addressed: "mention_or_reply",
        conversationIds: ["c1"],
        // A conversation's own: not written, not checked.
        quietSeconds: "61",
        perMinute: "abc",
        maxAgeMinutes: "15",
      }),
    ).toEqual({
      ok: true,
      params: {
        conversation: false,
        addressed: "mention_or_reply",
        conversation_ids: ["c1"],
        max_age_s: 900,
      },
    });
  });

  it("writes addressed any", () => {
    expect(
      conversationParams({
        ...DEFAULT_CHANNEL_TRIGGER_SETTINGS,
        addressed: "any",
      }),
    ).toEqual({ ok: true, params: { conversation: true, addressed: "any" } });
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
    ).toEqual({
      conversation: true,
      mentionsOnly: true,
      everyMessage: false,
      conversationCount: 2,
      toStatus: null,
    });
    expect(summarizeChannelParams(null)).toEqual({
      conversation: false,
      mentionsOnly: false,
      everyMessage: false,
      conversationCount: 0,
      toStatus: null,
    });
    expect(
      summarizeChannelParams({ conversation: false, addressed: "any" })
        .everyMessage,
    ).toBe(true);
    expect(
      summarizeChannelParams({
        to_status: "Doing",
        from: { kind: "later" },
      }).toStatus,
    ).toBe("Doing");
  });
});

describe("issueCreatedParams", () => {
  it("names the boards picked, once each, or none", () => {
    expect(issueCreatedParams(["board:1", "board:2", "board:1"])).toEqual({
      conversation_ids: ["board:1", "board:2"],
    });
    expect(issueCreatedParams([])).toEqual({});
  });
});

describe("summarizeDexChannels", () => {
  const source = (
    name: string,
    event_type: string,
    on: boolean,
    override: boolean | null,
  ) => ({ source: name, event_type, on, default: false, override });

  it("lists where Dex answers and where the org turned it off, marking the org's entries", () => {
    expect(
      summarizeDexChannels({
        automation_id: "auto_dex_org",
        active: true,
        sources: [
          source("chat", "message", true, null),
          source("jira", "comment_created", false, false),
          source("whatsapp", "message", true, true),
          source("slack", "message", false, null),
        ],
        connections: [
          {
            connection_id: "chan_a",
            on: false,
            name: "Ops",
            source: "chat",
            virtual: false,
          },
          {
            connection_id: "chan_gone",
            on: true,
            name: null,
            source: null,
            virtual: null,
          },
        ],
        warnings: [],
      }),
    ).toEqual({
      on: [
        {
          source: "chat",
          eventType: "message",
          connection: null,
          overridden: false,
        },
        {
          source: "whatsapp",
          eventType: "message",
          connection: null,
          overridden: true,
        },
        {
          source: null,
          eventType: null,
          connection: "chan_gone",
          overridden: true,
        },
      ],
      off: [
        {
          source: "jira",
          eventType: "comment_created",
          connection: null,
          overridden: true,
        },
        {
          source: "chat",
          eventType: null,
          connection: "Ops",
          overridden: true,
        },
      ],
    });
  });
});
