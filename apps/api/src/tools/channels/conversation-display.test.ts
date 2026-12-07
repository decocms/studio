import { describe, expect, test } from "bun:test";
import {
  conversationDisplay,
  type DisplayTarget,
  displaysOf,
  isOwnAccount,
  joinNames,
  needsDisplay,
  ownAuthors,
  type Participant,
  phoneOf,
} from "./conversation-display";

const person = (
  id: string,
  name: string | null,
  over: Partial<Participant> = {},
): Participant => ({
  id,
  name,
  email: null,
  phone: null,
  avatarPath: null,
  messages: 1,
  lastMessageId: `${id}-last`,
  ...over,
});

const ME = person("users/100", "Me Example", {
  email: "me@example.com",
  avatarPath: "channels/avatars/gchat/users~2F100",
});
const ANA = person("users/200", "Ana Example", {
  avatarPath: "channels/avatars/gchat/users~2F200",
  lastMessageId: "spaces/dm-1/messages/ana-9",
  messages: 5,
});
const BRUNO = person("users/300", "Bruno Example", { messages: 4 });
const CARLA = person("users/400", "Carla Example", { messages: 3 });
const DANI = person("users/500", "Dani Example", { messages: 2 });
const EDU = person("users/600", "Edu Example", { messages: 1 });

const GCHAT = { externalId: "100", name: "Me Example" };

describe("the connection's own account", () => {
  test("is the author its id names: users/<id> on gchat, a bare id, a prefixed id", () => {
    const account = { externalId: "100", name: null };
    expect(isOwnAccount(account, person("users/100", null))).toBe(true);
    expect(isOwnAccount(account, person("100", null))).toBe(true);
    expect(isOwnAccount(account, person("T1:100", null))).toBe(true);
    expect(isOwnAccount(account, person("users/1000", null))).toBe(false);
    expect(isOwnAccount(account, person("users/200", null))).toBe(false);
  });

  test("is the author with its email or its name", () => {
    expect(
      isOwnAccount(
        { externalId: "me@example.com", name: null },
        person("u-1", null, { email: "Me@Example.com" }),
      ),
    ).toBe(true);
    expect(
      isOwnAccount(
        { externalId: "n_1", name: " Support Bot " },
        person("u-1", "support bot"),
      ),
    ).toBe(true);
    expect(
      isOwnAccount({ externalId: "n_1", name: null }, person("u-1", null)),
    ).toBe(false);
  });

  test("failing those, is the one author in more of its DMs than anyone", () => {
    const bot = person("bot", "Bot");
    const account = { externalId: "n_1", name: "Renamed in Studio" };
    expect(ownAuthors(account, [[bot, ANA], [bot, BRUNO], [CARLA]])).toEqual(
      new Set(["bot"]),
    );
    // One DM, or a tie, says nothing about who the account is.
    expect(ownAuthors(account, [[bot, ANA]])).toEqual(new Set());
    expect(
      ownAuthors(account, [
        [bot, ANA],
        [ANA, bot],
      ]).size,
    ).toBe(0);
  });

  test("named outright wins over counting", () => {
    expect(
      ownAuthors(GCHAT, [
        [ME, ANA],
        [ANA, BRUNO],
        [ANA, CARLA],
      ]),
    ).toEqual(new Set([ME.id]));
  });
});

describe("a DM without a title", () => {
  const dm = { id: "spaces/dm-1", kind: "direct_message", title: null };

  test("is named after the other person and takes their picture", () => {
    expect(conversationDisplay(dm, [ME, ANA], new Set([ME.id]))).toEqual({
      title: "Ana Example",
      avatar: {
        path: "channels/avatars/gchat/users~2F200",
        messageId: "spaces/dm-1/messages/ana-9",
      },
    });
  });

  test("with a title equal to its id counts as untitled", () => {
    expect(
      conversationDisplay(
        { ...dm, title: "spaces/dm-1" },
        [ME, ANA],
        new Set([ME.id]),
      ).title,
    ).toBe("Ana Example");
  });

  test("keeps a real title, and still takes the other person's picture", () => {
    expect(
      conversationDisplay(
        { ...dm, title: "Ana (support)" },
        [ME, ANA],
        new Set([ME.id]),
      ),
    ).toMatchObject({
      title: "Ana (support)",
      avatar: { path: ANA.avatarPath },
    });
  });

  test("where only the other person wrote is still theirs", () => {
    expect(conversationDisplay(dm, [ANA], new Set()).title).toBe("Ana Example");
  });

  test("falls back to email, then phone", () => {
    expect(
      conversationDisplay(
        dm,
        [person("u-2", null, { email: "ana@example.com" })],
        new Set(),
      ).title,
    ).toBe("ana@example.com");
    expect(
      conversationDisplay(
        dm,
        [person("u-2", null, { phone: "55 11 0000-0000" })],
        new Set(),
      ).title,
    ).toBe("+551100000000");
  });

  test("with two people and no way to tell the account joins both, without a picture", () => {
    expect(conversationDisplay(dm, [ME, ANA], new Set())).toEqual({
      title: "Ana Example, Me Example",
      avatar: null,
    });
  });

  test("where only the account wrote keeps its id", () => {
    expect(conversationDisplay(dm, [ME], new Set([ME.id]))).toEqual({
      title: "spaces/dm-1",
      avatar: null,
    });
  });

  test("on WhatsApp is the person whose phone the chat id names, even when the account isn't known", () => {
    const wa = {
      id: "5500000000001@s.whatsapp.net",
      kind: "direct",
      title: null,
    };
    const bot = person("p-bot", "Bot", { phone: "5500000000999" });
    const pedro = person("p-1", "Pedro Example", { phone: "5500000000001" });
    expect(conversationDisplay(wa, [bot, pedro], new Set()).title).toBe(
      "Pedro Example",
    );
    // Nobody but the account wrote yet: the number it is with.
    expect(conversationDisplay(wa, [bot], new Set(["p-bot"])).title).toBe(
      "+5500000000001",
    );
  });

  test("on every source with 1:1 conversations", () => {
    for (const kind of ["im", "direct", "oneOnOne", "channel:1", "dm"]) {
      expect(
        conversationDisplay({ ...dm, kind }, [ME, ANA], new Set([ME.id])).title,
      ).toBe("Ana Example");
    }
  });
});

describe("a group without a title", () => {
  const group = { id: "g-1", kind: "group", title: null };

  test("joins up to three names, most active first, and counts the rest", () => {
    expect(
      conversationDisplay(
        group,
        [EDU, ME, CARLA, ANA, DANI, BRUNO],
        new Set([ME.id]),
      ),
    ).toEqual({
      title: "Ana Example, Bruno Example, Carla Example +2",
      avatar: null,
    });
  });

  test("with fewer people names them all", () => {
    expect(joinNames([BRUNO, ANA])).toBe("Ana Example, Bruno Example");
    expect(joinNames([])).toBeNull();
  });

  test("with nobody known keeps its id", () => {
    expect(conversationDisplay(group, [], new Set()).title).toBe("g-1");
  });

  test("with a title keeps it and takes no picture", () => {
    expect(
      conversationDisplay(
        { ...group, title: "Launch" },
        [ME, ANA],
        new Set([ME.id]),
      ),
    ).toEqual({ title: "Launch", avatar: null });
  });
});

test("only DMs and untitled conversations are looked into", () => {
  expect(needsDisplay({ id: "s", kind: "space", title: "Design" })).toBe(false);
  expect(needsDisplay({ id: "s", kind: "space", title: "" })).toBe(true);
  expect(needsDisplay({ id: "s", kind: "space", title: "s" })).toBe(true);
  expect(needsDisplay({ id: "d", kind: "im", title: "Ana" })).toBe(true);
});

test("phoneOf reads a WhatsApp direct's number, nothing else", () => {
  expect(phoneOf("5500000000001@s.whatsapp.net")).toBe("5500000000001");
  expect(phoneOf("217196546494695@lid")).toBeNull();
  expect(phoneOf("120363000000000000@g.us")).toBeNull();
});

describe("displaysOf", () => {
  const page: DisplayTarget[] = [
    {
      connectionId: "chan_1",
      id: "spaces/space",
      kind: "space",
      title: "Design",
    },
    {
      connectionId: "chan_1",
      id: "spaces/dm-1",
      kind: "direct_message",
      title: null,
    },
    {
      connectionId: "chan_1",
      id: "spaces/dm-2",
      kind: "direct_message",
      title: null,
    },
  ];
  const people: Record<string, Participant[]> = {
    "chan_1\u0000spaces/dm-1": [ME, ANA],
    "chan_1\u0000spaces/dm-2": [BRUNO, ME],
  };

  test("names each DM after its other person, in the page's order", async () => {
    const asked: unknown[] = [];
    const storage = {
      conversationParticipants: async (
        _org: string,
        conversations: { connectionId: string; conversationId: string }[],
      ) => {
        asked.push(conversations);
        return new Map(
          conversations.map((c) => [
            `${c.connectionId}\u0000${c.conversationId}`,
            people[`${c.connectionId}\u0000${c.conversationId}`] ?? [],
          ]),
        );
      },
      connectionAccounts: async () =>
        new Map([["chan_1", { externalId: "100", name: null }]]),
    };
    const shown = await displaysOf(storage, "org_1", page);
    expect(shown.map((d) => d.title)).toEqual([
      "Design",
      "Ana Example",
      "Bruno Example",
    ]);
    expect(shown[1]?.avatar?.path).toBe("channels/avatars/gchat/users~2F200");
    // The titled space isn't looked into.
    expect(asked).toEqual([
      [
        { connectionId: "chan_1", conversationId: "spaces/dm-1" },
        { connectionId: "chan_1", conversationId: "spaces/dm-2" },
      ],
    ]);
  });

  test("asks nothing when every conversation has a title", async () => {
    const storage = {
      conversationParticipants: async () => {
        throw new Error("not asked");
      },
      connectionAccounts: async () => {
        throw new Error("not asked");
      },
    };
    const [space] = page;
    expect(await displaysOf(storage, "org_1", space ? [space] : [])).toEqual([
      { title: "Design", avatar: null },
    ]);
  });
});
