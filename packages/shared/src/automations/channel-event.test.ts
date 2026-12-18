import { describe, expect, test } from "bun:test";
import {
  eventParamsMatch,
  paramsSet,
  pickMostSpecific,
} from "./channel-event.ts";
import {
  ChannelMessageEventParamsSchema,
  ChannelMessageTriggerConfigSchema,
} from "./channel-message.ts";

describe("pickMostSpecific", () => {
  const rank = (c: { rank: number | null }) => c.rank;

  test("the lowest rank wins, ties to the first in order", () => {
    const picked = pickMostSpecific(
      [
        { name: "any", rank: 2 },
        { name: "first", rank: 1 },
        { name: "second", rank: 1 },
      ],
      rank,
    );
    expect(picked?.name).toBe("first");
  });

  test("a null rank never matches; none left is null", () => {
    expect(
      pickMostSpecific([{ name: "x", rank: null }], rank)?.name,
    ).toBeUndefined();
    expect(pickMostSpecific([], rank)).toBeNull();
  });
});

describe("eventParamsMatch", () => {
  const data = { to_status: "In Review", from_status: "Doing", board: "12" };

  test("every param set must equal the event's, strings in any case", () => {
    expect(eventParamsMatch({}, data)).toBe(true);
    expect(eventParamsMatch({ to_status: "in review" }, data)).toBe(true);
    expect(
      eventParamsMatch({ to_status: "In Review", board: "13" }, data),
    ).toBe(false);
    expect(eventParamsMatch({ to_status: "Done" }, data)).toBe(false);
  });

  test("a list takes any of its values; undefined takes anything", () => {
    expect(eventParamsMatch({ board: ["11", "12"] }, data)).toBe(true);
    expect(eventParamsMatch({ board: ["11"] }, data)).toBe(false);
    expect(eventParamsMatch({ board: undefined }, data)).toBe(true);
  });

  test("a param the event doesn't carry doesn't match", () => {
    expect(eventParamsMatch({ board: "12" }, {})).toBe(false);
  });

  test("counts the params set", () => {
    expect(paramsSet({})).toBe(0);
    expect(paramsSet({ to_status: "Done", board: undefined })).toBe(1);
  });
});

describe("ChannelMessageEventParamsSchema", () => {
  test("is the channel_message config without connection_ids", () => {
    expect(ChannelMessageEventParamsSchema.parse({})).toEqual(
      ChannelMessageTriggerConfigSchema.parse({}),
    );
    expect(
      ChannelMessageEventParamsSchema.safeParse({ connection_ids: ["chan_a"] })
        .success,
    ).toBe(false);
    expect(
      ChannelMessageEventParamsSchema.safeParse({ regex: "x" }).success,
    ).toBe(false);
  });
});
