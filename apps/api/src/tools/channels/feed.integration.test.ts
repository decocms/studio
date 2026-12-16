import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { sql } from "kysely";
import { checkApiKeyPermission } from "../../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import type {
  BoundAuthClient,
  StudioContext,
  VerifiedApiKey,
} from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { type ChannelEvent, ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import type { Permission } from "../../storage/types";
import { CHANNELS_MESSAGE_FEED } from "./index";
import { forgetOpenedShareKeys } from "./virtual";

/**
 * CHANNELS_MESSAGE_FEED through the tool: the same messages the other reads
 * give each caller (a member, a share key, a channel added with a key), in
 * one time order, a window and a cursor that page without gaps or repeats.
 */

const OWNER = "org_123";
const RECEIVER = "org_456";
const OWNER_USER = "user_1";
const RECEIVER_USER = "user_123";
const BASE_URL = "https://studio.example";

const KEY = "feed-share-key-plaintext";
const READ_TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_LABEL_LIST",
];

const at = (minute: number) =>
  new Date(Date.UTC(2026, 10, 2, 10, minute)).toISOString();

type Principal =
  | { kind: "member"; role: string }
  | {
      kind: "apiKey";
      allowlist: Permission;
      metadata: Record<string, unknown>;
    };

type FeedInput = Parameters<typeof CHANNELS_MESSAGE_FEED.handler>[0];

describe("CHANNELS_MESSAGE_FEED", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  const vault = new CredentialVault("channels-feed-test");
  const keys = new Map<string, VerifiedApiKey>();

  let wa: string;
  let gc: string;
  let own: string;
  let virtualWa: string;
  let virtualGc: string;
  let acme: string;
  let globex: string;

  const owner: Principal = { kind: "member", role: "owner" };

  function makeCtx(orgId: string, principal: Principal): StudioContext {
    const userId = orgId === OWNER ? OWNER_USER : RECEIVER_USER;
    const role = principal.kind === "member" ? principal.role : undefined;
    const boundAuth = {
      isApiKeyPrincipal: principal.kind === "apiKey",
      hasPermission: async (requested: Permission) =>
        principal.kind === "apiKey"
          ? checkApiKeyPermission(principal.allowlist, requested)
          : resolveBuiltinRolePermission(
              principal.role,
              requested,
              getCachedBuiltinRoleStatements(),
            ) === "grant",
      apiKey: { verify: async (key: string) => keys.get(key) ?? null },
    } as unknown as BoundAuthClient;
    return {
      auth: {
        user: { id: userId, role },
        ...(principal.kind === "apiKey"
          ? {
              apiKey: {
                id: "key_caller",
                name: "caller",
                userId,
                metadata: principal.metadata,
              },
            }
          : {}),
      },
      organization: { id: orgId, slug: orgId, name: orgId },
      access: new AccessControl(
        userId,
        "CHANNELS_MESSAGE_FEED",
        boundAuth,
        role,
        "self",
        undefined,
        orgId,
      ),
      boundAuth,
      vault,
      db: database.db,
      baseUrl: BASE_URL,
      storage: { channels, organizationSettings },
      // No file is in the org's files: attachments keep no path.
      orgFs: { filesExist: async () => new Set<string>() },
    } as unknown as StudioContext;
  }

  const feed = (
    input: Partial<FeedInput>,
    principal: Principal = owner,
    orgId = OWNER,
  ) => {
    forgetOpenedShareKeys();
    return CHANNELS_MESSAGE_FEED.handler(
      { order: "asc", limit: 100, ...input } as FeedInput,
      makeCtx(orgId, principal),
    );
  };

  const ids = async (
    input: Partial<FeedInput>,
    principal?: Principal,
    orgId?: string,
  ) => (await feed(input, principal, orgId)).messages.map((m) => m.id);

  /** Every page of a feed, followed by its cursor. */
  async function allPages(
    input: Partial<FeedInput>,
    principal?: Principal,
    orgId?: string,
  ) {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const out = await feed({ ...input, cursor }, principal, orgId);
      seen.push(...out.messages.map((m) => m.id));
      if (!out.next_cursor) return seen;
      cursor = out.next_cursor;
    }
    throw new Error("the feed never ended");
  }

  const shareKey = (
    labelValueIds: unknown,
    tools = [...READ_TOOLS, "CHANNELS_MESSAGE_FEED"],
  ): Principal => ({
    kind: "apiKey",
    allowlist: { self: tools },
    metadata: { channelsScope: { labelValueIds, visibility: "external" } },
  });

  const storedKey = (tools: string[]): VerifiedApiKey => ({
    id: "key_feed",
    userId: OWNER_USER,
    permissions: { self: tools },
    metadata: {
      organization: { id: OWNER, slug: OWNER, name: OWNER },
      channelsScope: { visibility: "external", labelValueIds: [acme] },
    },
  });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-feed-owner', ${OWNER_USER}, ${OWNER}, 'owner', ${now}),
             ('mem-feed-receiver', ${RECEIVER_USER}, ${RECEIVER}, 'owner', ${now})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    for (const org of [OWNER, RECEIVER]) {
      await organizationSettings.upsert(org, {
        flags: { channels_enabled: true },
      });
    }
    const connect = async (org: string, source: string, externalId: string) => {
      const created = await channels.createConnection({
        organizationId: org,
        source,
        externalId,
      });
      if (!created) throw new Error("connection not created");
      return created.connection.id;
    };
    wa = await connect(OWNER, "whatsapp", "+5500000009101");
    gc = await connect(OWNER, "gchat", "users/feed-bot");
    own = await connect(RECEIVER, "whatsapp", "+5500000009102");

    const acmeLabel = [{ key: "account", value: "acme" }];
    const msg = (
      id: string,
      conversation_id: string,
      minute: number,
      extra: Record<string, unknown> = {},
    ): ChannelEvent =>
      ({
        type: "message.upsert",
        message: { id, conversation_id, ts: new Date(at(minute)), ...extra },
      }) as ChannelEvent;
    await channels.ingest(OWNER, wa, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "client@g.us",
          title: "Client group",
          visibility: "external",
          labels: acmeLabel,
        },
      },
      {
        type: "conversation.upsert",
        conversation: {
          id: "internal@g.us",
          title: "Team",
          visibility: "internal",
          labels: acmeLabel,
        },
      },
      {
        type: "conversation.upsert",
        conversation: {
          id: "other@g.us",
          visibility: "external",
          labels: [{ key: "account", value: "globex" }],
        },
      },
      { type: "person.upsert", person: { id: "p-ana", name: "Ana Example" } },
      {
        type: "person.upsert",
        person: { id: "p-bruno", name: "Bruno Sample" },
      },
      msg("c1", "client@g.us", 0, {
        author_id: "p-ana",
        text: "bom dia, proposta enviada",
        kind: "text",
      }),
      msg("i1", "internal@g.us", 2, {
        author_id: "p-ana",
        text: "proposta interna",
        kind: "text",
      }),
      msg("c2", "client@g.us", 5, {
        author_id: "p-bruno",
        text: "recebi a proposta",
        reply_to: "c1",
        kind: "text",
      }),
      // The same instant as c2: the conversation id breaks the tie.
      msg("o1", "other@g.us", 5, { text: "outro cliente", kind: "text" }),
      msg("c3", "client@g.us", 10, {
        author_id: "p-ana",
        text: "dado sensível",
        kind: "text",
        raw: { withheld: true },
      }),
      msg("c4", "client@g.us", 15, { author_id: "p-bruno", text: "apagada" }),
      {
        type: "message.delete",
        message: { id: "c4", conversation_id: "client@g.us" },
      },
      msg("c5", "client@g.us", 20, {
        author_id: "p-ana",
        text: "x".repeat(2500),
        kind: "text",
        attachments: [
          {
            type: "image/jpeg",
            size: 4,
            path: "channels/media/whatsapp/client-group/c5/0.jpg",
            media: {
              status: "copied",
              conversation_id: "client@g.us",
              message_id: "c5",
            },
          },
          { name: "doc.pdf", url: "https://files.example/doc.pdf" },
        ],
      }),
    ]);
    await channels.ingest(OWNER, gc, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "spaces/AAA",
          title: "Support space",
          visibility: "external",
          labels: acmeLabel,
        },
      },
      msg("g1", "spaces/AAA", 1, {
        author_id: "users/1",
        author_name: "Carla Test",
        text: "pergunta sobre a fatura",
        thread_id: "spaces/AAA/threads/t1",
        kind: "message",
      }),
      msg("g2", "spaces/AAA", 6, {
        author_id: "users/2",
        author_name: "Dan Test",
        text: "resposta da fatura",
        thread_id: "spaces/AAA/threads/t1",
        kind: "message",
      }),
      msg("g3", "spaces/AAA", 7, {
        author_id: "users/1",
        author_name: "Carla Test",
        text: "outra pergunta",
        thread_id: "spaces/AAA/threads/t2",
        kind: "message",
      }),
    ]);
    await channels.ingest(RECEIVER, own, [
      {
        type: "conversation.upsert",
        conversation: { id: "own@g.us", title: "Own group" },
      },
      msg("r1", "own@g.us", 4, { text: "nossa mensagem" }),
    ]);

    const account = (await channels.listLabels(OWNER)).find(
      (k) => k.key === "account",
    );
    const valueId = (value: string) => {
      const found = account?.values.find((v) => v.value === value);
      if (!found) throw new Error("label missing");
      return found.id;
    };
    acme = valueId("acme");
    globex = valueId("globex");

    const encryptedKey = await vault.encrypt(KEY);
    const addVirtual = async (source: string, originId: string) => {
      const created = await channels.createVirtualConnection({
        organizationId: RECEIVER,
        source,
        externalId: `key_feed_${source}`,
        encryptedKey,
        originId,
      });
      if (!created) throw new Error("virtual connection not created");
      return created.id;
    };
    virtualWa = await addVirtual("whatsapp", wa);
    virtualGc = await addVirtual("gchat", gc);
  });

  beforeEach(() => {
    keys.clear();
    keys.set(KEY, storedKey(READ_TOOLS));
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const ALL = ["c1", "g1", "i1", "c2", "o1", "g2", "g3", "c3", "c5"];

  describe("as a member", () => {
    it("reads every conversation in time order, deleted messages left out", async () => {
      expect(await ids({})).toEqual(ALL);
      expect(await ids({ order: "desc" })).toEqual([...ALL].reverse());
    });

    it("the built-in user role reads it with channels:read", async () => {
      expect(await ids({}, { kind: "member", role: "user" })).toEqual(ALL);
    });

    it("pages through the whole feed without gaps or repeats, ties included", async () => {
      for (const limit of [1, 2, 4]) {
        expect(await allPages({ limit })).toEqual(ALL);
        expect(await allPages({ limit, order: "desc" })).toEqual(
          [...ALL].reverse(),
        );
      }
    });

    it("a window starts at since and stops before until", async () => {
      expect(await ids({ since: at(5), until: at(10) })).toEqual([
        "c2",
        "o1",
        "g2",
        "g3",
      ]);
      expect(await allPages({ since: at(5), until: at(10), limit: 1 })).toEqual(
        ["c2", "o1", "g2", "g3"],
      );
      expect(await ids({ since: at(21) })).toEqual([]);
    });

    it("filters combine", async () => {
      expect(await ids({ author: "ANA" })).toEqual(["c1", "i1", "c3", "c5"]);
      expect(await ids({ author: "carla", since: at(2) })).toEqual(["g3"]);
      expect(await ids({ query: "proposta" })).toEqual(["c1", "i1", "c2"]);
      expect(await ids({ query: "proposta -interna" })).toEqual(["c1", "c2"]);
      expect(await ids({ kinds: ["message"] })).toEqual(["g1", "g2", "g3"]);
      expect(await ids({ source: "gchat" })).toEqual(["g1", "g2", "g3"]);
      expect(await ids({ connection_ids: [gc] })).toEqual(["g1", "g2", "g3"]);
      expect(await ids({ conversation_ids: ["client@g.us"] })).toEqual([
        "c1",
        "c2",
        "c3",
        "c5",
      ]);
      expect(await ids({ label_value_ids: [globex] })).toEqual(["o1"]);
      expect(await ids({ source: "slack" })).toEqual([]);
    });

    it("replies only, each with what it hangs from", async () => {
      const out = await feed({
        replies_only: true,
        include_thread_context: true,
      });
      expect(out.messages.map((m) => [m.id, m.thread_context])).toEqual([
        [
          "c2",
          {
            relation: "reply",
            id: "c1",
            ts: at(0),
            author_name: "Ana Example",
            text: "bom dia, proposta enviada",
            truncated: false,
            withheld: false,
          },
        ],
        [
          "g2",
          {
            relation: "thread",
            id: "g1",
            ts: at(1),
            author_name: "Carla Test",
            text: "pergunta sobre a fatura",
            truncated: false,
            withheld: false,
          },
        ],
      ]);
      const context = new Map(
        (await feed({ include_thread_context: true })).messages.map((m) => [
          m.id,
          m.thread_context,
        ]),
      );
      // A thread's first message and a message in a thread of its own hang
      // from nothing.
      expect(context.get("g1")).toBeNull();
      expect(context.get("g3")).toBeNull();
      expect(context.get("c1")).toBeNull();
      // Asked for nothing: no context field at all.
      const plain = await feed({ conversation_ids: ["client@g.us"] });
      expect(plain.messages[1]).not.toHaveProperty("thread_context");
    });

    it("a withheld message comes without content, a long one cut", async () => {
      const out = await feed({ conversation_ids: ["client@g.us"] });
      const byId = new Map(out.messages.map((m) => [m.id, m]));
      expect(byId.get("c3")).toMatchObject({
        text: null,
        derived_text: null,
        attachments: [],
        withheld: true,
        author_name: "Ana Example",
      });
      const long = byId.get("c5");
      expect(long?.text?.length).toBe(2000);
      expect(long?.truncated).toBe(true);
      expect(byId.get("c1")?.truncated).toBe(false);
      expect(long?.attachments).toEqual([
        { name: null, type: "image/jpeg", size: 4, status: "pending" },
        {
          name: "doc.pdf",
          type: null,
          size: null,
          url: "https://files.example/doc.pdf",
        },
      ]);
      expect(long?.conversation).toEqual({
        connection_id: wa,
        id: "client@g.us",
        title: "Client group",
        source: "whatsapp",
      });
    });

    it("summarizes the page per conversation, with where it opens in Studio", async () => {
      const out = await feed({ since: at(5), until: at(10) });
      expect(out.conversations).toEqual([
        {
          connection_id: wa,
          id: "client@g.us",
          title: "Client group",
          source: "whatsapp",
          messages: 1,
          first_ts: at(5),
          last_ts: at(5),
          url: `${BASE_URL}/${OWNER}/library?section=channels&connection=${wa}&conversation=client%40g.us`,
        },
        {
          connection_id: wa,
          id: "other@g.us",
          title: null,
          source: "whatsapp",
          messages: 1,
          first_ts: at(5),
          last_ts: at(5),
          url: `${BASE_URL}/${OWNER}/library?section=channels&connection=${wa}&conversation=other%40g.us`,
        },
        {
          connection_id: gc,
          id: "spaces/AAA",
          title: "Support space",
          source: "gchat",
          messages: 2,
          first_ts: at(6),
          last_ts: at(7),
          url: `${BASE_URL}/${OWNER}/library?section=channels&connection=${gc}&conversation=spaces%2FAAA`,
        },
      ]);
    });

    it("refuses a cursor it didn't write, or one for the other order", async () => {
      await expect(feed({ cursor: "nope" })).rejects.toThrow("cursor");
      const first = await feed({ limit: 2 });
      expect(first.next_cursor).not.toBeNull();
      await expect(
        feed({ limit: 2, order: "desc", cursor: first.next_cursor ?? "" }),
      ).rejects.toThrow('order "asc"');
    });
  });

  describe("max_bytes", () => {
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

    it("takes a positive whole number up to its cap", () => {
      const parse = (max_bytes: unknown) =>
        CHANNELS_MESSAGE_FEED.inputSchema.safeParse({ max_bytes }).success;
      expect(parse(1)).toBe(true);
      expect(parse(1_000_000)).toBe(true);
      expect(parse(0)).toBe(false);
      expect(parse(-1)).toBe(false);
      expect(parse(1.5)).toBe(false);
      expect(parse(1_000_001)).toBe(false);
      expect(parse("100")).toBe(false);
    });

    it("leaves the answer as it was when absent", async () => {
      const out = await feed({});
      expect("max_bytes_reached" in out).toBe(false);
      expect(out.messages.map((m) => m.id)).toEqual(ALL);
    });

    it("a budget the page fits in changes nothing", async () => {
      const out = await feed({ max_bytes: 1_000_000 });
      expect(out.messages.map((m) => m.id)).toEqual(ALL);
      expect(out.max_bytes_reached).toBe(false);
      expect(out.next_cursor).toBeNull();
    });

    it("stops before the message that would pass it, with a cursor to go on", async () => {
      const whole = (await feed({})).messages;
      const budget = bytes(whole[0]) + bytes(whole[1]);
      const out = await feed({ max_bytes: budget });
      expect(out.messages.map((m) => m.id)).toEqual(["c1", "g1"]);
      expect(out.max_bytes_reached).toBe(true);
      expect(out.next_cursor).not.toBeNull();
      // The summary counts only what the page carries.
      expect(out.conversations.map((c) => [c.id, c.messages])).toEqual([
        ["client@g.us", 1],
        ["spaces/AAA", 1],
      ]);
      const next = await feed({
        max_bytes: budget,
        cursor: out.next_cursor ?? "",
      });
      expect(next.messages[0]?.id).toBe("i1");

      expect((await feed({ max_bytes: budget - 1 })).messages).toHaveLength(1);
    });

    it("a message larger than the budget still comes, alone", async () => {
      const out = await feed({ order: "desc", max_bytes: 100 });
      expect(out.messages.map((m) => m.id)).toEqual(["c5"]);
      expect(bytes(out.messages[0])).toBeGreaterThan(100);
      expect(out.max_bytes_reached).toBe(true);
      expect(out.next_cursor).not.toBeNull();
    });

    it("pages through the whole feed without gaps or repeats", async () => {
      for (const max_bytes of [1, 300, 600]) {
        expect(await allPages({ max_bytes })).toEqual(ALL);
        expect(await allPages({ max_bytes, order: "desc" })).toEqual(
          [...ALL].reverse(),
        );
      }
    });

    it("limit still cuts a page the budget would take whole", async () => {
      const out = await feed({ limit: 2, max_bytes: 1_000_000 });
      expect(out.messages.map((m) => m.id)).toEqual(["c1", "g1"]);
      expect(out.max_bytes_reached).toBe(false);
      expect(out.next_cursor).not.toBeNull();
    });

    it("an empty window is empty", async () => {
      const out = await feed({ since: at(21), max_bytes: 1 });
      expect(out.messages).toEqual([]);
      expect(out.max_bytes_reached).toBe(false);
      expect(out.next_cursor).toBeNull();
    });
  });

  describe("as a share key", () => {
    const SCOPED = ["c1", "g1", "c2", "g2", "g3", "c3", "c5"];

    it("reads only the external conversations with its labels", async () => {
      expect(await ids({}, shareKey([acme]))).toEqual(SCOPED);
      expect(await allPages({ limit: 2 }, shareKey([acme]))).toEqual(SCOPED);
    });

    it("a filter never widens it", async () => {
      expect(
        await ids({ label_value_ids: [globex] }, shareKey([acme])),
      ).toEqual([]);
      expect(
        await ids({ conversation_ids: ["internal@g.us"] }, shareKey([acme])),
      ).toEqual([]);
      expect(await ids({ query: "interna" }, shareKey([acme]))).toEqual([]);
    });

    it("a malformed scope reads nothing", async () => {
      expect(await ids({}, shareKey("all"))).toEqual([]);
      expect(await ids({}, shareKey([]))).toEqual([]);
    });

    it("gets no Studio links and no file paths", async () => {
      const out = await feed({}, shareKey([acme]));
      expect(out.conversations.every((c) => c.url === null)).toBe(true);
      const long = out.messages.find((m) => m.id === "c5");
      expect(long?.attachments[0]).not.toHaveProperty("path");
    });

    it("needs the feed in its permissions", async () => {
      await expect(feed({}, shareKey([acme], READ_TOOLS))).rejects.toThrow(
        "Access denied",
      );
    });
  });

  describe("in an organization that added a channel with a key", () => {
    const RECEIVED = ["c1", "g1", "r1", "c2", "g2", "g3", "c3", "c5"];

    it("merges its own messages with what the key reads, under its own connection ids", async () => {
      const out = await feed({}, owner, RECEIVER);
      expect(out.messages.map((m) => m.id)).toEqual(RECEIVED);
      const byId = new Map(out.messages.map((m) => [m.id, m]));
      expect(byId.get("c1")?.conversation.connection_id).toBe(virtualWa);
      expect(byId.get("g1")?.conversation.connection_id).toBe(virtualGc);
      expect(byId.get("r1")?.conversation.connection_id).toBe(own);
      // Nothing names the issuing organization's connections.
      expect(JSON.stringify(out)).not.toContain(wa);
      expect(JSON.stringify(out)).not.toContain(gc);
      expect(out.conversations.find((c) => c.id === "client@g.us")?.url).toBe(
        `${BASE_URL}/${RECEIVER}/library?section=channels&connection=${virtualWa}&conversation=client%40g.us`,
      );
    });

    it("pages across both without gaps or repeats", async () => {
      for (const limit of [1, 3]) {
        expect(await allPages({ limit }, owner, RECEIVER)).toEqual(RECEIVED);
        expect(
          await allPages({ limit, order: "desc" }, owner, RECEIVER),
        ).toEqual([...RECEIVED].reverse());
      }
      // A page cut by bytes resumes across both too.
      for (const max_bytes of [1, 400]) {
        expect(await allPages({ max_bytes }, owner, RECEIVER)).toEqual(
          RECEIVED,
        );
      }
    });

    it("reads thread context where the message is stored", async () => {
      const out = await feed(
        { replies_only: true, include_thread_context: true },
        owner,
        RECEIVER,
      );
      expect(
        out.messages.map((m) => [m.id, m.thread_context?.id ?? null]),
      ).toEqual([
        ["c2", "c1"],
        ["g2", "g1"],
      ]);
    });

    it("narrows to named connections and sources", async () => {
      expect(
        await ids({ connection_ids: [virtualGc] }, owner, RECEIVER),
      ).toEqual(["g1", "g2", "g3"]);
      expect(
        await ids({ connection_ids: [own, virtualGc] }, owner, RECEIVER),
      ).toEqual(["g1", "r1", "g2", "g3"]);
      expect(await ids({ source: "gchat" }, owner, RECEIVER)).toEqual([
        "g1",
        "g2",
        "g3",
      ]);
    });

    it("reads none of it with a label filter, through a share key, or once the key stops reading messages", async () => {
      expect(await ids({ label_value_ids: [acme] }, owner, RECEIVER)).toEqual(
        [],
      );
      expect(
        await ids(
          {},
          {
            kind: "apiKey",
            allowlist: { self: ["CHANNELS_MESSAGE_FEED"] },
            metadata: {
              channelsScope: { labelValueIds: [], visibility: "external" },
            },
          },
          RECEIVER,
        ),
      ).toEqual([]);
      keys.set(
        KEY,
        storedKey(READ_TOOLS.filter((t) => t !== "CHANNELS_MESSAGE_LIST")),
      );
      expect(await ids({}, owner, RECEIVER)).toEqual(["r1"]);
      keys.set(
        KEY,
        storedKey(READ_TOOLS.filter((t) => t !== "CHANNELS_CONVERSATION_LIST")),
      );
      expect(await ids({}, owner, RECEIVER)).toEqual(["r1"]);
      keys.delete(KEY);
      expect(await ids({}, owner, RECEIVER)).toEqual(["r1"]);
    });
  });
});
