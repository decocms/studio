import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import {
  type ChannelEvent,
  ChannelsStorage,
  MAX_LABEL_RULES,
} from "./channels";

/**
 * Label rules: which conversations a rule labels and shares, on ingestion and
 * over the ones already stored, and that what it grants is only its own.
 */

const ORG = "org_123";
const OTHER_ORG = "org_456";

describe("channel label rules", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let n = 0;
  let acme: string;
  let globex: string;

  /** Believe who a connection says takes part, whatever that opens. */
  const trust = async (connectionId: string, org = ORG) => {
    const set = (confirmed?: string) =>
      channels.trustParticipants(org, connectionId, {
        trusted: true,
        userId: "user_1",
        confirmed,
      });
    const asked = await set();
    if ("toShare" in asked) await set(asked.toShare.confirm);
  };

  // A source of its own: a conversation id never moves between tests.
  const connect = async (
    org = ORG,
    source = `source-${++n}`,
    trusted = true,
  ) => {
    const created = await channels.createConnection({
      organizationId: org,
      source,
      externalId: `+5500000300${++n}`,
    });
    if (!created) throw new Error("connection not created");
    if (trusted) await trust(created.connection.id, org);
    return created.connection.id;
  };

  const labelValue = async (value: string, org = ORG) => {
    const { value: created } = await channels.createLabel(org, {
      key: "client",
      value,
    });
    if (!created) throw new Error("label not created");
    return created.id;
  };

  const meeting = (
    id: string,
    emails?: (string | null)[],
    extra: Record<string, unknown> = {},
  ): ChannelEvent => ({
    type: "conversation.upsert",
    conversation: {
      id,
      kind: "group",
      ...(emails ? { participants: emails.map((email) => ({ email })) } : {}),
      ...extra,
    },
  });

  const message = (conversationId: string): ChannelEvent => ({
    type: "message.upsert",
    message: {
      id: "m-1",
      conversation_id: conversationId,
      ts: new Date("2026-11-02T10:00:00Z"),
      text: "hello",
    },
  });

  const rule = async (
    connectionId: string,
    value: string,
    labelValueId: string,
    kind: "email_domain" | "email" = "email_domain",
    id?: string,
  ) => {
    // Agrees to whatever it opens, again when that changes meanwhile.
    for (let confirmed: string | undefined; ; ) {
      const saved = await channels.saveLabelRule(
        ORG,
        connectionId,
        { id, kind, value, labelValueId },
        confirmed,
      );
      if (!saved || typeof saved === "string")
        throw new Error(`rule: ${saved}`);
      if ("id" in saved) return saved.id;
      confirmed = saved.toShare.confirm;
    }
  };

  /** What a share key for this label value reads of a connection. */
  const readBy = async (labelValueId: string, connectionId: string) =>
    (
      await channels.listConversations(
        ORG,
        { connectionId, limit: 100 },
        { labelValueIds: [labelValueId] },
      )
    ).conversations
      .map((c) => c.id)
      .sort();

  const stateOf = async (connectionId: string, id: string) => {
    const { conversations } = await channels.listConversations(ORG, {
      connectionId,
      conversationId: id,
      limit: 1,
    });
    const c = conversations[0];
    if (!c) return null;
    return [
      c.visibility,
      c.external_by_rule,
      ...c.labels.map((l) => `${l.value} (${l.source})`),
    ];
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    acme = await labelValue("acme");
    globex = await labelValue("globex");
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("matches the exact domain, whatever its case, and nothing like it", async () => {
    const at = await connect();
    await rule(at, "acme.com", acme);
    await channels.ingest(ORG, at, [
      meeting("exact", ["host@studio.example", "Ana@ACME.com"]),
      meeting("prefixed", ["ana@evil-acme.com"]),
      meeting("suffixed", ["ana@acme.com.evil.com"]),
      meeting("subdomain", ["ana@mail.acme.com"]),
      meeting("in-the-local-part", ["acme.com@evil.com"]),
      meeting("two-ats", ["ana@evil.com@acme.com", "ana@acme.com@evil.com"]),
      meeting("wildcard", ["ana@acme_com", "%@%"]),
      meeting("unusable", [null, "", "acme.com", "@acme.com"]),
      meeting("nobody", []),
      meeting("unsaid"),
    ]);
    expect(await readBy(acme, at)).toEqual(["exact"]);
    expect(await stateOf(at, "exact")).toEqual([
      "external",
      true,
      "acme (rule)",
    ]);
    for (const id of ["prefixed", "suffixed", "subdomain", "unsaid"]) {
      expect(await stateOf(at, id)).toEqual(["internal", false]);
    }
  });

  it("matches one email alone", async () => {
    const at = await connect();
    await rule(at, "ana@acme.com", acme, "email");
    await channels.ingest(ORG, at, [
      meeting("hers", ["ANA@acme.com"]),
      meeting("colleague", ["mariana@acme.com"]),
    ]);
    expect(await readBy(acme, at)).toEqual(["hers"]);
  });

  it("follows the participants the source reports", async () => {
    const at = await connect();
    await rule(at, "acme.com", acme);
    await channels.ingest(ORG, at, [meeting("c"), message("c")]);
    expect(await readBy(acme, at)).toEqual([]);
    await channels.ingest(ORG, at, [meeting("c", ["ana@acme.com"])]);
    expect(await readBy(acme, at)).toEqual(["c"]);
    // An event that says nothing of them, before or after one that does.
    await channels.ingest(ORG, at, [meeting("c"), message("c")]);
    expect(await readBy(acme, at)).toEqual(["c"]);
    await channels.ingest(ORG, at, [
      meeting("c", ["bob@globex.com"]),
      meeting("c"),
    ]);
    expect(await stateOf(at, "c")).toEqual(["internal", false]);
  });

  it("creating, changing and deleting a rule reaches stored conversations", async () => {
    const at = await connect();
    await channels.ingest(ORG, at, [
      meeting("a", ["ana@acme.com"]),
      meeting("g", ["bob@globex.com"]),
    ]);
    const id = await rule(at, "acme.com", acme);
    expect(await readBy(acme, at)).toEqual(["a"]);
    await rule(at, "ana@acme.com", acme, "email", id);
    expect(await readBy(acme, at)).toEqual(["a"]);
    await rule(at, "globex.com", acme, "email_domain", id);
    expect(await readBy(acme, at)).toEqual(["g"]);
    expect(await stateOf(at, "a")).toEqual(["internal", false]);
    await rule(at, "globex.com", globex, "email_domain", id);
    expect(await readBy(acme, at)).toEqual([]);
    expect(await readBy(globex, at)).toEqual(["g"]);
    expect(await channels.deleteLabelRule(ORG, at, id)).toBe(true);
    expect(await readBy(globex, at)).toEqual([]);
    expect(await stateOf(at, "g")).toEqual(["internal", false]);
    expect(await channels.deleteLabelRule(ORG, at, id)).toBe(false);
  });

  it("shares a conversation two rules match with both, until each goes", async () => {
    const at = await connect();
    const one = await rule(at, "acme.com", acme);
    await rule(at, "globex.com", globex);
    await rule(at, "ana@acme.com", acme, "email");
    await channels.ingest(ORG, at, [
      meeting("both", ["ana@acme.com", "bob@globex.com"]),
    ]);
    expect(await readBy(acme, at)).toEqual(["both"]);
    expect(await readBy(globex, at)).toEqual(["both"]);
    // Another rule still gives the same label.
    await channels.deleteLabelRule(ORG, at, one);
    expect(await readBy(acme, at)).toEqual(["both"]);
    expect(await stateOf(at, "both")).toEqual([
      "external",
      true,
      "acme (rule)",
      "globex (rule)",
    ]);
  });

  it("never removes a label or a visibility a person set", async () => {
    const at = await connect();
    await channels.ingest(ORG, at, [
      meeting("labeled", ["ana@acme.com"]),
      meeting("shared", ["ana@acme.com"]),
      meeting("hidden", ["ana@acme.com"]),
    ]);
    const byHand = (
      conversationId: string,
      visibility?: "internal" | "external",
      add: string[] = [acme],
    ) =>
      channels.labelConversation(ORG, {
        connectionId: at,
        conversationId,
        add,
        remove: [],
        visibility,
      });
    await byHand("labeled");
    await byHand("shared", "external");
    await byHand("hidden", "internal", []);
    const id = await rule(at, "acme.com", acme);
    expect(await readBy(acme, at)).toEqual(["labeled", "shared"]);
    expect(await stateOf(at, "hidden")).toEqual([
      "internal",
      false,
      "acme (rule)",
    ]);
    await channels.ingest(ORG, at, [meeting("hidden", ["ana@acme.com"])]);
    expect((await stateOf(at, "hidden"))?.[0]).toBe("internal");

    await channels.deleteLabelRule(ORG, at, id);
    expect(await stateOf(at, "labeled")).toEqual([
      "internal",
      false,
      "acme (manual)",
    ]);
    expect(await stateOf(at, "shared")).toEqual([
      "external",
      false,
      "acme (manual)",
    ]);
    expect(await stateOf(at, "hidden")).toEqual(["internal", false]);
  });

  it("a label a person adds over the rule's own outlives the rule", async () => {
    const at = await connect();
    const id = await rule(at, "acme.com", acme);
    await channels.ingest(ORG, at, [meeting("c", ["ana@acme.com"])]);
    const change = (add: string[], remove: string[]) =>
      channels.labelConversation(ORG, {
        connectionId: at,
        conversationId: "c",
        add,
        remove,
      });
    // Taken off by hand it comes back at once: the rule still says so.
    expect((await change([], [acme]))?.labels.map((l) => l.source)).toEqual([
      "rule",
    ]);
    expect((await change([acme], []))?.labels.map((l) => l.source)).toEqual([
      "manual",
    ]);
    await channels.deleteLabelRule(ORG, at, id);
    expect(await stateOf(at, "c")).toEqual([
      "internal",
      false,
      "acme (manual)",
    ]);
  });

  it("a rule shares its own label only, not the others on the conversation", async () => {
    const at = await connect();
    await channels.ingest(ORG, at, [
      meeting("c", ["ana@acme.com"], {
        labels: [{ key: "client", value: "initech" }],
      }),
    ]);
    const initech = await labelValue("initech");
    const label = (visibility?: "external") =>
      channels.labelConversation(ORG, {
        connectionId: at,
        conversationId: "c",
        add: [globex],
        remove: [],
        visibility,
      });
    await label();
    await rule(at, "acme.com", acme);
    const shared = async () =>
      [
        ...((
          await channels.externalConversationLabels(ORG, [
            { connectionId: at, conversationId: "c" },
          ])
        ).get(`${at}\u0000c`) ?? []),
      ].sort();
    expect(await readBy(acme, at)).toEqual(["c"]);
    expect(await readBy(globex, at)).toEqual([]);
    expect(await readBy(initech, at)).toEqual([]);
    expect(await shared()).toEqual([acme]);
    // A person sharing it is another matter.
    await label("external");
    expect(await readBy(globex, at)).toEqual(["c"]);
    expect(await shared()).toEqual([acme, globex, initech].sort());
  });

  it("keeps a label the source sends too, when the rule goes", async () => {
    const at = await connect();
    const id = await rule(at, "acme.com", acme);
    const labels = [{ key: "client", value: "acme" }];
    await channels.ingest(ORG, at, [meeting("c", ["ana@acme.com"])]);
    await channels.ingest(ORG, at, [meeting("c", undefined, { labels })]);
    expect(await stateOf(at, "c")).toEqual(["external", true, "acme (ingest)"]);
    // The source drops it: the rule still gives it.
    await channels.ingest(ORG, at, [meeting("c", undefined, { labels: [] })]);
    expect(await stateOf(at, "c")).toEqual(["external", true, "acme (rule)"]);
    await channels.ingest(ORG, at, [meeting("c", undefined, { labels })]);
    await channels.deleteLabelRule(ORG, at, id);
    expect(await stateOf(at, "c")).toEqual([
      "internal",
      false,
      "acme (ingest)",
    ]);
  });

  it("deleting the label deletes its rules and what they shared", async () => {
    const at = await connect();
    const gone = await labelValue("hooli");
    await rule(at, "hooli.com", gone);
    await channels.ingest(ORG, at, [meeting("c", ["ana@hooli.com"])]);
    expect(await readBy(gone, at)).toEqual(["c"]);
    expect(await channels.deleteLabel(ORG, { valueId: gone })).toBe(true);
    expect(await channels.listLabelRules(ORG, at)).toEqual([]);
    expect(await stateOf(at, "c")).toEqual(["internal", false]);
  });

  it("a conversation that moves leaves its rules, and none reaches it there", async () => {
    const from = await connect(ORG, "whatsapp");
    const to = await connect(ORG, "whatsapp");
    await rule(from, "acme.com", acme);
    await channels.ingest(ORG, from, [
      meeting("moving", ["ana@acme.com", "bob@globex.com"]),
    ]);
    expect(await readBy(acme, from)).toEqual(["moving"]);
    await channels.ingest(ORG, to, [meeting("moving")]);
    expect(await stateOf(from, "moving")).toBeNull();
    expect(await stateOf(to, "moving")).toEqual(["internal", false]);
    await rule(to, "globex.com", globex);
    expect(await readBy(globex, to)).toEqual([]);
  });

  it("folding two copies keeps a person's internal and grants nothing new", async () => {
    const from = await connect(ORG, "whatsapp");
    const to = await connect(ORG, "whatsapp");
    // Both hold it: two one-to-one copies that turn out to be one group.
    const copy = (at: string, id: string) =>
      channels.ingest(ORG, at, [
        meeting(id, ["ana@acme.com"], { kind: "direct" }),
      ]);
    for (const id of ["fold", "fold-hidden"]) {
      await copy(from, id);
      await copy(to, id);
    }
    await rule(from, "acme.com", acme);
    await channels.labelConversation(ORG, {
      connectionId: to,
      conversationId: "fold",
      add: [globex],
      remove: [],
      visibility: "external",
    });
    await channels.labelConversation(ORG, {
      connectionId: from,
      conversationId: "fold-hidden",
      add: [],
      remove: [],
      visibility: "internal",
    });
    await rule(to, "acme.com", acme);
    await sql`UPDATE channels.conversations SET kind = 'group'
      WHERE external_id IN ('fold', 'fold-hidden')`.execute(database.db);
    await channels.ingest(ORG, to, [message("fold"), message("fold-hidden")]);
    expect(await stateOf(from, "fold")).toBeNull();
    // The other copy was shared by a rule alone: that doesn't carry over.
    expect(await readBy(acme, to)).toEqual([]);
    expect(await readBy(globex, to)).toEqual([]);
    expect((await stateOf(to, "fold-hidden"))?.[0]).toBe("internal");
  });

  it("stays inside its organization and its connection", async () => {
    const at = await connect();
    const sibling = await connect();
    const foreign = await connect(OTHER_ORG);
    const foreignLabel = await labelValue("acme", OTHER_ORG);
    for (const [org, id] of [
      [ORG, at],
      [ORG, sibling],
      [OTHER_ORG, foreign],
    ] as const) {
      await channels.ingest(org, id, [
        meeting(`c-${id}`, ["ana@acme.com"], { kind: "direct" }),
      ]);
    }
    const save = (org: string, connectionId: string, labelValueId: string) =>
      channels.saveLabelRule(org, connectionId, {
        kind: "email_domain",
        value: "acme.com",
        labelValueId,
      });
    expect(await save(ORG, foreign, acme)).toBeNull();
    expect(await save(ORG, at, foreignLabel)).toBeNull();
    expect(await save(OTHER_ORG, at, foreignLabel)).toBeNull();
    const id = await rule(at, "acme.com", acme);
    expect(await save(ORG, at, acme)).toBe("duplicate");

    expect(await readBy(acme, at)).toEqual([`c-${at}`]);
    expect(await readBy(acme, sibling)).toEqual([]);
    const theirs = await channels.listConversations(OTHER_ORG, { limit: 10 });
    expect(theirs.conversations.map((c) => [c.visibility, c.labels])).toEqual([
      ["internal", []],
    ]);

    // Nobody else lists, changes or deletes it, nor through another connection.
    expect(await channels.listLabelRules(OTHER_ORG, at)).toEqual([]);
    expect(await channels.deleteLabelRule(OTHER_ORG, at, id)).toBe(false);
    expect(await channels.deleteLabelRule(ORG, sibling, id)).toBe(false);
    expect(
      await channels.saveLabelRule(ORG, sibling, {
        id,
        kind: "email_domain",
        value: "globex.com",
        labelValueId: acme,
      }),
    ).toBeNull();
    expect(await channels.listLabelRules(ORG, at)).toMatchObject([
      {
        id,
        kind: "email_domain",
        value: "acme.com",
        label: { key: "client", value: "acme", value_id: acme },
      },
    ]);
  });

  it("shares stored conversations only once exactly those are confirmed", async () => {
    const at = await connect();
    const other = await labelValue("initech");
    await channels.ingest(ORG, at, [
      meeting("a", ["ana@acme.com", "bob@acme.com"], { title: "Weekly" }),
      meeting("b", ["ana@acme.com"]),
      meeting("labelled", ["ana@acme.com"], { visibility: "external" }),
      meeting("kept", ["ana@acme.com"]),
      meeting("other", ["ana@globex.com"]),
      meeting("unknown"),
    ]);
    // Already read through the label, and already internal but now by choice.
    await channels.labelConversation(ORG, {
      connectionId: at,
      conversationId: "labelled",
      add: [acme],
      remove: [],
    });
    const kept = await channels.labelConversation(ORG, {
      connectionId: at,
      conversationId: "kept",
      add: [],
      remove: [],
      visibility: "internal",
    });
    expect(kept?.visibility).toBe("internal");
    expect(kept?.visibility_by_person).toBe(true);
    const save = (labelValueId: string, confirmed?: string, id?: string) =>
      channels.saveLabelRule(
        ORG,
        at,
        { id, kind: "email_domain", value: "acme.com", labelValueId },
        confirmed,
      );
    const previewOf = (saved: Awaited<ReturnType<typeof save>>) => {
      if (!saved || typeof saved === "string" || !("toShare" in saved)) {
        throw new Error("saved without asking");
      }
      return saved.toShare;
    };

    const first = previewOf(await save(acme));
    expect(first.count).toBe(2);
    expect(first.conversations).toEqual([
      { id: "a", title: "Weekly" },
      { id: "b", title: null },
    ]);
    expect(await channels.listLabelRules(ORG, at)).toEqual([]);
    expect(await channels.listLabelRuleShares(ORG, at)).toEqual([]);
    expect(await readBy(acme, at)).toEqual(["labelled"]);

    // As many as before, but not the same ones: asked again.
    await channels.ingest(ORG, at, [
      meeting("b", []),
      meeting("swapped-in", ["ana@acme.com"]),
    ]);
    const second = previewOf(await save(acme, first.confirm));
    expect(second.count).toBe(2);
    expect(second.conversations.map((c) => c.id)).toEqual(["a", "swapped-in"]);
    expect(await readBy(acme, at)).toEqual(["labelled"]);

    const saved = await save(acme, second.confirm);
    if (!saved || typeof saved === "string" || !("id" in saved)) {
      throw new Error("not saved");
    }
    expect(await readBy(acme, at)).toEqual(["a", "labelled", "swapped-in"]);

    // Another label opens them, and the external one, to other readers. What
    // was agreed for the first label doesn't stand for it.
    const third = previewOf(await save(other, second.confirm, saved.id));
    expect(third.count).toBe(3);
    expect(await readBy(other, at)).toEqual([]);
    expect(await save(other, third.confirm, saved.id)).toEqual({
      id: saved.id,
    });
    expect(await readBy(other, at)).toEqual(["a", "labelled", "swapped-in"]);
    expect(await readBy(acme, at)).toEqual(["labelled"]);
  });

  it("acts on reported participants only where a person trusts them", async () => {
    const at = await connect(ORG, `source-${++n}`, false);
    await channels.ingest(ORG, at, [meeting("private"), message("private")]);
    await rule(at, "acme.com", acme);
    // Whoever holds the token names the client in a stored conversation.
    const forged = meeting("private", ["anyone@acme.com"]);
    await channels.ingest(ORG, at, [forged]);
    expect(await stateOf(at, "private")).toEqual(["internal", false]);
    expect(await channels.listLabelRuleShares(ORG, at)).toEqual([]);

    // Trusting them asks about that conversation like any other change.
    const asked = await channels.trustParticipants(ORG, at, {
      trusted: true,
      userId: "user_1",
    });
    if (!("toShare" in asked)) throw new Error("trusted without asking");
    expect(asked.toShare.conversations.map((c) => c.id)).toEqual(["private"]);
    expect(await channels.participantsTrustedAt(ORG, at)).toBeNull();
    expect(await readBy(acme, at)).toEqual([]);
    await trust(at);
    expect(await readBy(acme, at)).toEqual(["private"]);

    await channels.trustParticipants(ORG, at, { trusted: false, userId: null });
    expect(await stateOf(at, "private")).toEqual(["internal", false]);
    // Nobody trusts them for another organization.
    expect(
      await channels.trustParticipants(OTHER_ORG, at, {
        trusted: true,
        userId: null,
      }),
    ).toEqual({ done: false });
    expect(await channels.participantsTrustedAt(ORG, at)).toBeNull();
  });

  it("a batch never opens a conversation another connection holds or held", async () => {
    const holder = await connect(ORG, "whatsapp");
    const sender = await connect(ORG, "whatsapp");
    await rule(holder, "acme.com", acme);
    await rule(sender, "acme.com", acme);
    await channels.ingest(ORG, holder, [
      meeting("stays", ["bob@globex.com"]),
      message("stays"),
      meeting("taken", ["bob@globex.com"]),
      message("taken"),
    ]);
    // Moved a moment ago: it stays, and the batch is applied to it there.
    await sql`UPDATE channels.conversations SET moved_at = now()
      WHERE connection_id = ${holder} AND external_id = 'stays'`.execute(
      database.db,
    );
    await channels.ingest(ORG, sender, [
      meeting("stays", ["ana@acme.com"]),
      meeting("taken", ["ana@acme.com"]),
      meeting("own", ["ana@acme.com"]),
    ]);
    expect(await stateOf(holder, "stays")).toEqual(["internal", false]);
    // Pulled over with its history, and said again once it is there.
    await channels.ingest(ORG, sender, [meeting("taken", ["ana@acme.com"])]);
    expect(await stateOf(sender, "taken")).toEqual(["internal", false]);
    expect(await readBy(acme, holder)).toEqual([]);
    expect(await readBy(acme, sender)).toEqual(["own"]);
  });

  it("records each time a rule opens a conversation, and only then", async () => {
    const at = await connect();
    const id = await rule(at, "acme.com", acme);
    const log = async () =>
      (await channels.listLabelRuleShares(ORG, at)).map((s) => [
        s.conversation_id,
        s.title,
        s.rule_id,
        s.value,
        s.label,
      ]);
    const labels = [{ key: "client", value: "acme" }];
    const said = meeting("c", ["ana@acme.com"], { title: "Weekly" });
    await channels.ingest(ORG, at, [said]);
    const once = [["c", "Weekly", id, "acme.com", "client: acme"]];
    expect(await log()).toEqual(once);
    // It stays open through all of these.
    await channels.ingest(ORG, at, [said, message("c")]);
    await channels.ingest(ORG, at, [meeting("c", undefined, { labels })]);
    await channels.ingest(ORG, at, [meeting("c", undefined, { labels: [] })]);
    for (const [add, remove] of [
      [[acme], []],
      [[], [acme]],
    ] as const) {
      await channels.labelConversation(ORG, {
        connectionId: at,
        conversationId: "c",
        add: [...add],
        remove: [...remove],
      });
    }
    expect(await stateOf(at, "c")).toEqual(["external", true, "acme (rule)"]);
    expect(await log()).toEqual(once);
    // Closed and opened again, and kept when the rule is gone.
    await channels.ingest(ORG, at, [meeting("c", [])]);
    await channels.ingest(ORG, at, [said]);
    await channels.deleteLabelRule(ORG, at, id);
    expect(await log()).toEqual([...once, ...once]);
    expect(await channels.listLabelRuleShares(OTHER_ORG, at)).toEqual([]);
  });

  it("a share key isn't told that a rule shares", async () => {
    const at = await connect();
    await rule(at, "acme.com", acme);
    await channels.ingest(ORG, at, [meeting("c", ["ana@acme.com"])]);
    const { conversations } = await channels.listConversations(
      ORG,
      { connectionId: at, limit: 10 },
      { labelValueIds: [acme] },
    );
    expect(conversations[0]?.external_by_rule).toBe(false);
    expect(conversations[0]?.labels.map((l) => [l.source, l.by_rule])).toEqual([
      ["ingest", false],
    ]);
  });

  it("stops at the most rules a connection may have", async () => {
    const at = await connect();
    await sql`INSERT INTO channels.label_rules
      (id, organization_id, connection_id, kind, value, label_value_id)
      SELECT 'full-' || g, ${ORG}, ${at}, 'email_domain', 'd' || g || '.com', ${acme}
      FROM generate_series(1, ${MAX_LABEL_RULES}::int) g`.execute(database.db);
    const save = (id?: string) =>
      channels.saveLabelRule(ORG, at, {
        id,
        kind: "email_domain",
        value: "acme.com",
        labelValueId: acme,
      });
    expect(await save()).toBe("full");
    expect(await save("full-1")).toEqual({ id: "full-1" });
  });

  it("rules changed while conversations arrive leave nothing out of step", async () => {
    const at = await connect();
    let id = await rule(at, "acme.com", acme);
    for (let round = 0; round < 8; round++) {
      const arriving = Array.from({ length: 6 }, (_, i) =>
        channels.ingest(ORG, at, [
          meeting(`r${round}-${i}`, ["ana@acme.com"]),
          meeting(`shared-${i}`, ["ana@acme.com"]),
        ]),
      );
      const deleted = round % 2 === 0;
      const changing = deleted
        ? channels.deleteLabelRule(ORG, at, id)
        : rule(at, "acme.com", acme).then((next) => {
            id = next;
          });
      await Promise.all([...arriving, changing]);
      const all = (
        await channels.listConversations(ORG, { connectionId: at, limit: 100 })
      ).conversations.map((c) => c.id);
      expect(await readBy(acme, at)).toEqual(deleted ? [] : all.sort());
    }
  }, 60_000);
});
