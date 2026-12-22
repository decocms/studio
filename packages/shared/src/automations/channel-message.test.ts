import { describe, expect, test } from "bun:test";
import {
  type ChannelMessageFacts,
  ChannelMessageTriggerConfigSchema,
  channelMessageMatches,
} from "./channel-message.ts";

const config = (input: unknown = {}) =>
  ChannelMessageTriggerConfigSchema.parse(input);

const message = (
  over: Partial<ChannelMessageFacts> = {},
): ChannelMessageFacts => ({
  connectionId: "chan_a",
  conversationId: "group-1",
  authorId: "u-1",
  kind: "text",
  text: "Please deploy the storefront",
  replyTo: null,
  mentions: [],
  addressedConnectionId: "chan_a",
  labelValueIds: new Set(),
  ...over,
});

describe("ChannelMessageTriggerConfigSchema", () => {
  test("an empty config takes every default", () => {
    expect(config()).toEqual({
      addressed: "addressed",
      max_age_s: 300,
      segmentation: {
        native_threads: true,
        follow_replies: true,
        idle_gap_s: 2700,
        scope: "conversation",
      },
      debounce: { quiet_ms: 2500, max_wait_ms: 10_000 },
      delivery: "queue",
      per_conversation_per_minute: 6,
    });
  });

  test("instruction files are kept as listed", () => {
    expect(
      config({ instruction_files: ["prompts/dex.md", "skills/dex/SKILL.md"] })
        .instruction_files,
    ).toEqual(["prompts/dex.md", "skills/dex/SKILL.md"]);
  });

  test("a partial segmentation keeps the other defaults; null never splits", () => {
    expect(
      config({ segmentation: { idle_gap_s: null, scope: "author" } })
        .segmentation,
    ).toEqual({
      native_threads: true,
      follow_replies: true,
      idle_gap_s: null,
      scope: "author",
    });
  });

  test("refuses unknown fields, empty lists and out-of-range numbers", () => {
    for (const bad of [
      { regex: "deploy" },
      { author: { kinds: ["person"] } },
      { connection_ids: [] },
      { text: { contains: [] } },
      { max_age_s: -1 },
      { segmentation: { idle_gap_s: 10 } },
      { debounce: { quiet_ms: 600_000 } },
      { delivery: "skip_if_busy" },
      { per_conversation_per_minute: 0 },
      { instruction_files: [] },
      { instruction_files: [""] },
      { instruction_files: ["users/user_1/notes.md"] },
      { instruction_files: ["/users/user_1/notes.md"] },
      { instruction_files: ["prompts/../users/user_1/notes.md"] },
      { instruction_files: ["%75sers/user_1/notes.md"] },
      { instruction_files: Array.from({ length: 11 }, (_, i) => `${i}.md`) },
    ]) {
      expect(ChannelMessageTriggerConfigSchema.safeParse(bad).success).toBe(
        false,
      );
    }
  });
});

describe("channelMessageMatches", () => {
  test("by default, only what is addressed to the account", () => {
    expect(channelMessageMatches(config(), message())).toBe(true);
    expect(
      channelMessageMatches(config(), message({ addressedConnectionId: null })),
    ).toBe(false);
    expect(
      channelMessageMatches(
        config({ addressed: "any" }),
        message({ addressedConnectionId: null }),
      ),
    ).toBe(true);
  });

  test("mention_or_reply leaves out a plain DM", () => {
    const c = config({ addressed: "mention_or_reply" });
    expect(channelMessageMatches(c, message())).toBe(false);
    expect(channelMessageMatches(c, message({ mentions: ["bot"] }))).toBe(true);
    expect(channelMessageMatches(c, message({ replyTo: "m-0" }))).toBe(true);
  });

  test("connections bound where it lives and whose account it addresses", () => {
    const c = config({ connection_ids: ["chan_a"] });
    expect(channelMessageMatches(c, message())).toBe(true);
    expect(channelMessageMatches(c, message({ connectionId: "chan_b" }))).toBe(
      false,
    );
    expect(
      channelMessageMatches(c, message({ addressedConnectionId: "chan_b" })),
    ).toBe(false);
  });

  test("conversations, labels, authors, kinds and text", () => {
    expect(
      channelMessageMatches(
        config({ conversation_ids: ["group-2"] }),
        message(),
      ),
    ).toBe(false);
    expect(
      channelMessageMatches(
        config({ label_value_ids: ["lv_1", "lv_2"] }),
        message({ labelValueIds: new Set(["lv_2"]) }),
      ),
    ).toBe(true);
    expect(
      channelMessageMatches(config({ label_value_ids: ["lv_1"] }), message()),
    ).toBe(false);
    expect(
      channelMessageMatches(config({ author: { ids: ["u-2"] } }), message()),
    ).toBe(false);
    expect(
      channelMessageMatches(
        config({ author: { ids: ["u-1"] } }),
        message({ authorId: null }),
      ),
    ).toBe(false);
    expect(
      channelMessageMatches(config({ message_kinds: ["voice"] }), message()),
    ).toBe(false);
    expect(
      channelMessageMatches(
        config({ text: { contains: ["rollback", "DEPLOY"] } }),
        message(),
      ),
    ).toBe(true);
    expect(
      channelMessageMatches(
        config({ text: { contains: ["deploy"] } }),
        message({ text: null }),
      ),
    ).toBe(false);
  });
});
