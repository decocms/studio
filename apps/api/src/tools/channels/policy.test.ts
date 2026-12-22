import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ChannelParticipant,
  ConnectionPolicyRecord,
  InsertedMessage,
} from "@/storage/channels";
import {
  ChannelPolicySchema,
  judgeMessage,
  personAllowed,
  type PolicyIdentity,
  type PolicyIdentitySource,
  storedPolicy,
  tidyPolicy,
} from "./policy";
import {
  gateChannelMessages,
  type PolicyGateDeps,
  personAllowedOn,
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
    author: async (m) => {
      asked.push(`author:${m.externalId}`);
      return authors[m.authorId ?? ""] ?? null;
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

  test("allows one person when not blocked and on the allowlist, whatever its scope", () => {
    const policy = tidyPolicy({
      allow: { phones: ["+15550000001"], email_domains: ["example.com"] },
      block: { phones: ["15550000002"] },
    });
    const phone = (p: string) => ({ emails: [], phones: [p] });
    expect(personAllowed(policy, phone("15550000001"))).toBe(true);
    expect(personAllowed(policy, phone("15550000003"))).toBe(false);
    expect(
      personAllowed(policy, { emails: ["ana@example.com"], phones: [] }),
    ).toBe(true);
    expect(personAllowed({ block: policy.block }, phone("15550000002"))).toBe(
      false,
    );
    expect(personAllowed(null, phone("15550000003"))).toBe(true);
    expect(personAllowed({}, { emails: [], phones: [] })).toBe(true);
  });

  test("with a block list, allows nobody it can't identify", () => {
    const policy = { block: { phones: ["15550000002"] } };
    for (const phones of [[], [""], ["123"]]) {
      expect(personAllowed(policy, { emails: [], phones })).toBe(false);
    }
    expect(personAllowed(policy, { emails: [], phones: ["15550000003"] })).toBe(
      true,
    );
    // Known in part: checked on that part.
    expect(
      personAllowed(policy, { emails: ["ana@example.com"], phones: [] }),
    ).toBe(true);
  });

  test("a Brazilian mobile is the same with and without its ninth digit, on both lists", () => {
    const who = (phone: string) => ({ emails: [], phones: [phone] });
    const with9 = "5511980000000";
    const without9 = "551180000000";
    for (const [listed, author] of [
      [with9, without9],
      [without9, with9],
      [with9, with9],
      [without9, without9],
    ] as const) {
      expect(personAllowed({ allow: { phones: [listed] } }, who(author))).toBe(
        true,
      );
      expect(personAllowed({ block: { phones: [listed] } }, who(author))).toBe(
        false,
      );
    }
  });

  test("a landline, and another country's number, match only as they are", () => {
    for (const [listed, author] of [
      // A landline (it starts with 2 to 5) is not that mobile.
      ["551130000000", "5511930000000"],
      ["5511930000000", "551130000000"],
      ["15580000000", "155980000000"],
      ["351180000000", "3511980000000"],
    ] as const) {
      expect(
        personAllowed(
          { allow: { phones: [listed] } },
          { emails: [], phones: [author] },
        ),
        `${listed} ${author}`,
      ).toBe(false);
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
      directs = [],
      externalId = "main",
      source = "whatsapp",
    }: {
      rows?: ChannelParticipant[];
      directs?: { conversationId: string; authorId: string; phone: string }[];
      externalId?: string;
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
        personRows: async (_org, _connection, ids) =>
          new Map(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, r])),
        phoneChatAuthors: async () => directs,
      },
      {
        organizationId: ORG,
        connectionId: CONNECTION,
        source,
        accounts: [{ externalId, name: "Support Bot" }],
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
    expect(await who.author(by(personId("+1 555 000 0001")))).toEqual({
      emails: ["ana@example.com"],
      phones: ["15550000001"],
    });
    expect(await who.author(by(personId("15550000003")))).toBeNull();
  });

  test("a 1:1 conversation's phone names an author with no person row", async () => {
    const who = stored([]);
    const first = by(personId("15550000001"), { conversationId: DM });
    expect(await who.author(first)).toEqual({
      emails: [],
      phones: ["15550000001"],
    });
    expect(await who.room(first, { phones: ["15550000001"] })).toBe(true);
    expect(await who.room(first, { phones: ["15550000002"] })).toBe(false);
    // Addressed to the account, so by the other person, though no author came.
    expect(await who.author({ ...first, authorId: null })).not.toBeNull();
    expect(
      await who.author({
        ...first,
        authorId: null,
        addressedConnectionId: null,
      }),
    ).toBeNull();
    // A `@lid` conversation names no phone.
    expect(
      await who.author({ ...first, conversationId: "123456789012@lid" }),
    ).toBeNull();
  });

  test("the number's own line in a 1:1 is not taken for the other person's", async () => {
    const who = stored([], { rows: [known("15550000009")] });
    expect(
      await who.author(by(personId("15550000009"), { conversationId: DM })),
    ).toEqual({ emails: [], phones: ["15550000009"] });
  });

  test("another source's numeric ids are not phones", async () => {
    const who = stored([participant("123456789")], { source: "telegram" });
    expect(await who.author(by("123456789"))).toBeNull();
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
    const allow = { phones: ["15550000001"] };
    const ana = known("15550000001");
    const own = known("5511980000000", { name: "Another Name" });
    // Where the account's id is its phone, with or without the ninth digit.
    expect(
      await stored([ana, own], { externalId: "+551180000000" }).room(
        by(ana.id),
        allow,
      ),
    ).toBe(true);
    // Otherwise: it wrote in the 1:1 conversations of two other people.
    const wroteIn = (phone: string) => ({
      conversationId: `${phone}@s.whatsapp.net`,
      authorId: own.id,
      phone: "5511980000000",
    });
    const room = (directs: ReturnType<typeof wroteIn>[]) =>
      stored([ana, own], { directs }).room(by(ana.id), allow);
    expect(await room([wroteIn("15550000001"), wroteIn("15550000002")])).toBe(
      true,
    );
    // Once is a person whose number changed; their own chat never counts.
    expect(await room([wroteIn("15550000001")])).toBe(false);
    expect(await room([wroteIn("551180000000"), wroteIn("15550000001")])).toBe(
      false,
    );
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

  const OTHER = "conn_other_example";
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
    other: ConnectionPolicyRecord | null = null,
  ) => {
    const offered: string[] = [];
    const gate: PolicyGateDeps = {
      channels: {
        connectionPolicy: async (id) =>
          id === CONNECTION || id === OTHER
            ? {
                organizationId: ORG,
                source: "whatsapp",
                externalId: id === OTHER ? "second" : ACCOUNT,
                name: null,
                virtual: false,
                policy: id === OTHER ? other : policy,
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
        personRows: async (_org, _connection, ids) =>
          new Map(
            peopleOf(group)
              .filter((p) => ids.includes(p.id))
              .map((p) => [p.id, p]),
          ),
        phoneChatAuthors: async () => [],
        conversationsWithOtherMessages: async () => new Set(),
        markOffered: async (messages) => {
          offered.push(...messages.map((m) => m.externalId));
        },
      },
      credentials: {
        get: async () => null,
        set: async () => true,
        delete: async () => true,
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
  const allowedBy = async (gate: PolicyGateDeps, batch: InsertedMessage[]) =>
    (await gateChannelMessages(gate, batch)).allowed;
  const refusals = () =>
    warned
      .map((w) => JSON.parse(w) as Record<string, unknown>)
      .filter((w) => w.event === "channels_policy_refused")
      .map((w) => w.reason);

  test("lets everything through on a connection with no policy, or none at all", async () => {
    const batch = [dm("1", "15550000001"), dm("2", "15550000002")];
    expect(await allowedBy(deps(null).gate, batch)).toEqual([0, 1]);
    expect(await allowedBy(deps({}).gate, batch)).toEqual([0, 1]);
    expect(
      await allowedBy(deps(null).gate, [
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
    expect(await allowedBy(gate, batch)).toEqual([0, 3]);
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
    expect(await allowedBy(gate, [line])).toEqual([]);
    // Marked offered: no sweep or later copy tries it again.
    expect(offered).toEqual(["1"]);
    expect(refusals()).toEqual(["unknown_author"]);
  });

  test("one nobody can name yet waits for its person, then is judged by it or refused for good", async () => {
    const allow = { phones: ["15550000001"], scope: "author" as const };
    const line = (minutesAgo: number) =>
      message({
        externalId: "1",
        conversationId: GROUP,
        authorId: personId("15550000001"),
        ts: new Date(Date.now() - minutesAgo * 60_000),
      });
    for (const policy of [{ allow }, { block: { phones: ["15550000002"] } }]) {
      const early = deps(policy);
      expect(await gateChannelMessages(early.gate, [line(1)])).toEqual({
        allowed: [],
        waiting: [0],
      });
      expect(early.offered).toEqual([]);
      // Their person arrived.
      const known = deps(policy, ["15550000001"]);
      expect(await gateChannelMessages(known.gate, [line(2)])).toEqual({
        allowed: [0],
        waiting: [],
      });
      // It never did.
      const late = deps(policy);
      expect(await gateChannelMessages(late.gate, [line(16)])).toEqual({
        allowed: [],
        waiting: [],
      });
      expect(late.offered).toEqual(["1"]);
    }
    // One known and refused doesn't wait.
    const refused = deps({ allow }, ["15550000003"]);
    const other = { ...line(1), authorId: personId("15550000003") };
    expect(await gateChannelMessages(refused.gate, [other])).toEqual({
      allowed: [],
      waiting: [],
    });
    expect(refused.offered).toEqual(["1"]);
  });

  test("a message addressed to another connection's account passes both policies", async () => {
    const block = { block: { phones: ["15550000002"] } };
    const batch = [
      { ...dm("1", "15550000001"), addressedConnectionId: OTHER },
      { ...dm("2", "15550000002"), addressedConnectionId: OTHER },
      // Not the other's: only the policy of the one holding it.
      dm("3", "15550000002"),
    ];
    const other = deps(null, [], block);
    expect(await allowedBy(other.gate, batch)).toEqual([0, 2]);
    expect(other.offered).toEqual(["2"]);
    const holding = deps(block, [], {});
    expect(await allowedBy(holding.gate, batch)).toEqual([0]);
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
    expect(await allowedBy(gate, batch)).toEqual([0]);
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
    expect(await allowedBy(room.gate, [line])).toEqual([]);
    expect(room.offered).toEqual(["1"]);
    const author = deps(
      { allow: { phones: ["15550000001"], scope: "author" } },
      ["15550000001", "15550000003"],
    );
    expect(await allowedBy(author.gate, [line])).toEqual([0]);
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

  test("says whether one person may be answered, for a step before any offer", async () => {
    const { gate } = deps({
      allow: { phones: ["15550000001"] },
      block: { emails: ["someone@example.org"] },
    });
    expect(
      await personAllowedOn(gate, CONNECTION, { phone: "+1 555 000 0001" }),
    ).toBe(true);
    expect(
      await personAllowedOn(gate, CONNECTION, { phone: "15550000003" }),
    ).toBe(false);
    expect(
      await personAllowedOn(gate, CONNECTION, {
        phone: "15550000001",
        email: "someone@example.org",
      }),
    ).toBe(false);
    expect(await personAllowedOn(deps(null).gate, CONNECTION, {})).toBe(true);
    const blocking = deps({ block: { phones: ["15550000002"] } }).gate;
    expect(await personAllowedOn(blocking, CONNECTION, {})).toBe(false);
  });
});
