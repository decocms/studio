import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ChannelParticipant,
  ConnectionPolicyRecord,
  InsertedMessage,
} from "@/storage/channels";
import {
  type ChannelPolicy,
  ChannelPolicySchema,
  isListed,
  judgeMessage,
  type PolicyIdentity,
  type PolicyIdentitySource,
  storedPolicy,
  tidyPolicy,
} from "./policy";
import {
  gateChannelMessages,
  type PolicyGateDeps,
  storedIdentity,
} from "./policy-gate";

const CONNECTION = "conn_example";
const ORG = "org_example";
const ACCOUNT = "15550000000";

/** An author id as the WhatsApp worker sends it: its own, no phone in it. */
const personId = (phone: string) =>
  `00000000-0000-4000-8000-${phone.replace(/\D/g, "").padStart(12, "0")}`;

const message = (
  over: Partial<InsertedMessage> & { externalId: string },
): InsertedMessage => ({
  connectionId: CONNECTION,
  conversationId: "group_example@g.us",
  ts: new Date(0),
  threadId: null,
  authorId: "15550000001@s.whatsapp.net",
  authorName: null,
  kind: null,
  text: "hi",
  replyTo: null,
  mentions: [],
  addressedConnectionId: CONNECTION,
  ...over,
});

/** An identity source that names each author and answers the room as given. */
const source = (
  authors: Record<string, PolicyIdentity | null>,
  room: boolean | null = true,
): PolicyIdentitySource & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    author: async (m, list) => {
      asked.push(`author:${m.externalId}`);
      const who = authors[m.authorId ?? ""];
      return who ? isListed(list, who) : null;
    },
    room: async (m) => {
      asked.push(`room:${m.externalId}`);
      return room;
    },
  };
};

describe("a policy", () => {
  test("is stored normalized, without repeats, and without what is off", () => {
    const parsed = ChannelPolicySchema.parse({
      allow: {
        email_domains: ["Example.COM", "@example.com"],
        phones: ["+1 (555) 000-0000", "15550000000"],
        scope: "room",
      },
      addressed_only: false,
      block: { emails: ["Someone@Example.org"], phones: [] },
      welcome_message: "  Hi!  ",
    });
    expect(tidyPolicy(parsed)).toEqual({
      allow: { email_domains: ["example.com"], phones: ["15550000000"] },
      block: { emails: ["someone@example.org"] },
      welcome_message: "Hi!",
    });
    expect(tidyPolicy({ allow: {}, block: {} })).toEqual({});
    // A non-default scope chosen before any list is kept.
    expect(tidyPolicy({ allow: { scope: "author" } })).toEqual({
      allow: { scope: "author" },
    });
  });

  test("refuses what isn't a domain, a phone with its country code, or an email", () => {
    for (const bad of [
      { allow: { email_domains: ["not a domain"] } },
      { allow: { phones: ["12345"] } },
      { block: { emails: ["nobody"] } },
      { allow: { scope: "anyone" } },
      { welcome_message: "" },
      { unknown: true },
    ]) {
      expect(
        ChannelPolicySchema.safeParse(bad).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  test("as stored: null when never set, and a malformed one throws", () => {
    expect(storedPolicy(null)).toBeNull();
    expect(storedPolicy({})).toEqual({});
    expect(() => storedPolicy({ allow: "everyone" })).toThrow("malformed");
  });

  /** The verdict on a message `who` wrote. */
  const verdictOn = (policy: ChannelPolicy, who: PolicyIdentity) =>
    judgeMessage(
      policy,
      message({ externalId: "1", authorId: "someone" }),
      source({ someone: who }),
    );

  test("with a block list, allows nobody it can't identify", async () => {
    const policy = { block: { phones: ["15550000002"] } };
    for (const phones of [[], [""], ["123"]]) {
      expect(await verdictOn(policy, { emails: [], phones })).toBe(
        "unknown_author",
      );
    }
    // Known in part: checked on that part.
    const ana = { emails: ["ana@example.com"], phones: [] };
    expect(await verdictOn(policy, ana)).toBe("allowed");
    expect(await verdictOn({ block: { emails: ana.emails } }, ana)).toBe(
      "blocked",
    );
  });

  test("a Brazilian mobile is the same with and without its ninth digit, on both lists", async () => {
    const who = (phone: string) => ({ emails: [], phones: [phone] });
    const with9 = "5511980000000";
    const without9 = "551180000000";
    for (const [listed, author] of [
      [with9, without9],
      [without9, with9],
      [with9, with9],
      [without9, without9],
    ] as const) {
      expect(
        await verdictOn(
          { allow: { phones: [listed], scope: "author" } },
          who(author),
        ),
      ).toBe("allowed");
      expect(
        await verdictOn({ block: { phones: [listed] } }, who(author)),
      ).toBe("blocked");
    }
  });

  test("a landline, and another country's number, match only as they are", async () => {
    for (const [listed, author] of [
      // A landline (it starts with 2 to 5) is not that mobile.
      ["551130000000", "5511930000000"],
      ["5511930000000", "551130000000"],
      ["15580000000", "155980000000"],
      ["351180000000", "3511980000000"],
    ] as const) {
      expect(
        await verdictOn(
          { allow: { phones: [listed], scope: "author" } },
          { emails: [], phones: [author] },
        ),
        `${listed} ${author}`,
      ).toBe("not_allowed");
    }
  });
});

describe("the verdict on a message", () => {
  const ana = "15550000001@s.whatsapp.net";
  const bia = "15550000002@s.whatsapp.net";
  const who = {
    [ana]: { emails: ["ana@example.com"], phones: ["15550000001"] },
    [bia]: { emails: [], phones: ["15550000002"] },
  };

  test("no rule allows it without a lookup", async () => {
    const s = source(who);
    expect(await judgeMessage({}, message({ externalId: "1" }), s)).toBe(
      "allowed",
    );
    expect(s.asked).toEqual([]);
  });

  test("addressed_only refuses a message not addressed to the account, before any lookup", async () => {
    const s = source(who);
    const policy = { addressed_only: true };
    expect(
      await judgeMessage(
        policy,
        message({ externalId: "1", addressedConnectionId: null }),
        s,
      ),
    ).toBe("not_addressed");
    // A hand-over is a DM to the account.
    expect(
      await judgeMessage(
        policy,
        message({
          externalId: "2",
          addressedConnectionId: null,
          handedOver: true,
        }),
        s,
      ),
    ).toBe("allowed");
    expect(s.asked).toEqual([]);
  });

  test("addressed_only takes what someone writes in a 1:1 conversation as addressed", async () => {
    const policy = { addressed_only: true };
    const hubCopy = message({ externalId: "1", addressedConnectionId: null });
    expect(await judgeMessage(policy, hubCopy, source(who), true)).toBe(
      "allowed",
    );
    // The account's own sends can come without an author.
    expect(
      await judgeMessage(
        policy,
        { ...hubCopy, authorId: null },
        source(who),
        true,
      ),
    ).toBe("not_addressed");
  });

  test("author scope: only the author must match; one nobody can name is unchecked", async () => {
    const policy = tidyPolicy({
      allow: { email_domains: ["example.com"], scope: "author" },
      addressed_only: true,
    });
    const s = source(who);
    expect(
      await judgeMessage(
        policy,
        message({ externalId: "1", authorId: ana }),
        s,
      ),
    ).toBe("allowed");
    expect(
      await judgeMessage(
        policy,
        message({ externalId: "2", authorId: bia }),
        s,
      ),
    ).toBe("not_allowed");
    expect(
      await judgeMessage(
        policy,
        message({ externalId: "3", authorId: "unknown@lid" }),
        s,
      ),
    ).toBe("unchecked");
    expect(s.asked.some((a) => a.startsWith("room:"))).toBe(false);
  });

  test("room scope (the default) asks about the room, and fails closed", async () => {
    const policy = tidyPolicy({ allow: { phones: ["15550000001"] } });
    for (const [room, verdict] of [
      [true, "allowed"],
      [false, "not_allowed"],
      [null, "unchecked"],
    ] as const) {
      expect(
        await judgeMessage(
          policy,
          message({ externalId: "1" }),
          source(who, room),
        ),
      ).toBe(verdict);
    }
  });

  test("the block list wins over the allowlist; an author nobody can name is refused", async () => {
    const policy = tidyPolicy({
      allow: { phones: ["15550000002"], scope: "author" },
      block: { phones: ["15550000002"] },
    });
    expect(
      await judgeMessage(
        policy,
        message({ externalId: "1", authorId: bia }),
        source(who),
      ),
    ).toBe("blocked");
    expect(
      await judgeMessage(
        { block: { phones: ["15550000002"] } },
        message({ externalId: "2", authorId: "unknown@lid" }),
        source(who),
      ),
    ).toBe("unknown_author");
  });
});

describe("who people are, from what Studio stored", () => {
  const participant = (
    id: string,
    over: Partial<ChannelParticipant> = {},
  ): ChannelParticipant => ({
    id,
    name: null,
    email: null,
    phone: null,
    avatarPath: null,
    messages: 1,
    lastMessageId: "1",
    ...over,
  });
  /** What Studio stored: a room's people, person rows, and who wrote in the
   *  connection's 1:1 conversations. */
  const stored = (
    people: ChannelParticipant[],
    {
      rows = people,
      own = [],
      source = "whatsapp",
    }: {
      rows?: ChannelParticipant[];
      /** Author ids of the number's own messages. */
      own?: string[];
      source?: string;
    } = {},
  ) =>
    storedIdentity(
      {
        conversationParticipants: async (_org, conversations) =>
          new Map(
            conversations.map((c) => [
              `${c.connectionId}\u0000${c.conversationId}`,
              people,
            ]),
          ),
        personRow: async (_org, _connection, id) =>
          rows.find((r) => r.id === id),
        ownNumberAuthors: async () => new Set(own),
      },
      {
        organizationId: ORG,
        id: CONNECTION,
        source,
        externalId: "main",
        name: "Support Bot",
      },
    );
  const DM = "15550000001@s.whatsapp.net";
  const known = (phone: string, over: Partial<ChannelParticipant> = {}) =>
    participant(personId(phone), { phone, ...over });
  const by = (authorId: string | null, over: Partial<InsertedMessage> = {}) =>
    message({ externalId: "1", authorId, ...over });

  test("a WhatsApp author by the phone and email stored for them", async () => {
    const who = stored([], {
      // Not among the room's newest messages: their row is read by id.
      rows: [known("+1 555 000 0001", { email: "ana@example.com" })],
    });
    const ana = by(personId("+1 555 000 0001"));
    const phones = ["15550000001"];
    expect(await who.author(ana, { emails: ["ana@example.com"] })).toBe(true);
    expect(await who.author(ana, { phones })).toBe(true);
    expect(await who.author(ana, { phones: ["15550000002"] })).toBe(false);
    const nobody = by(personId("15550000003"));
    expect(await who.author(nobody, { phones })).toBeNull();
  });

  test("a 1:1 conversation's phone names an author with no person row", async () => {
    const who = stored([]);
    const first = by(personId("15550000001"), { conversationId: DM });
    const phones = ["15550000001"];
    expect(await who.author(first, { phones })).toBe(true);
    expect(await who.room(first, { phones })).toBe(true);
    expect(await who.room(first, { phones: ["15550000002"] })).toBe(false);
    // A `@lid` conversation names no phone.
    const lid = { ...first, conversationId: "123456789012@lid" };
    expect(await who.author(lid, { phones })).toBeNull();
  });

  test("the number's own line in a 1:1 is not taken for the other person's", async () => {
    const who = stored([], { rows: [known("15550000009")] });
    const own = by(personId("15550000009"), { conversationId: DM });
    expect(await who.author(own, { phones: ["15550000009"] })).toBe(true);
    expect(await who.author(own, { phones: ["15550000001"] })).toBe(false);
  });

  test("another source's numeric ids are not phones", async () => {
    const who = stored([participant("123456789")], { source: "telegram" });
    const phones = ["123456789"];
    expect(await who.author(by("123456789"), { phones })).toBeNull();
  });

  test("the room is everyone who wrote there; one nobody can name leaves it unchecked", async () => {
    const allow = { phones: ["15550000001", "15550000002"] };
    const ana = known("15550000001");
    const room = (...others: ChannelParticipant[]) =>
      stored([ana, ...others]).room(by(ana.id), allow);
    expect(await room()).toBe(true);
    expect(await room(known("15550000002"))).toBe(true);
    expect(await room(known("15550000003"))).toBe(false);
    expect(await room(participant(personId("15550000004")))).toBeNull();
    // The account's lines, by its name.
    expect(await room(participant("own", { name: "support bot" }))).toBe(true);
  });

  test("the number's own replies don't count in the room, whatever their name", async () => {
    const ana = known("15550000001");
    const bot = known("15550000009", { name: "Another Name" });
    const room = (own: string[]) =>
      stored([ana, bot], { own }).room(by(ana.id), {
        phones: ["15550000001"],
      });
    expect(await room([bot.id])).toBe(true);
    expect(await room([])).toBe(false);
  });

  test("in room scope the message's own author must match, whatever they call themselves", async () => {
    const ana = known("15550000001");
    const posing = known("15550000003", { name: "Support Bot" });
    const room = (authorId: string | null) =>
      stored([ana, posing]).room(by(authorId), { phones: ["15550000001"] });
    expect(await room(ana.id)).toBe(true);
    expect(await room(posing.id)).toBe(false);
    expect(await room(null)).toBeNull();
  });
});

describe("the gate", () => {
  let warned: string[] = [];
  let restore = () => {};
  beforeEach(() => {
    warned = [];
    const spy = spyOn(console, "warn").mockImplementation((...args) => {
      warned.push(String(args[0]));
    });
    restore = () => spy.mockRestore();
  });
  afterEach(() => restore());

  const GROUP = "group_example@g.us";
  const jid = (phone: string) => `${phone}@s.whatsapp.net`;
  /** The group's people, whose person rows are stored; a DM's has none. */
  const peopleOf = (group: string[]) =>
    group.map(
      (phone): ChannelParticipant => ({
        id: personId(phone),
        name: null,
        email: null,
        phone,
        avatarPath: null,
        messages: 1,
        lastMessageId: "1",
      }),
    );
  const deps = (
    policy: ConnectionPolicyRecord | null,
    group: string[] = [],
  ) => {
    const offered: string[] = [];
    const gate: PolicyGateDeps = {
      channels: {
        connectionPolicy: async (id) =>
          id === CONNECTION
            ? {
                organizationId: ORG,
                source: "whatsapp",
                externalId: ACCOUNT,
                name: null,
                virtual: false,
                policy,
              }
            : null,
        holdsConversation: async () => true,
        conversationKinds: async (_org, _connection, ids) =>
          new Map(ids.map((id) => [id, id === GROUP ? "group" : "direct"])),
        conversationParticipants: async (_org, conversations) =>
          new Map(
            conversations.map((c) => [
              `${c.connectionId}\u0000${c.conversationId}`,
              peopleOf(group),
            ]),
          ),
        personRow: async (_org, _connection, id) =>
          peopleOf(group).find((p) => p.id === id),
        ownNumberAuthors: async () => new Set(),
        conversationsWithOtherMessages: async () => new Set(),
        markOffered: async (messages) => {
          offered.push(...messages.map((m) => m.externalId));
        },
      },
    };
    return { gate, offered };
  };
  const dm = (id: string, phone: string) =>
    message({
      externalId: id,
      conversationId: jid(phone),
      authorId: personId(phone),
    });
  const refusals = () =>
    warned
      .map((w) => JSON.parse(w) as Record<string, unknown>)
      .filter((w) => w.event === "channels_policy_refused")
      .map((w) => w.reason);

  test("lets everything through on a connection with no policy, or none at all", async () => {
    const batch = [dm("1", "15550000001"), dm("2", "15550000002")];
    expect(await gateChannelMessages(deps(null).gate, batch)).toEqual([0, 1]);
    expect(await gateChannelMessages(deps({}).gate, batch)).toEqual([0, 1]);
    expect(
      await gateChannelMessages(deps(null).gate, [
        { ...dm("3", "15550000001"), connectionId: "gone_example" },
      ]),
    ).toEqual([0]);
  });

  test("keeps a DM from a blocked or unlisted number from the offer, and marks it offered", async () => {
    const { gate, offered } = deps({
      allow: { phones: ["15550000001", "15550000002"] },
      block: { phones: ["15550000002"] },
    });
    const batch = [
      dm("1", "15550000001"),
      dm("2", "15550000002"),
      dm("3", "15550000003"),
      // The account's own line passes as it is.
      { ...dm("4", "15550000003"), authorId: jid(ACCOUNT) },
      // A deleted or withheld hand-over is judged like any other.
      { ...dm("5", "15550000002"), handedOver: true, gone: true },
    ];
    expect(await gateChannelMessages(gate, batch)).toEqual([0, 3]);
    expect(offered).toEqual(["2", "3", "5"]);
    // Logged by reason, never by who.
    expect(refusals()).toEqual(["blocked", "not_allowed", "blocked"]);
  });

  test("with a block list, an author nobody can name is refused for good", async () => {
    const { gate, offered } = deps({ block: { phones: ["15550000002"] } });
    const line = message({
      externalId: "1",
      authorId: personId("15550000003"),
    });
    expect(await gateChannelMessages(gate, [line])).toEqual([]);
    // Marked offered: no sweep or later copy tries it again.
    expect(offered).toEqual(["1"]);
    expect(refusals()).toEqual(["unknown_author"]);
  });

  test("addressed_only lets a 1:1 message through without the mark, and not a group's", async () => {
    const { gate, offered } = deps({ addressed_only: true });
    const batch = [
      { ...dm("1", "15550000001"), addressedConnectionId: null },
      message({
        externalId: "2",
        conversationId: GROUP,
        addressedConnectionId: null,
      }),
    ];
    expect(await gateChannelMessages(gate, batch)).toEqual([0]);
    expect(offered).toEqual(["2"]);
  });

  test("in a group, room scope needs everyone to match, author scope only the author", async () => {
    const line = message({
      externalId: "1",
      conversationId: GROUP,
      authorId: personId("15550000001"),
    });
    const room = deps({ allow: { phones: ["15550000001"] } }, [
      "15550000001",
      "15550000003",
    ]);
    expect(await gateChannelMessages(room.gate, [line])).toEqual([]);
    expect(room.offered).toEqual(["1"]);
    const author = deps(
      { allow: { phones: ["15550000001"], scope: "author" } },
      ["15550000001", "15550000003"],
    );
    expect(await gateChannelMessages(author.gate, [line])).toEqual([0]);
    expect(author.offered).toEqual([]);
  });

  test("a stored policy that doesn't parse throws: the batch waits unoffered", async () => {
    // The schema keeps any text; a phone too short is not one.
    const { gate, offered } = deps({ allow: { phones: ["123"] } });
    await expect(
      gateChannelMessages(gate, [dm("1", "15550000001")]),
    ).rejects.toThrow("malformed");
    expect(offered).toEqual([]);
  });
});
