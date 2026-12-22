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
  const channels = (people: ChannelParticipant[]) => ({
    conversationParticipants: async (
      _org: string,
      conversations: { connectionId: string; conversationId: string }[],
    ) =>
      new Map(
        conversations.map((c) => [
          `${c.connectionId}\u0000${c.conversationId}`,
          people,
        ]),
      ),
  });
  const connection = (source: string) => ({
    organizationId: ORG,
    id: CONNECTION,
    source,
    externalId: ACCOUNT,
    name: "Support Bot",
  });

  test("a WhatsApp author by the phone in their id and the email stored for them", async () => {
    const who = storedIdentity(
      channels([
        participant("15550000001@s.whatsapp.net", {
          email: "ana@example.com",
        }),
        participant("abc@lid", { phone: "+1 555 000 0003" }),
      ]),
      connection("whatsapp"),
    );
    expect(
      await who.author(
        message({ externalId: "1", authorId: "15550000001@s.whatsapp.net" }),
      ),
    ).toEqual({ emails: ["ana@example.com"], phones: ["15550000001"] });
    expect(
      await who.author(message({ externalId: "2", authorId: "abc@lid" })),
    ).toEqual({ emails: [], phones: ["15550000003"] });
    expect(
      await who.author(message({ externalId: "3", authorId: "other@lid" })),
    ).toBeNull();
  });

  test("another source's numeric ids are not phones", async () => {
    const who = storedIdentity(
      channels([participant("123456789")]),
      connection("telegram"),
    );
    expect(
      await who.author(message({ externalId: "1", authorId: "123456789" })),
    ).toBeNull();
  });

  test("the room is everyone who wrote there but the account itself; one nobody can name leaves it unchecked", async () => {
    const allow = { phones: ["15550000001", "15550000002"] };
    const own = participant(`${ACCOUNT}@s.whatsapp.net`);
    const ana = participant("15550000001@s.whatsapp.net");
    const bia = participant("15550000002@s.whatsapp.net");
    const cid = participant("15550000003@s.whatsapp.net");
    const lid = participant("xyz@lid");
    const room = (people: ChannelParticipant[]) =>
      storedIdentity(channels(people), connection("whatsapp")).room(
        message({ externalId: "1" }),
        allow,
      );
    expect(await room([own, ana, bia])).toBe(true);
    expect(await room([own, ana, cid])).toBe(false);
    expect(await room([own, ana, lid])).toBeNull();
    // Nobody but the author, who matches.
    expect(await room([own])).toBe(true);
    // The account's lines under an id that names no phone, by its name.
    const lidOwn = participant("own@lid", { name: "support bot" });
    expect(await room([own, lidOwn, ana])).toBe(true);
  });

  test("in room scope the message's own author must match, whatever they call themselves", async () => {
    const ana = participant("15550000001@s.whatsapp.net");
    const posing = participant("15550000003@s.whatsapp.net", {
      name: "Support Bot",
    });
    const room = (authorId: string | null) =>
      storedIdentity(channels([ana, posing]), connection("whatsapp")).room(
        message({ externalId: "1", authorId }),
        { phones: ["15550000001"] },
      );
    expect(await room(ana.id)).toBe(true);
    expect(await room(posing.id)).toBe(false);
    expect(await room(null)).toBeNull();
    // One no longer among the newest messages is still asked for.
    expect(await room("15550000004@s.whatsapp.net")).toBe(false);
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
  /** Who wrote in each conversation: a DM's person and the account; the group's as given. */
  const peopleOf = (conversationId: string, group: string[]) =>
    (conversationId === GROUP
      ? [...group, ACCOUNT]
      : [conversationId.split("@")[0] ?? "", ACCOUNT]
    ).map(
      (phone): ChannelParticipant => ({
        id: jid(phone),
        name: null,
        email: null,
        phone: null,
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
              peopleOf(c.conversationId, group),
            ]),
          ),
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
      authorId: jid(phone),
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
      dm("4", ACCOUNT),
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
    const line = message({ externalId: "1", authorId: "unknown@lid" });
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
      authorId: jid("15550000001"),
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
