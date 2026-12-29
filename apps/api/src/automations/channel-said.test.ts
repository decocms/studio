import { describe, expect, it, spyOn } from "bun:test";
import type {
  ChannelSegmentsStorage,
  SaidMessage,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import { turnSaid } from "./channel-said";

const at = (minutes: number) =>
  new Date(Date.UTC(2026, 11, 28, 12, 0) + minutes * 60_000);
const WHERE = {
  from: { organizationId: "org_example", connectionId: "chan_a" },
  conversationId: "chat-1",
};
const said = (id: string, over: Partial<SaidMessage> = {}): SaidMessage => ({
  id,
  ts: at(-5),
  authorId: null,
  authorName: null,
  text: id,
  direct: false,
  ...over,
});
const message = (id: string, replyTo: string | null = null) =>
  ({
    id,
    ts: at(0),
    cursor: { at: at(0).toISOString(), id },
    authorId: "u-1",
    authorName: "Ana",
    text: id,
    replyTo,
    threadId: null,
  }) satisfies UndeliveredMessage;

/** `quoted`: what the ids give. `recent`: what the span gives. */
const storage = (quoted: SaidMessage[], recent: SaidMessage[]) => {
  const asked: Parameters<ChannelSegmentsStorage["said"]>[2][] = [];
  return {
    asked,
    said: async (
      _from: unknown,
      _conversationId: string,
      which: Parameters<ChannelSegmentsStorage["said"]>[2],
    ) => {
      asked.push(which);
      return "ids" in which ? quoted : recent;
    },
    connectionAccounts: async () =>
      new Map([["chan_a", { externalId: "bot-1", name: "Dex" }]]),
  };
};

describe("turnSaid", () => {
  it("tells what is replied to, and only the account's own messages since the chat ran", async () => {
    // Someone else who goes by the account's name.
    const namesake = { authorId: "u-9", authorName: "Dex" };
    const segments = storage(
      [said("q-1", namesake)],
      [
        said("a-1", { authorId: "bot-1" }),
        said("other", { authorId: "u-2", authorName: "Bia" }),
        said("posing", namesake),
        said("a-2", { authorId: "bot-1", authorName: "Dex" }),
      ],
    );
    const { quoted, account } = await turnSaid(
      segments,
      WHERE,
      [message("m-1", "q-1"), message("m-2", "m-1")],
      at(-30),
    );
    expect(quoted.map((m) => [m.id, m.fromAccount])).toEqual([["q-1", false]]);
    expect(account.map((m) => m.id)).toEqual(["a-1", "a-2"]);
    expect(segments.asked).toEqual([
      { ids: ["q-1"] },
      { after: at(-30), until: at(0), threadId: null, limit: 50 },
    ]);
  });

  it("a message with no author is the account's in a direct chat, and nobody's in a group", async () => {
    const own = async (direct: boolean) => {
      const { quoted, account } = await turnSaid(
        storage([said("q-1", { direct })], [said("a-1", { direct })]),
        WHERE,
        [message("m-1", "q-1")],
        at(-30),
      );
      return [quoted[0]?.fromAccount, account.length];
    };
    expect(await own(true)).toEqual([true, 1]);
    expect(await own(false)).toEqual([false, 0]);
  });

  it("looks a day back at most, tells the last ones, and none it already quotes", async () => {
    const recent = Array.from({ length: 8 }, (_, i) =>
      said(`a-${i}`, { authorId: "bot-1" }),
    );
    const segments = storage([recent[7]!], recent);
    const { account } = await turnSaid(
      segments,
      WHERE,
      [message("m-1", "a-7")],
      new Date(0),
    );
    expect(account.map((m) => m.id)).toEqual([
      "a-2",
      "a-3",
      "a-4",
      "a-5",
      "a-6",
    ]);
    expect(segments.asked[1]).toMatchObject({ after: at(-24 * 60) });
  });

  it("while the chat runs it tells only what is replied to", async () => {
    const segments = storage([said("q-1")], [said("a-1")]);
    const { quoted, account } = await turnSaid(
      segments,
      WHERE,
      [message("m-1", "q-1")],
      null,
    );
    expect([quoted.length, account.length]).toEqual([1, 0]);
    expect(segments.asked).toEqual([{ ids: ["q-1"] }]);
  });

  it("a read that fails leaves the turn without it", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = {
        ...storage([], []),
        said: async () => {
          throw new Error("connection lost");
        },
      };
      expect(
        await turnSaid(failing, WHERE, [message("m-1", "q-1")], at(-30)),
      ).toEqual({ quoted: [], account: [] });
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });
});
