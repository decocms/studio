import { describe, expect, it, spyOn } from "bun:test";
import { channelMessageMatches } from "@decocms/shared/automations/channel-message";
import type { AutomationTrigger } from "@/storage/types";
import { JIRA_EVENTS, MESSAGE_EVENT } from "@/tools/channels/events";
import { matchChannelEvent } from "./channel-event";
import { messageStarterConfig } from "./channel-message";

type Trigger = Pick<
  AutomationTrigger,
  "id" | "type" | "connection_id" | "event_type" | "params" | "created_at"
>;

let n = 0;
const trigger = (over: Partial<Trigger> = {}): Trigger => ({
  id: `trg_${++n}`,
  type: "channel_event",
  connection_id: "chan_a",
  event_type: "issue.transitioned",
  params: null,
  created_at: `2026-01-01T00:00:0${n % 10}.000Z`,
  ...over,
});

const spec = (type: string) => {
  const found = JIRA_EVENTS.find((e) => e.type === type);
  if (!found) throw new Error(`no ${type}`);
  return found;
};

const transitioned = {
  connectionId: "chan_a",
  type: "issue.transitioned",
  data: { from_status: "Doing", to_status: "Review", board: "12" },
};

describe("matchChannelEvent", () => {
  it("fires only triggers on the event's connection and type whose params match", () => {
    const created = spec("issue.created");
    const onBoard = trigger({
      event_type: "issue.created",
      params: '{"board":"12"}',
    });
    const any = trigger({ event_type: "issue.created" });
    const otherBoard = trigger({
      event_type: "issue.created",
      params: '{"board":"13"}',
    });
    const otherConnection = trigger({
      event_type: "issue.created",
      connection_id: "chan_b",
    });
    const otherType = trigger({ event_type: "issue.transitioned" });
    const notChannelEvent = trigger({
      type: "event",
      event_type: "issue.created",
    });
    expect(
      matchChannelEvent(
        [onBoard, any, otherBoard, otherConnection, otherType, notChannelEvent],
        {
          connectionId: "chan_a",
          type: "issue.created",
          data: { board: "12" },
        },
        created,
      ).map((t) => t.id),
    ).toEqual([onBoard.id, any.id]);
  });

  it("an event of another type than its spec fires nothing", () => {
    expect(
      matchChannelEvent([trigger()], transitioned, spec("issue.created")),
    ).toEqual([]);
  });

  it("on an exclusive event fires exactly one: the most specific, ties to the oldest", () => {
    const any = trigger({ created_at: "2026-01-01T00:00:00.000Z" });
    const toReview = trigger({
      params: '{"to_status":"review"}',
      created_at: "2026-01-02T00:00:00.000Z",
    });
    const fromDoing = trigger({
      params: '{"to_status":"Review","from_status":"Doing"}',
      created_at: "2026-01-03T00:00:00.000Z",
    });
    const sameButNewer = trigger({
      params: '{"to_status":"Review","board":"12"}',
      created_at: "2026-01-04T00:00:00.000Z",
    });
    const toDone = trigger({
      params: '{"to_status":"Done","board":"12","from_status":"Doing"}',
    });
    const exclusive = spec("issue.transitioned");
    expect(exclusive.exclusive).toBe(true);
    expect(
      matchChannelEvent(
        [sameButNewer, toDone, any, toReview, fromDoing],
        transitioned,
        exclusive,
      ).map((t) => t.id),
    ).toEqual([fromDoing.id]);
    expect(
      matchChannelEvent([toReview, any], transitioned, exclusive).map(
        (t) => t.id,
      ),
    ).toEqual([toReview.id]);
    expect(matchChannelEvent([toDone], transitioned, exclusive)).toEqual([]);
  });

  it("skips params that don't parse under the event's schema", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const bad = trigger({ params: '{"to_status":"Review","sprint":"9"}' });
      const broken = trigger({ params: "{not json" });
      expect(
        matchChannelEvent(
          [bad, broken],
          transitioned,
          spec("issue.transitioned"),
        ),
      ).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves messages to dispatchChannelMessages", () => {
    expect(() =>
      matchChannelEvent(
        [trigger({ event_type: "message" })],
        { connectionId: "chan_a", type: "message", data: {} },
        MESSAGE_EVENT,
      ),
    ).toThrow(/dispatchChannelMessages/);
  });
});

describe("messageStarterConfig", () => {
  const facts = {
    connectionId: "chan_a",
    conversationId: "group-1",
    authorId: "u-1",
    kind: "text",
    text: "deploy please",
    replyTo: null,
    mentions: [],
    addressedConnectionId: "chan_a",
    labelValueIds: new Set<string>(),
  };

  it("reads a channel_message trigger's params as they are", () => {
    const config = messageStarterConfig({
      type: "channel_message",
      connection_id: null,
      event_type: null,
      params: '{"text":{"contains":["deploy"]}}',
    });
    expect(config?.connection_ids).toBeUndefined();
    expect(config?.text).toEqual({ contains: ["deploy"] });
  });

  it("reads a channel_event on message as channel_message narrowed to its connection", () => {
    const params = '{"addressed":"mention_or_reply","max_age_s":60}';
    const event = messageStarterConfig({
      type: "channel_event",
      connection_id: "chan_a",
      event_type: "message",
      params,
    });
    const alias = messageStarterConfig({
      type: "channel_message",
      connection_id: null,
      event_type: null,
      params:
        '{"connection_ids":["chan_a"],"addressed":"mention_or_reply","max_age_s":60}',
    });
    expect(event).toEqual(alias);
    // The same message, the same answer; another connection's, refused.
    for (const message of [
      facts,
      { ...facts, replyTo: "m-0" },
      {
        ...facts,
        connectionId: "chan_b",
        addressedConnectionId: "chan_b",
        replyTo: "m-0",
      },
    ]) {
      expect(channelMessageMatches(event!, message)).toBe(
        channelMessageMatches(alias!, message),
      );
    }
    expect(
      channelMessageMatches(event!, {
        ...facts,
        connectionId: "chan_b",
        addressedConnectionId: "chan_b",
        replyTo: "m-0",
      }),
    ).toBe(false);
  });

  it("reads nothing from another event, a missing connection, or params that widen it", () => {
    for (const trigger of [
      {
        type: "channel_event",
        connection_id: "chan_a",
        event_type: "issue.created",
        params: null,
      },
      {
        type: "channel_event",
        connection_id: null,
        event_type: "message",
        params: null,
      },
      {
        type: "channel_event",
        connection_id: "chan_a",
        event_type: "message",
        params: '{"connection_ids":["chan_b"]}',
      },
      {
        type: "channel_event",
        connection_id: "chan_a",
        event_type: "message",
        params: '{"addressed":"never"}',
      },
      {
        type: "event",
        connection_id: "chan_a",
        event_type: "message",
        params: null,
      },
    ] as const) {
      expect(messageStarterConfig(trigger)).toBeNull();
    }
  });
});
