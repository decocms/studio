import { describe, expect, test } from "bun:test";
import {
  CONVERSATION_MOVE_COOLDOWN_MS,
  type ConversationCopy,
  planConversation,
} from "./channels-moves";

const now = new Date("2026-06-01T12:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

const copy = (
  connectionId: string,
  extra: Partial<ConversationCopy> = {},
): ConversationCopy => ({
  connection_id: connectionId,
  external_id: "group-1",
  kind: "group",
  moved_at: null,
  ...extra,
});

const plan = (
  copies: ConversationCopy[],
  extra: Partial<Parameters<typeof planConversation>[0]> = {},
) =>
  planConversation({
    connectionId: "b",
    copies,
    claims: true,
    now,
    moves: true,
    ...extra,
  });

describe("planConversation", () => {
  test("a conversation nobody else holds is written under the sender", () => {
    for (const copies of [[], [copy("b")]]) {
      expect(plan(copies)).toEqual({
        home: "b",
        absorb: [],
        holders: ["b"],
        putOff: null,
      });
    }
  });

  test("one held by another connection moves to the sender", () => {
    expect(plan([copy("a")])).toEqual({
      home: "b",
      absorb: ["a"],
      holders: ["b"],
      putOff: null,
    });
  });

  test("copies under the sender and others fold into the sender's", () => {
    expect(plan([copy("c"), copy("b"), copy("a")])).toMatchObject({
      home: "b",
      absorb: ["a", "c"],
    });
    expect(plan([copy("c"), copy("a")])).toMatchObject({
      home: "b",
      absorb: ["a", "c"],
    });
  });

  test("one that moved less than the cooldown ago stays, and takes the batch", () => {
    const recent = copy("a", { moved_at: ago(60_000) });
    expect(plan([recent])).toEqual({
      home: "a",
      absorb: [],
      holders: ["a"],
      putOff: { heldBy: "a", reason: "cooldown" },
    });
    const old = copy("a", { moved_at: ago(CONVERSATION_MOVE_COOLDOWN_MS) });
    expect(plan([old])).toMatchObject({ home: "b", absorb: ["a"] });
  });

  test("a delete alone moves nothing and reaches every copy", () => {
    expect(plan([copy("a")], { claims: false })).toEqual({
      home: "a",
      absorb: [],
      holders: ["a"],
      putOff: null,
    });
    expect(plan([copy("a"), copy("b")], { claims: false })).toEqual({
      home: "b",
      absorb: [],
      holders: ["a", "b"],
      putOff: null,
    });
  });

  test("with moves off the batch is applied in place and the move is put off", () => {
    expect(plan([copy("a")], { moves: false })).toMatchObject({
      home: "a",
      absorb: [],
      putOff: { heldBy: "a", reason: "cost" },
    });
    expect(plan([copy("a"), copy("b")], { moves: false })).toMatchObject({
      home: "b",
      absorb: [],
      putOff: { heldBy: "b", reason: "cost" },
    });
  });

  test("a one-to-one chat, or one of unknown kind, stays with each connection", () => {
    const apart = { home: "b", absorb: [], holders: ["b"], putOff: null };
    expect(plan([copy("a", { kind: "direct" })])).toEqual(apart);
    expect(plan([copy("a")], { kind: "direct" })).toEqual(apart);
    expect(plan([copy("a", { kind: "unknown" })])).toEqual(apart);
    // Either side saying what it is settles it.
    expect(
      plan([copy("a", { kind: "unknown" })], { kind: "group" }),
    ).toMatchObject({ home: "b", absorb: ["a"] });
    expect(
      plan([copy("a", { kind: "channel" })], { kind: "unknown" }),
    ).toMatchObject({ home: "b", absorb: ["a"] });
  });
});
