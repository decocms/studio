import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { rm } from "node:fs/promises";
import { Hono } from "hono";
import { sql } from "kysely";
import { createChannelFilesRoutes } from "../../api/routes/channels-files";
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
import { OrgFs } from "../../file-storage/org-fs";
import { DevObjectStorage } from "../../object-storage/dev-object-storage";
import { getSettings, setGlobalSettings } from "../../settings";
import { ChannelsStorage } from "../../storage/channels";
import { CredentialStorage } from "../../storage/credentials";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import type { Permission } from "../../storage/types";
import { UserStorage } from "../../storage/user";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_ACTION_LIST,
  CHANNELS_ACTION_SEND,
  CHANNELS_CONNECTION_ADD,
  CHANNELS_CONNECTION_DELETE,
  CHANNELS_CONNECTION_GET,
  CHANNELS_CONNECTION_LIST,
  CHANNELS_CONNECTION_ROTATE_TOKEN,
  CHANNELS_CONVERSATION_LABEL,
  CHANNELS_CONVERSATION_LIST,
  CHANNELS_LABEL_LIST,
  CHANNELS_LABEL_RULE_DELETE,
  CHANNELS_LABEL_RULE_LIST,
  CHANNELS_LABEL_RULE_SAVE,
  CHANNELS_MESSAGE_LIST,
  CHANNELS_MESSAGE_SEARCH,
  CHANNELS_SHARE_KEY_CREATE,
} from "./index";
import { DM_SOURCE_CONNECTION_ENV } from "../channel-accounts/dm-channel";
import { __setDecoChatForTesting } from "./native/chat-client";
import { forgetOpenedShareKeys } from "./virtual";
import { createBoundAuthClient } from "../../core/context-factory";

/**
 * A channel added with a share key, through the tools and its file route:
 * the organization that added it reads exactly what the key reads in the
 * organization that issued it, under its own ids, and nothing once the key
 * stops opening.
 */

const OWNER = "org_123";
const RECEIVER = "org_456";
const OWNER_USER = "user_1";
const RECEIVER_USER = "user_123";
const WORKER_TOKEN = "worker-token-test";

const KEY = "share-key-plaintext-acme";
const KEY_ID = "key_acme";
const SEND_KEY = "share-key-plaintext-send";
const SEND_KEY_ID = "key_send";
/** What the worker records as who asked for a virtual send. */
const ASKED_BY = `${RECEIVER_USER}@test.com (org ${RECEIVER})`;

const READ_TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_LABEL_LIST",
];

const PHOTO = "channels/media/whatsapp/client-group/m-file/0.jpg";
const OTHER_PHOTO = "channels/media/whatsapp/other-client/m-other/0.jpg";
const AVATAR = "channels/avatars/whatsapp/p-1";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

type Principal =
  | { kind: "member"; role: string }
  | { kind: "apiKey"; allowlist: Permission; metadata: Record<string, unknown> }
  | { kind: "anonymous" };

type Call = { name: string; arguments: Record<string, unknown> | undefined };

describe("a channel added with a share key", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let credentials: CredentialStorage;
  let users: UserStorage;
  let worker: ReturnType<typeof Bun.serve>;
  const vault = new CredentialVault("virtual-connections-test");
  const originalSettings = getSettings();
  /** The keys Better Auth would verify right now. */
  const keys = new Map<string, VerifiedApiKey>();
  const calls: Call[] = [];
  /** What the worker's `list_outbox` answers. */
  const outbox: Record<string, unknown>[] = [];
  /** Everything the receiving org was told: results and refusals. */
  const told: string[] = [];

  let whatsappOrigin: string;
  let slackOrigin: string;
  let ownConnection: string;
  let acmeValueId: string;
  let globexValueId: string;
  /** The receiving org's virtual connections, by source. */
  let whatsapp: string;
  let slack: string;

  const member: Principal = { kind: "member", role: "owner" };

  /** An organization's files, as a request in it gets them. */
  const orgFsOf = (orgId: string) =>
    new OrgFs(
      new DevObjectStorage(orgId, "http://test"),
      new OrgFsEntryStorage(database.db),
      orgId,
    );

  function makeCtx(
    orgId: string,
    toolName: string,
    principal: Principal = member,
  ): StudioContext {
    const userId = orgId === OWNER ? OWNER_USER : RECEIVER_USER;
    const role = principal.kind === "member" ? principal.role : undefined;
    const boundAuth = {
      isApiKeyPrincipal: principal.kind === "apiKey",
      hasPermission: async (requested: Permission) =>
        principal.kind === "apiKey"
          ? checkApiKeyPermission(principal.allowlist, requested)
          : principal.kind === "member" &&
            resolveBuiltinRolePermission(
              principal.role,
              requested,
              getCachedBuiltinRoleStatements(),
            ) === "grant",
      apiKey: { verify: async (key: string) => keys.get(key) ?? null },
    } as unknown as BoundAuthClient;
    return {
      auth:
        principal.kind === "anonymous"
          ? {}
          : {
              user: { id: userId, role },
              ...(principal.kind === "apiKey"
                ? {
                    apiKey: {
                      id: "key_local",
                      name: "local",
                      userId,
                      metadata: principal.metadata,
                    },
                  }
                : {}),
            },
      organization: { id: orgId, slug: orgId, name: orgId },
      access: new AccessControl(
        principal.kind === "anonymous" ? undefined : userId,
        toolName,
        boundAuth,
        role,
        "self",
        undefined,
        orgId,
      ),
      boundAuth,
      vault,
      db: database.db,
      storage: { channels, credentials, users },
      orgFs: orgFsOf(orgId),
    } as unknown as StudioContext;
  }

  /** Run a tool as the receiving org, keeping what it was told. */
  async function receive<I, O>(
    tool: { name: string; handler: (input: I, ctx: StudioContext) => O },
    input: I,
    principal?: Principal,
  ): Promise<Awaited<O>> {
    // Each call opens the stored key anew, as one made seconds later would.
    forgetOpenedShareKeys();
    try {
      const output = await tool.handler(
        input,
        makeCtx(RECEIVER, tool.name, principal),
      );
      told.push(JSON.stringify(output));
      return output;
    } catch (error) {
      told.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  const shareKey = (
    id: string,
    scope: Record<string, unknown>,
    tools: string[] = READ_TOOLS,
  ): VerifiedApiKey => ({
    id,
    userId: OWNER_USER,
    permissions: { self: tools },
    metadata: {
      organization: { id: OWNER, slug: OWNER, name: OWNER },
      channelsScope: { visibility: "external", ...scope },
    },
  });

  const conversationIds = async (connectionId?: string) =>
    (
      await receive(CHANNELS_CONVERSATION_LIST, {
        connection_id: connectionId,
        limit: 50,
      })
    ).conversations.map((c) => c.id);

  const messageIds = async (connectionId: string, conversationId: string) =>
    (
      await receive(CHANNELS_MESSAGE_LIST, {
        connection_id: connectionId,
        conversation_id: conversationId,
        limit: 50,
      })
    ).messages.map((m) => m.id);

  const files = new Hono<{ Variables: { studioContext: StudioContext } }>();

  /** GET the file route as the receiving org; a `url` a tool returned, or parts. */
  const fetchFile = (
    url: string,
    principal?: Principal,
    headers?: Record<string, string>,
  ) => {
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set(
        "studioContext",
        makeCtx(RECEIVER, "CHANNELS_MESSAGE_LIST", principal),
      );
      await next();
    });
    app.route(`/api/${RECEIVER}`, files);
    forgetOpenedShareKeys();
    return app.request(`http://test${url}`, { headers });
  };

  const fileUrl = (
    connectionId: string,
    conversation: string,
    message: string,
    path: string,
  ) =>
    `/api/${RECEIVER}/channels/connections/${connectionId}/files?${new URLSearchParams(
      { conversation, message, path },
    )}`;

  beforeAll(async () => {
    worker = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          id: number;
          method: string;
          params: { name?: string; arguments?: Record<string, unknown> };
        };
        const answer = (result: unknown) =>
          Response.json({ jsonrpc: "2.0", id: body.id, result });
        if (body.method === "tools/list") {
          return answer({
            tools: [
              { name: "pair_number" },
              { name: "send_message", description: "Send a message" },
              { name: "list_outbox" },
              { name: "bot_say" },
              { name: "react_message" },
              { name: "wait_for" },
            ],
          });
        }
        if (body.params.arguments?.phone === "taken") {
          return answer({
            isError: true,
            content: [
              { type: "text", text: "Esse número já tem acesso ao Dex." },
            ],
          });
        }
        if (body.params.arguments?.text === "forbid") {
          return new Response("account +5500000009001 is not yours", {
            status: 403,
          });
        }
        if (body.params.arguments?.text === "break") {
          return new Response("account +5500000009001 is banned", {
            status: 500,
          });
        }
        calls.push({
          name: body.params.name ?? "",
          arguments: body.params.arguments,
        });
        if (body.params.name === "preview_link") {
          return answer({
            structuredContent: { link: "https://w.example/p/abc" },
          });
        }
        if (body.params.name === "list_outbox") {
          return answer({ structuredContent: { items: outbox } });
        }
        return answer({
          structuredContent: { id: 7, status: "queued", account: "hidden" },
        });
      },
    });
    setGlobalSettings({
      ...originalSettings,
      channelsWorkers: {
        whatsapp: {
          url: `http://127.0.0.1:${worker.port}`,
          token: WORKER_TOKEN,
        },
      },
    });

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-owner', ${OWNER_USER}, ${OWNER}, 'owner', ${now}),
             ('mem-receiver', ${RECEIVER_USER}, ${RECEIVER}, 'owner', ${now})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    credentials = new CredentialStorage(database.db, vault);
    users = new UserStorage(database.db);

    const connect = async (org: string, source: string, externalId: string) => {
      const created = await channels.createConnection({
        organizationId: org,
        source,
        externalId,
        name: `${org} ${source}`,
      });
      if (!created) throw new Error("connection not created");
      return created.connection.id;
    };
    whatsappOrigin = await connect(OWNER, "whatsapp", "+5500000009001");
    slackOrigin = await connect(OWNER, "slack", "T0OWNER");
    ownConnection = await connect(RECEIVER, "whatsapp", "+5500000009002");

    const acme = [{ key: "account", value: "acme" }];
    const copied = (conversation_id: string, message_id: string) => ({
      status: "copied" as const,
      conversation_id,
      message_id,
    });
    await channels.ingest(OWNER, whatsappOrigin, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "client@g.us",
          title: "Client group",
          receiving: false,
          visibility: "external",
          labels: acme,
        },
      },
      {
        type: "conversation.upsert",
        conversation: {
          id: "internal@g.us",
          visibility: "internal",
          labels: acme,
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
      { type: "person.upsert", person: { id: "p-1", name: "Ana Example" } },
      {
        type: "message.upsert",
        message: {
          id: "m-hello",
          conversation_id: "client@g.us",
          author_id: "p-1",
          ts: new Date("2026-11-02T10:00:00Z"),
          text: "proposta enviada",
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-file",
          conversation_id: "client@g.us",
          ts: new Date("2026-11-02T11:00:00Z"),
          text: "comprovante anexado",
          attachments: [
            {
              type: "image/jpeg",
              size: 4,
              path: PHOTO,
              media: copied("client@g.us", "m-file"),
            },
            { name: "elsewhere.pdf", url: "https://files.example/e.pdf" },
            {
              type: "image/jpeg",
              url: "https://files.example/gone.jpg",
              path: "channels/media/whatsapp/client-group/m-file/1.jpg",
              media: copied("client@g.us", "m-file"),
            },
          ],
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-internal",
          conversation_id: "internal@g.us",
          author_id: "p-1",
          ts: new Date("2026-11-02T12:00:00Z"),
          text: "proposta interna",
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-other",
          conversation_id: "other@g.us",
          ts: new Date("2026-11-02T13:00:00Z"),
          text: "proposta de outro cliente",
          attachments: [
            {
              type: "image/jpeg",
              size: 4,
              path: OTHER_PHOTO,
              media: copied("other@g.us", "m-other"),
            },
          ],
        },
      },
    ]);
    // Actions run only on a connection a deployment admin linked to the hub.
    expect(await channels.setSourceLink(OWNER, whatsappOrigin, "admin")).toBe(
      "done",
    );
    await channels.recordAvatar(whatsappOrigin, "p-1", {
      path: AVATAR,
      next_check_at: "2026-11-03T10:00:00.000Z",
    });
    await channels.ingest(OWNER, slackOrigin, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "C0CLIENT",
          visibility: "external",
          labels: acme,
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "s-1",
          conversation_id: "C0CLIENT",
          ts: new Date("2026-11-01T09:00:00Z"),
          text: "proposta no slack",
        },
      },
    ]);
    await channels.ingest(RECEIVER, ownConnection, [
      {
        type: "conversation.upsert",
        conversation: { id: "own@g.us", title: "Own group" },
      },
      {
        type: "message.upsert",
        message: {
          id: "o-1",
          conversation_id: "own@g.us",
          ts: new Date("2026-11-02T10:30:00Z"),
          text: "proposta nossa",
        },
      },
    ]);
    const account = (await channels.listLabels(OWNER)).find(
      (k) => k.key === "account",
    );
    const valueId = (value: string) => {
      const found = account?.values.find((v) => v.value === value);
      if (!found) throw new Error("label missing");
      return found.id;
    };
    acmeValueId = valueId("acme");
    globexValueId = valueId("globex");

    const home = new OrgFs(
      new DevObjectStorage(OWNER, "http://test"),
      new OrgFsEntryStorage(database.db),
      OWNER,
    );
    for (const path of [PHOTO, OTHER_PHOTO, AVATAR]) {
      await home.write("home", path, JPEG, { actor: "system:channels-media" });
    }
    files.route("/", createChannelFilesRoutes());
  });

  beforeEach(() => {
    calls.length = 0;
    keys.clear();
    keys.set(KEY, shareKey(KEY_ID, { labelValueIds: [acmeValueId] }));
    keys.set(
      SEND_KEY,
      shareKey(SEND_KEY_ID, { labelValueIds: [acmeValueId], canSend: true }, [
        ...READ_TOOLS,
        "CHANNELS_ACTION_SEND",
      ]),
    );
  });

  afterAll(async () => {
    setGlobalSettings(originalSettings);
    worker.stop(true);
    await closeTestPgDatabase(database);
    for (const org of [OWNER, RECEIVER]) {
      await rm(`./data/assets/${org}`, { recursive: true, force: true });
    }
  });

  describe("adding it", () => {
    it("refuses a key that doesn't open a channel here", async () => {
      const add = (key: string) => receive(CHANNELS_CONNECTION_ADD, { key });
      const refused = "This key doesn't open a channel here.";
      await expect(add("not-a-key")).rejects.toThrow(refused);

      // A full key of another org is not a share key: it would read it all.
      keys.set("full-key", {
        id: "key_full",
        userId: OWNER_USER,
        permissions: { "*": ["*"] },
        metadata: { organization: { id: OWNER } },
      });
      await expect(add("full-key")).rejects.toThrow(refused);

      keys.set("malformed", shareKey("key_bad", { labelValueIds: "all" }));
      await expect(add("malformed")).rejects.toThrow(refused);

      keys.set("own", {
        ...shareKey("key_own", { labelValueIds: [acmeValueId] }),
        metadata: {
          organization: { id: RECEIVER },
          channelsScope: {
            visibility: "external",
            labelValueIds: [acmeValueId],
          },
        },
      });
      await expect(add("own")).rejects.toThrow(refused);

      keys.set("nothing", shareKey("key_nothing", { labelValueIds: [] }));
      await expect(add("nothing")).rejects.toThrow("no conversations");
      expect(await channels.listVirtualConnections(RECEIVER)).toEqual([]);
    });

    it("needs the right to manage connections", async () => {
      await expect(
        receive(
          CHANNELS_CONNECTION_ADD,
          { key: KEY },
          {
            kind: "apiKey",
            allowlist: { self: READ_TOOLS },
            metadata: {},
          },
        ),
      ).rejects.toThrow("Access denied");
    });

    it("creates one connection per account the key's conversations are in", async () => {
      const { connections } = await receive(CHANNELS_CONNECTION_ADD, {
        key: KEY,
        name: "Client",
      });
      expect(connections.map((c) => c.source).sort()).toEqual([
        "slack",
        "whatsapp",
      ]);
      for (const c of connections) {
        expect(c).toMatchObject({
          name: "Client",
          virtual: true,
          kind: null,
          created_by: RECEIVER_USER,
        });
        expect(c.external_id).toMatch(/^key_[0-9a-f]{24}$/);
      }
      const bySource = new Map(connections.map((c) => [c.source, c]));
      whatsapp = bySource.get("whatsapp")?.id ?? "";
      slack = bySource.get("slack")?.id ?? "";
      expect(bySource.get("whatsapp")?.last_event_at).toBe(
        "2026-11-02T11:00:00.000Z",
      );
    });

    it("stores the key encrypted", async () => {
      const stored = await channels.listVirtualConnections(RECEIVER);
      expect(stored).toHaveLength(2);
      for (const row of stored) {
        expect(row.encryptedKey).not.toContain(KEY);
        expect(await vault.decrypt(row.encryptedKey)).toBe(KEY);
      }
    });

    it("refuses the same key twice", async () => {
      await expect(
        receive(CHANNELS_CONNECTION_ADD, { key: KEY }),
      ).rejects.toThrow("already added");
      expect(await channels.listVirtualConnections(RECEIVER)).toHaveLength(2);
    });
  });

  describe("reading it", () => {
    it("lists it beside the org's own connections, fresh as its newest message", async () => {
      const { connections } = await receive(CHANNELS_CONNECTION_LIST, {});
      expect(connections.map((c) => c.id).sort()).toEqual(
        [ownConnection, slack, whatsapp].sort(),
      );
      const fresh = (id: string) =>
        connections.find((c) => c.id === id)?.last_event_at;
      expect(connections.find((c) => c.id === ownConnection)?.virtual).toBe(
        false,
      );
      expect(fresh(slack)).toBe("2026-11-01T09:00:00.000Z");
      expect(fresh(whatsapp)).toBe("2026-11-02T11:00:00.000Z");
    });

    it("counts only what the key reads", async () => {
      const detail = await receive(CHANNELS_CONNECTION_GET, { id: whatsapp });
      expect(detail.counts).toEqual({
        conversations: 1,
        messages: 2,
        people: 1,
      });
      expect(detail.last_event_at).toBe("2026-11-02T11:00:00.000Z");
      expect(detail.sync).toEqual({
        linked_at: null,
        source_cursor_at: null,
        last_error: null,
      });
      expect(detail.connection.id).toBe(whatsapp);
    });

    it("lists the key's conversations under its own id, with no labels", async () => {
      const { conversations, next_cursor } =
        CHANNELS_CONVERSATION_LIST.outputSchema.parse(
          await receive(CHANNELS_CONVERSATION_LIST, {
            connection_id: whatsapp,
            limit: 50,
          }),
        );
      expect(next_cursor).toBeNull();
      expect(conversations).toEqual([
        expect.objectContaining({
          connection_id: whatsapp,
          id: "client@g.us",
          title: "Client group",
          not_receiving_since: expect.any(String),
          visibility: "internal",
          labels: [],
        }),
      ]);
      expect(await conversationIds(slack)).toEqual(["C0CLIENT"]);
      // The title filter runs on the other side too.
      expect(
        (
          await receive(CHANNELS_CONVERSATION_LIST, {
            connection_id: whatsapp,
            query: "nothing like it",
            limit: 50,
          })
        ).conversations,
      ).toEqual([]);
    });

    it("merges them with the org's own, newest first, a page at a time", async () => {
      const order = ["client@g.us", "own@g.us", "C0CLIENT"];
      expect(await conversationIds()).toEqual(order);
      const walked: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const got = await receive(CHANNELS_CONVERSATION_LIST, {
          limit: 1,
          cursor,
        });
        walked.push(...got.conversations.map((c) => c.id));
        if (!got.next_cursor) break;
        cursor = got.next_cursor;
      }
      expect(walked).toEqual(order);
    });

    it("reads messages with their author, and files as addresses of its own", async () => {
      const { messages } = await receive(CHANNELS_MESSAGE_LIST, {
        connection_id: whatsapp,
        conversation_id: "client@g.us",
        limit: 50,
      });
      expect(messages.map((m) => [m.id, m.connection_id])).toEqual([
        ["m-file", whatsapp],
        ["m-hello", whatsapp],
      ]);
      const [file, hello] = messages;
      expect(hello).toMatchObject({
        author_name: "Ana Example",
        author_avatar_path: null,
        author_avatar_url: fileUrl(whatsapp, "client@g.us", "m-hello", AVATAR),
      });
      expect(file?.attachments).toEqual([
        {
          type: "image/jpeg",
          size: 4,
          url: fileUrl(whatsapp, "client@g.us", "m-file", PHOTO),
          media: {
            status: "copied",
            conversation_id: "client@g.us",
            message_id: "m-file",
          },
        },
        // What the source said of where a file is stays on the other side:
        // one never stored, and one whose stored file is gone.
        { name: "elsewhere.pdf" },
        {
          type: "image/jpeg",
          media: {
            status: "pending",
            conversation_id: "client@g.us",
            message_id: "m-file",
          },
        },
      ]);
    });

    it("finds one conversation by id, and has none that are external", async () => {
      const list = async (input: {
        conversation_id?: string;
        visibility?: "internal" | "external";
      }) =>
        (
          await receive(CHANNELS_CONVERSATION_LIST, {
            connection_id: whatsapp,
            limit: 50,
            ...input,
          })
        ).conversations.map((c) => c.id);
      expect(await list({ conversation_id: "client@g.us" })).toEqual([
        "client@g.us",
      ]);
      expect(await list({ conversation_id: "other@g.us" })).toEqual([]);
      expect(await list({ visibility: "internal" })).toEqual(["client@g.us"]);
      expect(await list({ visibility: "external" })).toEqual([]);
      // Unfiltered by connection, the same holds for the merged list.
      expect(
        (
          await receive(CHANNELS_CONVERSATION_LIST, {
            visibility: "external",
            limit: 50,
          })
        ).conversations,
      ).toEqual([]);
    });

    it("reads nothing outside the key's scope", async () => {
      expect(await messageIds(whatsapp, "internal@g.us")).toEqual([]);
      expect(await messageIds(whatsapp, "other@g.us")).toEqual([]);
      // Neither by naming the other side's connection.
      expect(await messageIds(whatsappOrigin, "client@g.us")).toEqual([]);
      expect(await conversationIds(whatsappOrigin)).toEqual([]);
      await expect(
        receive(CHANNELS_CONNECTION_GET, { id: whatsappOrigin }),
      ).rejects.toThrow("not found");
    });

    it("searches it alone or with the org's own, never past the key", async () => {
      const search = async (connection_id?: string) =>
        (
          await receive(CHANNELS_MESSAGE_SEARCH, {
            query: "proposta",
            connection_id,
            limit: 50,
          })
        ).messages.map((m) => [m.id, m.connection_id]);
      expect(await search(whatsapp)).toEqual([["m-hello", whatsapp]]);
      expect(await search()).toEqual([
        ["o-1", ownConnection],
        ["m-hello", whatsapp],
        ["s-1", slack],
      ]);
    });

    it("keeps the org's labels to the org's own conversations", async () => {
      expect((await receive(CHANNELS_LABEL_LIST, {})).keys).toEqual([]);
      expect(
        (
          await receive(CHANNELS_CONVERSATION_LIST, {
            label_value_ids: [acmeValueId],
            limit: 50,
          })
        ).conversations,
      ).toEqual([]);
    });

    it("leaves the issuing org's own view as it was", async () => {
      const owner = (tool: string) => makeCtx(OWNER, tool);
      const connections = await CHANNELS_CONNECTION_LIST.handler(
        {},
        owner("CHANNELS_CONNECTION_LIST"),
      );
      expect(connections.connections.map((c) => c.id).sort()).toEqual(
        [whatsappOrigin, slackOrigin].sort(),
      );
      const listed = await CHANNELS_CONVERSATION_LIST.handler(
        { limit: 50 },
        owner("CHANNELS_CONVERSATION_LIST"),
      );
      expect(listed.conversations.map((c) => c.id).sort()).toEqual([
        "C0CLIENT",
        "client@g.us",
        "internal@g.us",
        "other@g.us",
      ]);
      // The receiving org's connection ids open nothing over there.
      expect(
        (
          await CHANNELS_MESSAGE_LIST.handler(
            {
              connection_id: ownConnection,
              conversation_id: "own@g.us",
              limit: 50,
            },
            owner("CHANNELS_MESSAGE_LIST"),
          )
        ).messages,
      ).toEqual([]);
    });
  });

  describe("its files", () => {
    it("serves an attachment and an author's picture of a message the key reads", async () => {
      for (const url of [
        fileUrl(whatsapp, "client@g.us", "m-file", PHOTO),
        fileUrl(whatsapp, "client@g.us", "m-hello", AVATAR),
      ]) {
        const res = await fetchFile(url);
        expect(res.status).toBe(200);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cache-control")).toBe("private, max-age=300");
      }
    });

    it("serves one byte range of a file", async () => {
      const url = fileUrl(whatsapp, "client@g.us", "m-file", PHOTO);
      const part = await fetchFile(url, undefined, { range: "bytes=1-2" });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 1-2/4");
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(
        JPEG.subarray(1, 3),
      );
      const past = await fetchFile(url, undefined, { range: "bytes=9-" });
      expect(past.status).toBe(416);
    });

    it("answers 404 for anything else", async () => {
      const refused = [
        // A file of a conversation the key doesn't read, named as it is.
        fileUrl(whatsapp, "other@g.us", "m-other", OTHER_PHOTO),
        // That file, behind a message the key does read.
        fileUrl(whatsapp, "client@g.us", "m-file", OTHER_PHOTO),
        // A message that doesn't hold the file.
        fileUrl(whatsapp, "client@g.us", "m-file", AVATAR),
        fileUrl(whatsapp, "internal@g.us", "m-internal", AVATAR),
        // Another connection of the key, the org's own, the other side's.
        fileUrl(slack, "client@g.us", "m-file", PHOTO),
        fileUrl(ownConnection, "client@g.us", "m-file", PHOTO),
        fileUrl(whatsappOrigin, "client@g.us", "m-file", PHOTO),
        // Not a path channels store files at.
        fileUrl(whatsapp, "client@g.us", "m-file", "reports/q1.pdf"),
        fileUrl(whatsapp, "client@g.us", "m-file", `${PHOTO}/../../x`),
      ];
      for (const url of refused) {
        const res = await fetchFile(url);
        expect([url, res.status]).toEqual([url, 404]);
        expect(await res.json()).toEqual({ error: "Not found" });
      }
    });

    it("needs a caller who reads the org's channels", async () => {
      const url = fileUrl(whatsapp, "client@g.us", "m-file", PHOTO);
      expect((await fetchFile(url, { kind: "anonymous" })).status).toBe(401);
      const noChannels: Principal = {
        kind: "apiKey",
        allowlist: { self: ["ORG_FS_READ"] },
        metadata: {},
      };
      expect((await fetchFile(url, noChannels)).status).toBe(403);
      // A share key this org issued reads none of its virtual connections.
      const localShare: Principal = {
        kind: "apiKey",
        allowlist: { self: READ_TOOLS },
        metadata: {
          channelsScope: { visibility: "external", labelValueIds: ["chlv_x"] },
        },
      };
      expect((await fetchFile(url, localShare)).status).toBe(404);
    });
  });

  describe("when the key stops opening", () => {
    const reads = async () => ({
      conversations: await conversationIds(whatsapp),
      merged: await conversationIds(),
      messages: await messageIds(whatsapp, "client@g.us"),
      search: (
        await receive(CHANNELS_MESSAGE_SEARCH, { query: "proposta", limit: 50 })
      ).messages.map((m) => m.id),
      counts: (await receive(CHANNELS_CONNECTION_GET, { id: whatsapp })).counts,
      activity: (await receive(CHANNELS_CONNECTION_LIST, {})).connections.find(
        (c) => c.id === whatsapp,
      )?.last_event_at,
      file: (await fetchFile(fileUrl(whatsapp, "client@g.us", "m-file", PHOTO)))
        .status,
    });
    const empty = {
      conversations: [],
      merged: ["own@g.us"],
      messages: [],
      search: ["o-1"],
      counts: { conversations: 0, messages: 0, people: 0 },
      activity: null,
      file: 404,
    };

    it("takes a key it just opened as still open for a few seconds, no longer", async () => {
      forgetOpenedShareKeys();
      const list = () =>
        CHANNELS_CONVERSATION_LIST.handler(
          { connection_id: whatsapp, limit: 50 },
          makeCtx(RECEIVER, "CHANNELS_CONVERSATION_LIST"),
        );
      expect((await list()).conversations).toHaveLength(1);
      keys.delete(KEY);
      expect((await list()).conversations).toHaveLength(1);
      forgetOpenedShareKeys();
      expect((await list()).conversations).toEqual([]);
    });

    it("reads empty once the key is revoked, and still lists the channel", async () => {
      keys.delete(KEY);
      expect(await reads()).toEqual(empty);
      expect(
        (await receive(CHANNELS_CONNECTION_LIST, {})).connections.map(
          (c) => c.id,
        ),
      ).toContain(whatsapp);
    });

    it("reads empty once the key is no longer a share key", async () => {
      keys.set(KEY, {
        ...shareKey(KEY_ID, {}),
        metadata: { organization: { id: OWNER } },
      });
      expect(await reads()).toEqual(empty);
    });

    it("follows the key's permissions, tool by tool", async () => {
      keys.set(
        KEY,
        shareKey(KEY_ID, { labelValueIds: [acmeValueId] }, [
          "CHANNELS_CONVERSATION_LIST",
        ]),
      );
      expect(await conversationIds(whatsapp)).toEqual(["client@g.us"]);
      expect(await messageIds(whatsapp, "client@g.us")).toEqual([]);
    });

    it("follows the conversation's visibility and the key's labels", async () => {
      keys.set(KEY, shareKey(KEY_ID, { labelValueIds: [globexValueId] }));
      expect(await conversationIds(whatsapp)).toEqual(["other@g.us"]);
      keys.set(KEY, shareKey(KEY_ID, { labelValueIds: [acmeValueId] }));

      const owner = makeCtx(OWNER, "CHANNELS_CONVERSATION_LABEL");
      const setVisibility = (visibility: "internal" | "external") =>
        CHANNELS_CONVERSATION_LABEL.handler(
          {
            connection_id: whatsappOrigin,
            conversation_id: "client@g.us",
            add: [],
            remove: [],
            visibility,
          },
          owner,
        );
      await setVisibility("internal");
      expect(await conversationIds(whatsapp)).toEqual([]);
      expect(await messageIds(whatsapp, "client@g.us")).toEqual([]);
      expect(
        (await fetchFile(fileUrl(whatsapp, "client@g.us", "m-file", PHOTO)))
          .status,
      ).toBe(404);
      await setVisibility("external");
      expect(await conversationIds(whatsapp)).toEqual(["client@g.us"]);
    });
  });

  describe("what it has none of", () => {
    it("has no token to rotate and no setup actions", async () => {
      await expect(
        receive(CHANNELS_CONNECTION_ROTATE_TOKEN, { id: whatsapp }),
      ).rejects.toThrow("no ingestion token");
      await expect(
        receive(CHANNELS_ACTION_CALL, {
          connection_id: whatsapp,
          tool: "pair_number",
          arguments: {},
        }),
      ).rejects.toThrow("no setup actions");
      expect(await channels.rotateToken(RECEIVER, whatsapp)).toBeNull();
      expect(await channels.setSourceLink(RECEIVER, whatsapp, "admin")).toBe(
        "not_found",
      );
      expect(
        (await channels.listAdminConnections(RECEIVER)).map((c) => c.id),
      ).toEqual([ownConnection]);
      expect(calls).toEqual([]);
    });

    it("can't be shared on: no labels, no visibility, no key of this org reads it", async () => {
      await expect(
        receive(CHANNELS_CONVERSATION_LABEL, {
          connection_id: whatsapp,
          conversation_id: "client@g.us",
          add: [],
          remove: [],
          visibility: "external",
        }),
      ).rejects.toThrow("can't be labeled or shared");
      // The issuing org's label names nothing here.
      await expect(
        receive(CHANNELS_SHARE_KEY_CREATE, {
          name: "onward",
          label_value_ids: [acmeValueId],
        }),
      ).rejects.toThrow("isn't this organization's");

      const localShare: Principal = {
        kind: "apiKey",
        allowlist: { self: READ_TOOLS },
        metadata: {
          channelsScope: {
            visibility: "external",
            labelValueIds: [acmeValueId],
          },
        },
      };
      expect(
        (await receive(CHANNELS_CONNECTION_LIST, {}, localShare)).connections,
      ).toEqual([]);
      expect(
        (
          await receive(
            CHANNELS_CONVERSATION_LIST,
            { connection_id: whatsapp, limit: 50 },
            localShare,
          )
        ).conversations,
      ).toEqual([]);
      expect(
        (
          await receive(
            CHANNELS_MESSAGE_LIST,
            {
              connection_id: whatsapp,
              conversation_id: "client@g.us",
              limit: 50,
            },
            localShare,
          )
        ).messages,
      ).toEqual([]);
      expect(
        (
          await receive(
            CHANNELS_MESSAGE_SEARCH,
            { query: "proposta", limit: 50 },
            localShare,
          )
        ).messages,
      ).toEqual([]);
    });
  });

  describe("sending", () => {
    const send = (
      connectionId: string,
      tool: string,
      args: Record<string, unknown>,
      principal?: Principal,
    ) =>
      receive(
        CHANNELS_ACTION_SEND,
        { connection_id: connectionId, tool, arguments: args },
        principal,
      );
    const actions = async (connectionId: string) =>
      (
        await receive(CHANNELS_ACTION_LIST, { connection_id: connectionId })
      ).actions.map((a) => a.name);

    it("is read-only with a key that only reads", async () => {
      expect(await actions(whatsapp)).toEqual([]);
      await expect(
        send(whatsapp, "send_message", {
          group_jid: "client@g.us",
          text: "hi",
        }),
      ).rejects.toThrow("This channel can't send messages.");
      await expect(
        send(whatsapp, "send_message", {
          group_jid: "client@g.us",
          image_path: "/app/org/home/shots/plan.png",
        }),
      ).rejects.toThrow("This channel can't send messages.");
      await expect(
        send(whatsapp, "bot_say", { chat: "client@g.us", text: "hi" }),
      ).rejects.toThrow("This channel can't send messages.");
      await expect(
        send(whatsapp, "react_message", {
          chat: "client@g.us",
          message_id: "m-hello",
          emoji: "👍",
        }),
      ).rejects.toThrow("This channel can't send messages.");
      expect(calls).toEqual([]);
    });

    describe("with a key that may send", () => {
      let sending: string;

      beforeAll(async () => {
        keys.set(
          SEND_KEY,
          shareKey(
            SEND_KEY_ID,
            { labelValueIds: [acmeValueId], canSend: true },
            [...READ_TOOLS, "CHANNELS_ACTION_SEND"],
          ),
        );
        const { connections } = await receive(CHANNELS_CONNECTION_ADD, {
          key: SEND_KEY,
        });
        sending = connections.find((c) => c.source === "whatsapp")?.id ?? "";
      });

      it("offers only what goes into one conversation", async () => {
        expect(await actions(sending)).toEqual([
          "send_message",
          "bot_say",
          "react_message",
        ]);
      });

      it("says and reacts in a conversation the key reads, as the channel's account", async () => {
        expect(
          await send(sending, "bot_say", {
            chat: "client@g.us",
            text: "on it",
          }),
        ).toEqual({ result: { id: 7, status: "queued" } });
        await send(sending, "react_message", {
          chat: "client@g.us",
          message_id: "m-hello",
          participant: "5500000000001@s.whatsapp.net",
          emoji: "👍",
        });
        expect(calls).toEqual([
          {
            name: "bot_say",
            arguments: {
              chat: "client@g.us",
              text: "on it",
              bot: "+5500000009001",
              _viewer: `${OWNER_USER}@test.com`,
              _on_behalf_of: ASKED_BY,
            },
          },
          {
            name: "react_message",
            arguments: {
              chat: "client@g.us",
              message_id: "m-hello",
              participant: "5500000000001@s.whatsapp.net",
              emoji: "👍",
              bot: "+5500000009001",
              _viewer: `${OWNER_USER}@test.com`,
              _on_behalf_of: ASKED_BY,
            },
          },
        ]);
      });

      it("says and reacts nowhere the key doesn't read, and on no other message", async () => {
        const outside = "That conversation isn't in this channel.";
        for (const chat of ["internal@g.us", "unknown@g.us"]) {
          await expect(
            send(sending, "bot_say", { chat, text: "hi" }),
          ).rejects.toThrow(outside);
          await expect(
            send(sending, "react_message", {
              chat,
              message_id: "m-internal",
              emoji: "👍",
            }),
          ).rejects.toThrow(outside);
        }
        // A message of another conversation, or none at all.
        for (const message_id of ["m-internal", "unknown"]) {
          await expect(
            send(sending, "react_message", {
              chat: "client@g.us",
              message_id,
              emoji: "👍",
            }),
          ).rejects.toThrow("isn't in that conversation");
        }
        await expect(
          send(sending, "react_message", { chat: "client@g.us", emoji: "👍" }),
        ).rejects.toThrow("'message_id' must be a message id");
        // The sending account, a direct chat, a watch.
        await expect(
          send(sending, "bot_say", {
            chat: "client@g.us",
            text: "hi",
            bot: "+5500000000002",
          }),
        ).rejects.toThrow("This channel can't set 'bot'");
        // A file goes only with send_message.
        await expect(
          send(sending, "bot_say", {
            chat: "client@g.us",
            text: "hi",
            image_path: "/app/org/home/shots/plan.png",
          }),
        ).rejects.toThrow("This channel can't set 'image_path'");
        await expect(
          send(sending, "bot_say", {
            chat: "5500000000001@s.whatsapp.net",
            text: "hi",
          }),
        ).rejects.toThrow("doesn't reach");
        await expect(
          send(sending, "wait_for", {
            chat: "client@g.us",
            kind: "permission_request",
            ref: "prq_abcd",
          }),
        ).rejects.toThrow("can only send into a conversation it reads");
        expect(calls).toEqual([]);
      });

      it("sends to a conversation the key reads, as the key's creator", async () => {
        const result = await send(sending, "send_message", {
          group_jid: "client@g.us",
          text: "hello",
          reply_to: "m-hello",
        });
        // Only the outcome comes back, never the sending account.
        expect(result).toEqual({ result: { id: 7, status: "queued" } });
        expect(calls).toEqual([
          {
            name: "send_message",
            arguments: {
              group_jid: "client@g.us",
              text: "hello",
              reply_to: "m-hello",
              // The origin connection's own account, never one named here.
              bot: "+5500000009001",
              source: `share:${SEND_KEY_ID}`,
              _viewer: `${OWNER_USER}@test.com`,
              _on_behalf_of: ASKED_BY,
            },
          },
        ]);
      });

      it("refuses an image sent in base64", async () => {
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            image: Buffer.from(JPEG).toString("base64"),
            mimetype: "image/jpeg",
            text: "the plan",
          }),
        ).rejects.toThrow("Studio doesn't take 'image' in base64");
        expect(calls).toEqual([]);
      });

      it("sends an image by its path in the receiving org's files, never the issuer's", async () => {
        const png = new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
        ]);
        const actor = "system:test";
        await orgFsOf(RECEIVER).write("home", "shots/plan.png", png, { actor });
        // The issuer has a different file at the same path, and one of its own.
        await orgFsOf(OWNER).write("home", "shots/plan.png", JPEG, { actor });
        await orgFsOf(OWNER).write("home", "shots/theirs.jpg", JPEG, { actor });

        await send(sending, "send_message", {
          group_jid: "client@g.us",
          image_path: "/app/org/home/shots/plan.png",
          text: "the plan",
        });
        expect(calls).toEqual([
          {
            name: "send_message",
            arguments: {
              group_jid: "client@g.us",
              text: "the plan",
              image: Buffer.from(png).toString("base64"),
              mimetype: "image/png",
              bot: "+5500000009001",
              source: `share:${SEND_KEY_ID}`,
              _viewer: `${OWNER_USER}@test.com`,
              _on_behalf_of: ASKED_BY,
            },
          },
        ]);
        calls.length = 0;
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            image_path: "shots/theirs.jpg",
          }),
        ).rejects.toThrow("File not found");
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            image_path: "/app/org/home/../../shots/theirs.jpg",
          }),
        ).rejects.toThrow("must be a file in the organization's home folder");
        expect(calls).toEqual([]);
        // The missing file is waited for, in case the sandbox is still writing it.
      }, 15_000);

      it("refuses an image to a conversation the key doesn't read", async () => {
        await expect(
          send(sending, "send_message", {
            group_jid: "internal@g.us",
            image_path: "/app/org/home/shots/plan.png",
          }),
        ).rejects.toThrow("That conversation isn't in this channel.");
        expect(calls).toEqual([]);
      });

      it("sends nothing while the connection it sends through is unlinked", async () => {
        await channels.setSourceLink(OWNER, whatsappOrigin, null);
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            text: "hi",
          }),
        ).rejects.toThrow("This channel can't send messages.");
        expect(await actions(sending)).toEqual([]);
        expect(
          await channels.setSourceLink(OWNER, whatsappOrigin, "admin"),
        ).toBe("done");
        expect(calls).toEqual([]);
      });

      it("says only whether a message the worker failed on may have been sent", async () => {
        for (const [text, told] of [
          ["forbid", "The channel didn't take this message."],
          [
            "break",
            "The channel failed on this message: it may have been sent.",
          ],
        ] as const) {
          const error = await send(sending, "send_message", {
            group_jid: "client@g.us",
            text,
          }).catch((e: Error) => e.message);
          expect(error).toBe(told);
        }
      });

      it("refuses a conversation or a message the key doesn't read", async () => {
        const outside = "That conversation isn't in this channel.";
        for (const group_jid of [
          "internal@g.us",
          "other@g.us",
          "own@g.us",
          "unknown@g.us",
        ]) {
          await expect(
            send(sending, "send_message", { group_jid, text: "hi" }),
          ).rejects.toThrow(outside);
        }
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            text: "hi",
            reply_to: "m-internal",
          }),
        ).rejects.toThrow("isn't in that conversation");
        expect(calls).toEqual([]);
      });

      it("refuses everything but send_message, and any other target", async () => {
        await expect(send(sending, "list_outbox", {})).rejects.toThrow(
          "This channel can only send into a conversation it reads",
        );
        await expect(
          send(sending, "send_message", {
            group_jid: "client@g.us",
            text: "hi",
            account: "+5500000009001",
          }),
        ).rejects.toThrow("This channel can't set 'account'");
        expect(calls).toEqual([]);
      });

      it("needs channels:send in the org that added it", async () => {
        await expect(
          send(
            sending,
            "send_message",
            { group_jid: "client@g.us", text: "hi" },
            { kind: "member", role: "user" },
          ),
        ).rejects.toThrow("Access denied");
        expect(calls).toEqual([]);
      });

      it("stops sending when the key loses the right or is revoked", async () => {
        const args = { group_jid: "client@g.us", text: "hi" };
        const readOnly = "This channel can't send messages.";
        keys.set(
          SEND_KEY,
          shareKey(SEND_KEY_ID, { labelValueIds: [acmeValueId] }, [
            ...READ_TOOLS,
            "CHANNELS_ACTION_SEND",
          ]),
        );
        await expect(send(sending, "send_message", args)).rejects.toThrow(
          readOnly,
        );
        keys.set(
          SEND_KEY,
          shareKey(SEND_KEY_ID, {
            labelValueIds: [acmeValueId],
            canSend: true,
          }),
        );
        await expect(send(sending, "send_message", args)).rejects.toThrow(
          readOnly,
        );
        keys.delete(SEND_KEY);
        await expect(send(sending, "send_message", args)).rejects.toThrow(
          readOnly,
        );
        expect(await actions(sending)).toEqual([]);
        expect(calls).toEqual([]);
      });

      describe("naming only the conversation", () => {
        const sendTo = (tool: string, args: Record<string, unknown>) =>
          receive(CHANNELS_ACTION_SEND, { tool, arguments: args });
        const none = "No channel connection you can send through";

        it("sends through the channel whose key reads it, not the one that only reads", async () => {
          // The read-only channel added first reads the same group.
          expect(await conversationIds(whatsapp)).toContain("client@g.us");
          expect(
            await sendTo("send_message", {
              group_jid: "client@g.us",
              text: "hello",
            }),
          ).toEqual({ result: { id: 7, status: "queued" } });
          expect(calls).toEqual([
            {
              name: "send_message",
              arguments: {
                group_jid: "client@g.us",
                text: "hello",
                bot: "+5500000009001",
                source: `share:${SEND_KEY_ID}`,
                _viewer: `${OWNER_USER}@test.com`,
                _on_behalf_of: ASKED_BY,
              },
            },
          ]);
        });

        it("finds nothing outside the key's scope, nor the org's own unlinked number", async () => {
          for (const group_jid of [
            "internal@g.us",
            "other@g.us",
            "own@g.us",
            "unknown@g.us",
          ]) {
            await expect(
              sendTo("send_message", { group_jid, text: "hi" }),
            ).rejects.toThrow(none);
          }
          expect(calls).toEqual([]);
        });

        it("finds nothing once the key stops sending", async () => {
          keys.set(
            SEND_KEY,
            shareKey(SEND_KEY_ID, { labelValueIds: [acmeValueId] }, [
              ...READ_TOOLS,
              "CHANNELS_ACTION_SEND",
            ]),
          );
          await expect(
            sendTo("send_message", { group_jid: "client@g.us", text: "hi" }),
          ).rejects.toThrow(none);
          keys.delete(SEND_KEY);
          await expect(
            sendTo("send_message", { group_jid: "client@g.us", text: "hi" }),
          ).rejects.toThrow(none);
          expect(calls).toEqual([]);
        });

        it("asks for connection_id when the org's own number is in the group too", async () => {
          expect(
            await channels.setSourceLink(RECEIVER, ownConnection, "admin"),
          ).toBe("done");
          await channels.ingest(RECEIVER, ownConnection, [
            {
              type: "conversation.upsert",
              conversation: { id: "client@g.us" },
            },
          ]);
          try {
            const refusal = await sendTo("send_message", {
              group_jid: "client@g.us",
              text: "hi",
            }).catch((e: Error) => e.message);
            expect(refusal).toContain("pass connection_id");
            expect(refusal).toContain(sending);
            expect(refusal).toContain(ownConnection);
            expect(refusal).not.toContain(whatsapp);
            expect(calls).toEqual([]);
          } finally {
            await channels.setSourceLink(RECEIVER, ownConnection, null);
          }
        });
      });

      describe("in a Cloud API number's customer DM", () => {
        const DM = "5500000000001@s.whatsapp.net";

        beforeAll(async () => {
          await channels.recordSourceAccount(whatsappOrigin, {
            kind: "cloud",
            ownerEmail: null,
          });
          await channels.ingest(OWNER, whatsappOrigin, [
            {
              type: "conversation.upsert",
              conversation: {
                id: DM,
                visibility: "external",
                labels: [{ key: "account", value: "acme" }],
              },
            },
          ]);
        });

        afterAll(async () => {
          await channels.recordSourceAccount(whatsappOrigin, {
            kind: null,
            ownerEmail: null,
          });
        });

        it("sends the founder's tools with no organization: the key's DM is the scope", async () => {
          expect(
            await send(sending, "invite", { chat: DM, phone: "+55 21 9999" }),
          ).toEqual({ result: { id: 7, status: "queued" } });
          await send(sending, "send_message", { group_jid: DM, text: "oi" });
          expect(calls.map((c) => [c.name, c.arguments?._org])).toEqual([
            ["invite", undefined],
            ["send_message", undefined],
          ]);
          expect(calls[0]?.arguments).toEqual({
            chat: DM,
            phone: "+55 21 9999",
            bot: "+5500000009001",
            _viewer: `${OWNER_USER}@test.com`,
            _on_behalf_of: ASKED_BY,
          });
        });

        it("stores a permission request's message as it is sent, from the worker's record of it", async () => {
          const before = process.env[DM_SOURCE_CONNECTION_ENV];
          const text = "https://studio.example.com/permission-request/o/prq_1";
          outbox.push({
            id: 7,
            bot: "+5500000009001",
            group_jid: DM,
            text: `${text}\n\n1. Sim`,
            status: "sent",
            wa_id: "wamid.sent-1",
            sent_at: new Date().toISOString(),
          });
          const stored = () =>
            database.db
              .selectFrom("channels.messages")
              .select(["text", "author_id", "addressed"])
              .where("connection_id", "=", whatsappOrigin)
              .where("external_id", "=", "wamid.sent-1")
              .execute();
          try {
            // Not the deployment's number: nothing is looked up.
            await send(sending, "send_message", { group_jid: DM, text });
            process.env[DM_SOURCE_CONNECTION_ENV] = whatsappOrigin;
            // Nor for a message without a request's link.
            await send(sending, "send_message", { group_jid: DM, text: "oi" });
            expect(calls.map((c) => c.name)).toEqual([
              "send_message",
              "send_message",
            ]);
            expect(await stored()).toEqual([]);
            expect(
              await send(sending, "send_message", { group_jid: DM, text }),
            ).toEqual({ result: { id: 7, status: "queued" } });
            expect(calls.at(-1)?.arguments).toMatchObject({
              account: "+5500000009001",
            });
            expect(await stored()).toEqual([
              { text: `${text}\n\n1. Sim`, author_id: null, addressed: null },
            ]);
          } finally {
            outbox.length = 0;
            if (before === undefined)
              delete process.env[DM_SOURCE_CONNECTION_ENV];
            else process.env[DM_SOURCE_CONNECTION_ENV] = before;
          }
        });

        it("refuses an organization the caller names", async () => {
          for (const [tool, args] of [
            ["invite", { phone: "+55 21 9999" }],
            ["preview_link", { preview_url: "https://p" }],
          ] as const) {
            await expect(
              send(sending, tool, { chat: DM, ...args, _org: "another-org" }),
            ).rejects.toThrow("can't set '_org'");
          }
          expect(calls).toEqual([]);
        });

        it("links a preview in the key's DM with no organization, and hands back the link", async () => {
          expect(
            await send(sending, "preview_link", {
              chat: DM,
              preview_url: "https://p",
            }),
          ).toEqual({ result: { link: "https://w.example/p/abc" } });
          expect(calls.map((c) => c.arguments)).toEqual([
            {
              chat: DM,
              preview_url: "https://p",
              bot: "+5500000009001",
              _viewer: `${OWNER_USER}@test.com`,
              _on_behalf_of: ASKED_BY,
            },
          ]);
        });

        it("says why the worker refused a founder's tool", async () => {
          await expect(
            send(sending, "invite", { chat: DM, phone: "taken" }),
          ).rejects.toThrow("Esse número já tem acesso ao Dex.");
        });

        it("runs the founder's tools only in a DM the key reads: never as another founder", async () => {
          // Another founder's DM, which this key doesn't read.
          const other = "5500000000002@s.whatsapp.net";
          for (const [tool, args] of [
            ["invite", { phone: "+55 21 9999" }],
            [
              "daily_ready",
              {
                image_url: "https://i",
                preview_url: "https://p",
                summary: "s",
              },
            ],
            ["daily_mute", { muted: true }],
            ["preview_link", { preview_url: "https://p" }],
          ] as const) {
            await expect(
              send(sending, tool, { chat: other, ...args }),
            ).rejects.toThrow("That conversation isn't in this channel.");
          }
          await expect(
            send(sending, "daily_mute", { chat: "client@g.us", muted: true }),
          ).rejects.toThrow("doesn't reach");
          expect(calls).toEqual([]);
        });
      });

      describe("in a room of a deco.chat bot", () => {
        const CHAT_KEY = "share-key-plaintext-chat";
        const BOT = "0123456789abcdef";
        const ROOM = "room_client";
        const OTHER_ROOM = "room_other";
        const thread = {
          title: "The report",
          why: "To follow it up",
          text: "Starting",
          client_id: "thread-41",
        };
        /** What answers line 41 of `ROOM`. */
        const ANSWERS = [
          ["send_message", { text: "On it", client_id: "reply-41" }],
          ["open_thread", { from_message_id: "9", ...thread }],
          ["ack", { message_id: "41", status: "doing" }],
        ] as const;
        /** What deco.chat was asked to do. */
        const asked: { path: string; body: unknown }[] = [];
        let roomValueId: string;
        let chat: string;

        const setKey = (canSend: boolean) =>
          keys.set(
            CHAT_KEY,
            shareKey("key_chat", { labelValueIds: [roomValueId], canSend }, [
              ...READ_TOOLS,
              "CHANNELS_ACTION_SEND",
            ]),
          );

        beforeAll(async () => {
          const { id } = await channels.createNativeConnection(OWNER, {
            source: "chat",
            externalId: BOT,
            name: "Example bot",
            kind: "bot",
            createdBy: OWNER_USER,
          });
          await credentials.save(
            { organizationId: OWNER, connectionId: id, purpose: "api" },
            { type: "token", secret: "bot-token-example", createdBy: null },
          );
          // One bot in two customers' rooms, each with a line sent to it.
          for (const [room, line, account] of [
            [ROOM, "41", "initech"],
            [OTHER_ROOM, "42", "globex"],
          ] as const) {
            await channels.ingest(OWNER, id, [
              {
                type: "conversation.upsert",
                conversation: {
                  id: room,
                  visibility: "external",
                  labels: [{ key: "account", value: account }],
                },
              },
              {
                type: "message.upsert",
                message: {
                  id: line,
                  conversation_id: room,
                  ts: new Date("2026-11-05T10:00:00Z"),
                  text: "@bot the report, please",
                },
              },
            ]);
          }
          roomValueId =
            (await channels.listLabels(OWNER))
              .flatMap((k) => k.values)
              .find((v) => v.value === "initech")?.id ?? "";
          setKey(true);
          const { connections } = await receive(CHANNELS_CONNECTION_ADD, {
            key: CHAT_KEY,
          });
          chat = connections[0]?.id ?? "";

          const answers: Record<string, unknown> = {
            post: { ok: true, id: 9, repeat: true },
            thread: { ok: true, thread: "t_example", created: true, id: 10 },
            ack: { ok: true },
          };
          __setDecoChatForTesting({
            fetch: async (url, init) => {
              const path = new URL(url).pathname;
              asked.push({ path, body: JSON.parse(String(init?.body)) });
              return Response.json(answers[path.split("/").at(-1) ?? ""]);
            },
          });
        });

        beforeEach(() => {
          setKey(true);
          asked.length = 0;
        });

        afterAll(() => __setDecoChatForTesting(null));

        it("answers as the owner does: a line, its thread, and the line it works on", async () => {
          expect(await actions(chat)).toEqual(ANSWERS.map(([tool]) => tool));
          const results: unknown[] = [];
          for (const [tool, args] of ANSWERS) {
            const sent = { conversation_id: ROOM, ...args };
            results.push((await send(chat, tool, sent)).result);
          }
          expect(results).toEqual([
            { ok: true, id: "9", repeat: true },
            { ok: true, thread: "t_example", created: true, id: "10" },
            { ok: true, status: "doing" },
          ]);
          const room = `/bot/${BOT}/rooms/${ROOM}`;
          expect(asked).toEqual([
            {
              path: `${room}/post`,
              body: { text: "On it", client_id: "reply-41" },
            },
            { path: `${room}/thread`, body: { from_message_id: 9, ...thread } },
            { path: `${room}/ack`, body: { message_id: 41, status: "doing" } },
          ]);
        });

        it("refuses each of them in a room the key doesn't read, and an ack on that room's line", async () => {
          for (const [tool, args] of ANSWERS) {
            await expect(
              send(chat, tool, { conversation_id: OTHER_ROOM, ...args }),
            ).rejects.toThrow("That conversation isn't in this channel.");
          }
          await expect(
            send(chat, "ack", {
              conversation_id: ROOM,
              message_id: "42",
              status: "doing",
            }),
          ).rejects.toThrow("isn't in that conversation");
          expect(asked).toEqual([]);
        });

        it("refuses each of them with a key that only reads", async () => {
          setKey(false);
          expect(await actions(chat)).toEqual([]);
          for (const [tool, args] of ANSWERS) {
            await expect(
              send(chat, tool, { conversation_id: ROOM, ...args }),
            ).rejects.toThrow("This channel can't send messages.");
          }
          expect(asked).toEqual([]);
        });
      });
    });
  });

  describe("opening a key outside a request", () => {
    // How a scheduled agent's context builds its auth: no headers, the
    // member's role, and the database (`automation-context.ts`).
    const verified = {
      valid: true,
      key: {
        id: KEY_ID,
        referenceId: OWNER_USER,
        permissions: { self: READ_TOOLS },
        metadata: { organization: { id: OWNER } },
      },
    };
    const auth = (result: unknown) =>
      ({ api: { verifyApiKey: async () => result } }) as never;
    const background = (result: unknown, withDb = true) =>
      createBoundAuthClient({
        auth: auth(result),
        headers: new Headers(),
        role: "owner",
        userId: RECEIVER_USER,
        ...(withDb ? { db: database.db } : {}),
      });

    it("verifies a key with the database at hand", async () => {
      expect(await background(verified).apiKey.verify(KEY)).toEqual({
        id: KEY_ID,
        userId: OWNER_USER,
        permissions: { self: READ_TOOLS },
        metadata: { organization: { id: OWNER } },
      });
    });

    it("opens nothing for an invalid key or without a database", async () => {
      expect(
        await background({ valid: false, key: null }).apiKey.verify(KEY),
      ).toBeNull();
      expect(await background(verified, false).apiKey.verify(KEY)).toBeNull();
    });
  });

  it("reads a conversation a label rule shares, whole, until the rule goes", async () => {
    const meeting = "meeting@g.us";
    await channels.ingest(OWNER, whatsappOrigin, [
      {
        type: "conversation.upsert",
        conversation: {
          id: meeting,
          title: "Weekly",
          participants: [
            { email: "host@studio.example" },
            { email: "ana@acme.example" },
          ],
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-meeting",
          conversation_id: meeting,
          ts: new Date("2026-11-04T10:00:00Z"),
          text: "transcript",
        },
      },
    ]);
    const before = await conversationIds(whatsapp);
    expect(before).not.toContain(meeting);
    expect(await messageIds(whatsapp, meeting)).toEqual([]);

    const save = (confirm_sharing?: string) =>
      CHANNELS_LABEL_RULE_SAVE.handler(
        {
          connection_id: whatsappOrigin,
          kind: "email_domain",
          value: "@ACME.example",
          label_value_id: acmeValueId,
          confirm_sharing,
        },
        makeCtx(OWNER, "CHANNELS_LABEL_RULE_SAVE"),
      );
    // Until the person agrees to that conversation, nothing is shared.
    const asked = await save();
    expect(asked.id).toBeNull();
    expect(asked.to_share?.conversations).toEqual([
      { id: meeting, title: "Weekly" },
    ]);
    expect(await conversationIds(whatsapp)).toEqual(before);
    const { id, to_share } = await save(asked.to_share?.confirm);
    if (!id) throw new Error("rule not saved");
    expect(to_share).toBeNull();
    expect((await conversationIds(whatsapp)).sort()).toEqual(
      [...before, meeting].sort(),
    );
    expect(await messageIds(whatsapp, meeting)).toEqual(["m-meeting"]);

    // The receiving org has no say in it, on its own copy or the origin.
    await expect(
      receive(CHANNELS_LABEL_RULE_SAVE, {
        connection_id: whatsapp,
        kind: "email_domain",
        value: "acme.example",
        label_value_id: acmeValueId,
      }),
    ).rejects.toThrow("has no label rules");
    for (const connection_id of [whatsapp, whatsappOrigin]) {
      expect(
        await receive(CHANNELS_LABEL_RULE_LIST, { connection_id }),
      ).toEqual({ rules: [], shares: [] });
      expect(
        await receive(CHANNELS_LABEL_RULE_DELETE, { connection_id, id }),
      ).toEqual({ deleted: false });
    }

    expect(
      await CHANNELS_LABEL_RULE_DELETE.handler(
        { connection_id: whatsappOrigin, id },
        makeCtx(OWNER, "CHANNELS_LABEL_RULE_DELETE"),
      ),
    ).toEqual({ deleted: true });
    expect(await conversationIds(whatsapp)).toEqual(before);
    expect(await messageIds(whatsapp, meeting)).toEqual([]);
  });

  it("told the receiving org nothing that names the other side", () => {
    const forbidden = [
      OWNER,
      whatsappOrigin,
      slackOrigin,
      acmeValueId,
      globexValueId,
      "acme",
      "globex",
      KEY,
      KEY_ID,
      SEND_KEY,
      SEND_KEY_ID,
      `${OWNER_USER}@test.com`,
      `"${OWNER_USER}"`,
      "+5500000009001",
      "T0OWNER",
      "files.example",
      "banned",
      `${OWNER} whatsapp`,
      "hidden",
    ];
    expect(told.length).toBeGreaterThan(40);
    for (const said of told) {
      for (const secret of forbidden) {
        expect(said.includes(secret) ? [secret, said] : null).toBeNull();
      }
    }
  });

  it("deleting it removes the stored key, the files copied here for it, and nothing on the other side", async () => {
    const home = orgFsOf(RECEIVER);
    const copies = `channels/shared/${whatsapp}`;
    await home.write("home", `${copies}/client~40g.us/m-1/a.jpg`, "a photo", {
      actor: RECEIVER_USER,
    });
    expect(await receive(CHANNELS_CONNECTION_DELETE, { id: whatsapp })).toEqual(
      { deleted: true },
    );
    expect(await home.entryKinds("home", [copies])).toEqual(new Map());
    expect(
      (await channels.listVirtualConnections(RECEIVER)).map((c) => c.id),
    ).not.toContain(whatsapp);
    expect(
      (
        await channels.listMessages(OWNER, {
          connectionId: whatsappOrigin,
          conversationId: "client@g.us",
          limit: 50,
        })
      ).messages,
    ).toHaveLength(2);
  });
});
