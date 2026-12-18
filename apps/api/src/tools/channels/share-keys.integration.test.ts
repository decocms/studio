import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { apiKey } from "@better-auth/api-key";
import { organization } from "better-auth/plugins";
import { sql } from "kysely";
import {
  apiKeyForSessionCall,
  checkApiKeyPermission,
} from "../../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import { mintRunScopeGrant } from "../../core/run-scope";
import { mintSignedGrant } from "../../core/signed-grant";
import { createBoundAuthClient } from "../../core/context-factory";
import type {
  BetterAuthInstance,
  BoundAuthClient,
  StudioContext,
} from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import type { Permission } from "../../storage/types";
import { API_KEY_UPDATE } from "../apiKeys/update";
import {
  CHANNELS_CONNECTION_DELETE,
  CHANNELS_CONNECTION_LIST,
  CHANNELS_CONVERSATION_LABEL,
  CHANNELS_CONVERSATION_LIST,
  CHANNELS_LABEL_CREATE,
  CHANNELS_MESSAGE_LIST,
  CHANNELS_MESSAGE_SEARCH,
  CHANNELS_SHARE_KEY_CREATE,
  CHANNELS_SHARE_KEY_LIST,
  CHANNELS_SHARE_KEY_REVOKE,
} from "./index";
import { API_KEY_SCHEMA_OPTIONS } from "../../auth/schema-options";

/**
 * Share keys through the tools: a key with `metadata.channelsScope` reads
 * only external conversations with one of its labels and can't change
 * anything, whatever its permission list says.
 */

const ORG_ID = "org_123";
const USER_ID = "user_1";

type Principal =
  | { kind: "member"; role: string }
  | {
      kind: "apiKey";
      allowlist: Permission;
      metadata?: Record<string, unknown>;
    };

describe("channels share keys", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let connectionId: string;
  let acmeValueId: string;
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];

  /** The caller's own share key, as the bound auth client returns it. */
  const ownShareKey = {
    id: "key_share",
    name: "share",
    userId: USER_ID,
    metadata: {
      organization: { id: ORG_ID },
      channelsScope: { labelValueIds: ["chlv_x"], visibility: "external" },
    },
  };

  function makeCtx(toolName: string, principal: Principal): StudioContext {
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
      apiKey: {
        get: async (keyId: string) =>
          keyId === ownShareKey.id ? ownShareKey : null,
        update: async (data: Record<string, unknown>) => {
          updated.push(data);
          return {
            id: "key_share",
            name: data.name,
            userId: USER_ID,
            permissions: {},
            expiresAt: null,
            createdAt: new Date(),
          };
        },
        create: async (data: Record<string, unknown>) => {
          created.push(data);
          return {
            id: "key_1",
            name: data.name,
            key: "sk_test",
            expiresAt: null,
          };
        },
      },
    } as unknown as BoundAuthClient;
    return {
      auth: {
        user: { id: USER_ID, role },
        ...(principal.kind === "apiKey"
          ? {
              apiKey: {
                id: "key_1",
                name: "share",
                userId: USER_ID,
                metadata: principal.metadata,
              },
            }
          : {}),
      },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        USER_ID,
        toolName,
        boundAuth,
        role,
        "self",
        undefined,
        ORG_ID,
      ),
      boundAuth,
      storage: { channels, organizationSettings },
    } as unknown as StudioContext;
  }

  const owner: Principal = { kind: "member", role: "owner" };
  const shareKey = (labelValueIds: string[] | unknown): Principal => ({
    kind: "apiKey",
    allowlist: { "*": ["*"] },
    metadata: { channelsScope: { labelValueIds, visibility: "external" } },
  });

  const listIds = async (principal: Principal) =>
    (
      await CHANNELS_CONVERSATION_LIST.handler(
        { connection_id: connectionId, limit: 50 },
        makeCtx("CHANNELS_CONVERSATION_LIST", principal),
      )
    ).conversations
      .map((c) => c.id)
      .sort();

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-share', ${USER_ID}, ${ORG_ID}, 'owner', ${new Date().toISOString()})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    await organizationSettings.upsert(ORG_ID, {
      flags: { channels_enabled: true },
    });
    const own = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: "+5500000009001",
    });
    if (!own) throw new Error("connection not created");
    connectionId = own.connection.id;
    await channels.ingest(ORG_ID, connectionId, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "client-group",
          visibility: "external",
          labels: [{ key: "account", value: "acme" }],
        },
      },
      {
        type: "conversation.upsert",
        conversation: {
          id: "internal-about-client",
          visibility: "internal",
          labels: [{ key: "account", value: "acme" }],
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m1",
          conversation_id: "internal-about-client",
          ts: new Date("2026-11-01T10:00:00Z"),
          text: "renovação interna",
        },
      },
    ]);
    const value = (await channels.listLabels(ORG_ID))
      .find((k) => k.key === "account")
      ?.values.find((v) => v.value === "acme");
    if (!value) throw new Error("label missing");
    acmeValueId = value.id;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("the owning org reads internal and external", async () => {
    expect(await listIds(owner)).toEqual([
      "client-group",
      "internal-about-client",
    ]);
  });

  it("a share key reads only the external conversation with its label", async () => {
    expect(await listIds(shareKey([acmeValueId]))).toEqual(["client-group"]);
    const found = await CHANNELS_MESSAGE_SEARCH.handler(
      { query: "renovação", limit: 10 },
      makeCtx("CHANNELS_MESSAGE_SEARCH", shareKey([acmeValueId])),
    );
    expect(found.messages).toEqual([]);
  });

  it("an author's picture path goes to the org while the file is there, never to a share key", async () => {
    const path = "channels/avatars/whatsapp/p-1";
    await channels.ingest(ORG_ID, connectionId, [
      { type: "person.upsert", person: { id: "p-1", name: "Ana Example" } },
      {
        type: "message.upsert",
        message: {
          id: "m-photo",
          conversation_id: "client-group",
          author_id: "p-1",
          ts: new Date("2026-11-02T10:00:00Z"),
          text: "orçamento aprovado",
        },
      },
    ]);
    await channels.recordAvatar(connectionId, "p-1", {
      path,
      next_check_at: "2026-11-03T10:00:00.000Z",
    });
    const asked: string[][] = [];
    const paths = async (principal: Principal, live: string[]) => {
      const ctx = {
        ...makeCtx("CHANNELS_MESSAGE_LIST", principal),
        orgFs: {
          filesExist: async (volume: string, wanted: string[]) => {
            asked.push([volume, ...wanted]);
            return new Set(live);
          },
        },
      } as unknown as StudioContext;
      const listed = await CHANNELS_MESSAGE_LIST.handler(
        {
          connection_id: connectionId,
          conversation_id: "client-group",
          limit: 10,
        },
        ctx,
      );
      const found = await CHANNELS_MESSAGE_SEARCH.handler(
        { query: "orçamento", limit: 10 },
        {
          ...ctx,
          access: makeCtx("CHANNELS_MESSAGE_SEARCH", principal).access,
        },
      );
      return [...listed.messages, ...found.messages].map((m) => [
        m.id,
        m.author_avatar_path,
      ]);
    };
    expect(await paths(owner, [path])).toEqual([
      ["m-photo", path],
      ["m-photo", path],
    ]);
    // Removed from the org's files since: no path to a file that isn't there.
    expect(await paths(owner, [])).toEqual([
      ["m-photo", null],
      ["m-photo", null],
    ]);
    expect(asked).toEqual(Array(4).fill(["home", path]));
    expect(await paths(shareKey([acmeValueId]), [path])).toEqual([
      ["m-photo", null],
      ["m-photo", null],
    ]);
    // A share key's scope is channels: the org's files aren't even looked at.
    expect(asked).toHaveLength(4);
  });

  it("an attachment's path goes to the org while the file is there, never to a share key", async () => {
    const path = "channels/media/whatsapp/client-group/m-file/0.jpg";
    const media = {
      status: "pending" as const,
      conversation_id: "client-group",
      message_id: "m-file",
    };
    await channels.ingest(ORG_ID, connectionId, [
      {
        type: "message.upsert",
        message: {
          id: "m-file",
          conversation_id: "client-group",
          ts: new Date("2026-11-02T11:00:00Z"),
          text: "comprovante anexado",
          attachments: [
            { type: "image/jpeg", size: 10, path, media },
            { name: "elsewhere.pdf", url: "https://files.example/e.pdf" },
          ],
        },
      },
    ]);
    const asked: string[][] = [];
    const attachments = async (principal: Principal, live: string[]) => {
      const ctx = {
        ...makeCtx("CHANNELS_MESSAGE_SEARCH", principal),
        orgFs: {
          filesExist: async (volume: string, wanted: string[]) => {
            asked.push([volume, ...wanted]);
            return new Set(live);
          },
        },
      } as unknown as StudioContext;
      const found = await CHANNELS_MESSAGE_SEARCH.handler(
        { query: "comprovante", limit: 10 },
        ctx,
      );
      return found.messages.map((m) => m.attachments);
    };
    const elsewhere = {
      name: "elsewhere.pdf",
      url: "https://files.example/e.pdf",
    };
    // There now, though the event came before the upload: the file decides.
    expect(await attachments(owner, [path])).toEqual([
      [
        {
          type: "image/jpeg",
          size: 10,
          path,
          media: { ...media, status: "copied" },
        },
        elsewhere,
      ],
    ]);
    expect(await attachments(owner, [])).toEqual([
      [{ type: "image/jpeg", size: 10, media }, elsewhere],
    ]);
    expect(asked).toEqual(Array(2).fill(["home", path]));
    // A share key's scope is channels: no path, and the org's files aren't asked.
    expect(await attachments(shareKey([acmeValueId]), [path])).toEqual([
      [{ type: "image/jpeg", size: 10, media }, elsewhere],
    ]);
    expect(asked).toHaveLength(2);
  });

  it("a malformed scope reads nothing instead of everything", async () => {
    expect(await listIds(shareKey("not-a-list"))).toEqual([]);
  });

  it("a share key can't change anything, even with a wildcard allowlist", async () => {
    const key = shareKey([acmeValueId]);
    await expect(
      CHANNELS_CONNECTION_DELETE.handler(
        { id: connectionId },
        makeCtx("CHANNELS_CONNECTION_DELETE", key),
      ),
    ).rejects.toThrow("can only read");
    await expect(
      CHANNELS_LABEL_CREATE.handler(
        { key: "account", value: "other" },
        makeCtx("CHANNELS_LABEL_CREATE", key),
      ),
    ).rejects.toThrow("can only read");
    await expect(
      CHANNELS_CONVERSATION_LABEL.handler(
        {
          connection_id: connectionId,
          conversation_id: "internal-about-client",
          add: [],
          remove: [],
          visibility: "external",
        },
        makeCtx("CHANNELS_CONVERSATION_LABEL", key),
      ),
    ).rejects.toThrow("can only read");
  });

  it("creates a key with only the read tools and the scope in its metadata", async () => {
    const result = await CHANNELS_SHARE_KEY_CREATE.handler(
      { name: "acme reads", label_value_ids: [acmeValueId, acmeValueId] },
      makeCtx("CHANNELS_SHARE_KEY_CREATE", owner),
    );
    expect(result.key).toBe("sk_test");
    const data = created.at(-1);
    expect(data?.permissions).toEqual({
      self: [
        "CHANNELS_CONNECTION_LIST",
        "CHANNELS_CONNECTION_GET",
        "CHANNELS_CONVERSATION_LIST",
        "CHANNELS_MESSAGE_LIST",
        "CHANNELS_MESSAGE_SEARCH",
        "CHANNELS_LABEL_LIST",
        "CHANNELS_MESSAGE_FEED",
      ],
    });
    expect(data?.metadata).toMatchObject({
      channelsScope: { labelValueIds: [acmeValueId], visibility: "external" },
    });
    expect(data?.metadata).not.toHaveProperty("channelsScope.canSend");
    expect(data?.metadata).not.toHaveProperty("channelsScope.events");
  });

  it("creates a key that starts automations only when asked to", async () => {
    await CHANNELS_SHARE_KEY_CREATE.handler(
      { name: "acme events", label_value_ids: [acmeValueId], events: true },
      makeCtx("CHANNELS_SHARE_KEY_CREATE", owner),
    );
    const data = created.at(-1);
    expect(data?.metadata).toMatchObject({
      channelsScope: {
        labelValueIds: [acmeValueId],
        visibility: "external",
        events: true,
      },
    });
    expect(data?.metadata).not.toHaveProperty("channelsScope.canSend");
    expect(data?.permissions).toEqual({
      self: [
        "CHANNELS_CONNECTION_LIST",
        "CHANNELS_CONNECTION_GET",
        "CHANNELS_CONVERSATION_LIST",
        "CHANNELS_MESSAGE_LIST",
        "CHANNELS_MESSAGE_SEARCH",
        "CHANNELS_LABEL_LIST",
        "CHANNELS_MESSAGE_FEED",
      ],
    });
  });

  it("creates a key that also sends only when asked to", async () => {
    await CHANNELS_SHARE_KEY_CREATE.handler(
      { name: "acme writes", label_value_ids: [acmeValueId], can_send: true },
      makeCtx("CHANNELS_SHARE_KEY_CREATE", owner),
    );
    const data = created.at(-1);
    expect(data?.permissions).toEqual({
      self: [
        "CHANNELS_CONNECTION_LIST",
        "CHANNELS_CONNECTION_GET",
        "CHANNELS_CONVERSATION_LIST",
        "CHANNELS_MESSAGE_LIST",
        "CHANNELS_MESSAGE_SEARCH",
        "CHANNELS_LABEL_LIST",
        "CHANNELS_ACTION_SEND",
        "CHANNELS_MESSAGE_FEED",
      ],
    });
    expect(data?.metadata).toMatchObject({
      channelsScope: {
        labelValueIds: [acmeValueId],
        visibility: "external",
        canSend: true,
      },
    });
  });

  it("a creator who can't send can't create a key that sends", async () => {
    const reader: Principal = {
      kind: "apiKey",
      allowlist: {
        self: [
          "CHANNELS_SHARE_KEY_CREATE",
          "CHANNELS_CONNECTION_LIST",
          "CHANNELS_CONNECTION_GET",
          "CHANNELS_CONVERSATION_LIST",
          "CHANNELS_MESSAGE_LIST",
          "CHANNELS_MESSAGE_SEARCH",
          "CHANNELS_LABEL_LIST",
        ],
      },
    };
    const before = created.length;
    await expect(
      CHANNELS_SHARE_KEY_CREATE.handler(
        { name: "sends", label_value_ids: [acmeValueId], can_send: true },
        makeCtx("CHANNELS_SHARE_KEY_CREATE", reader),
      ),
    ).rejects.toThrow("Insufficient privileges");
    expect(created).toHaveLength(before);
    await CHANNELS_SHARE_KEY_CREATE.handler(
      { name: "reads", label_value_ids: [acmeValueId] },
      makeCtx("CHANNELS_SHARE_KEY_CREATE", reader),
    );
    expect(created).toHaveLength(before + 1);
    // Its allowlist has no feed: neither does the key it creates.
    expect(created.at(-1)?.permissions).toEqual({
      self: [
        "CHANNELS_CONNECTION_LIST",
        "CHANNELS_CONNECTION_GET",
        "CHANNELS_CONVERSATION_LIST",
        "CHANNELS_MESSAGE_LIST",
        "CHANNELS_MESSAGE_SEARCH",
        "CHANNELS_LABEL_LIST",
      ],
    });
  });

  it("refuses label values that aren't the org's", async () => {
    await expect(
      CHANNELS_SHARE_KEY_CREATE.handler(
        { name: "bad", label_value_ids: ["chlv_missing"] },
        makeCtx("CHANNELS_SHARE_KEY_CREATE", owner),
      ),
    ).rejects.toThrow("isn't this organization's");
  });

  it("a member role without channels:share can't create one", async () => {
    await expect(
      CHANNELS_SHARE_KEY_CREATE.handler(
        { name: "user", label_value_ids: [acmeValueId] },
        makeCtx("CHANNELS_SHARE_KEY_CREATE", { kind: "member", role: "user" }),
      ),
    ).rejects.toThrow();
  });

  it("a share key sees which channel a connection is, not its account or name", async () => {
    const { connections } = await CHANNELS_CONNECTION_LIST.handler(
      {},
      makeCtx("CHANNELS_CONNECTION_LIST", shareKey([acmeValueId])),
    );
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      source: "whatsapp",
      external_id: "",
      name: null,
      created_by: null,
    });
  });

  it("labeling needs channels:share: the built-in user can't expose a conversation", async () => {
    await expect(
      CHANNELS_CONVERSATION_LABEL.handler(
        {
          connection_id: connectionId,
          conversation_id: "internal-about-client",
          add: [],
          remove: [],
          visibility: "external",
        },
        makeCtx("CHANNELS_CONVERSATION_LABEL", {
          kind: "member",
          role: "user",
        }),
      ),
    ).rejects.toThrow();
    expect(await listIds(shareKey([acmeValueId]))).toEqual(["client-group"]);
  });

  it("editing a share key through API_KEY_UPDATE keeps its scope", async () => {
    await API_KEY_UPDATE.handler(
      { keyId: "key_share", name: "renamed", metadata: { note: "x" } },
      makeCtx("API_KEY_UPDATE", owner),
    );
    expect(updated.at(-1)?.metadata).toMatchObject({
      note: "x",
      channelsScope: { labelValueIds: ["chlv_x"], visibility: "external" },
    });
    await API_KEY_UPDATE.handler(
      {
        keyId: "key_share",
        metadata: {
          channelsScope: { labelValueIds: [], visibility: "external" },
        },
      },
      makeCtx("API_KEY_UPDATE", owner),
    );
    expect(updated.at(-1)?.metadata).toMatchObject({
      channelsScope: { labelValueIds: ["chlv_x"], visibility: "external" },
    });
  });

  it("an untitled DM shows as the other person, with their picture for the org only", async () => {
    const dms = await channels.createConnection({
      organizationId: ORG_ID,
      source: "gchat",
      externalId: "100",
      name: "Me Example",
    });
    if (!dms) throw new Error("connection not created");
    const id = dms.connection.id;
    const path = "channels/avatars/gchat/users~2F200";
    const say = (conversation: string, msg: string, author: string) => ({
      type: "message.upsert" as const,
      message: {
        id: msg,
        conversation_id: conversation,
        author_id: author,
        ts: new Date(`2026-11-0${msg.slice(-1)}T10:00:00Z`),
        text: "olá",
      },
    });
    await channels.ingest(ORG_ID, id, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "spaces/dm-1",
          kind: "direct_message",
          visibility: "external",
          labels: [{ key: "account", value: "acme" }],
        },
      },
      {
        type: "conversation.upsert",
        conversation: { id: "spaces/group-1", kind: "group_chat" },
      },
      {
        type: "conversation.upsert",
        conversation: { id: "spaces/space-1", kind: "space", title: "Design" },
      },
      {
        type: "person.upsert",
        person: { id: "users/100", name: "Me Example" },
      },
      {
        type: "person.upsert",
        person: { id: "users/200", name: "Ana Example" },
      },
      {
        type: "person.upsert",
        person: { id: "users/300", name: "Bruno Example" },
      },
      say("spaces/dm-1", "m-1", "users/100"),
      say("spaces/dm-1", "m-2", "users/200"),
      say("spaces/group-1", "m-3", "users/200"),
      say("spaces/group-1", "m-4", "users/300"),
      say("spaces/group-1", "m-5", "users/100"),
      say("spaces/space-1", "m-6", "users/300"),
    ]);
    await channels.recordAvatar(id, "users/200", {
      path,
      next_check_at: "2026-12-01T10:00:00.000Z",
    });
    const list = async (principal: Principal) => {
      const ctx = {
        ...makeCtx("CHANNELS_CONVERSATION_LIST", principal),
        orgFs: { filesExist: async () => new Set([path]) },
      } as unknown as StudioContext;
      const { conversations } = await CHANNELS_CONVERSATION_LIST.handler(
        { connection_id: id, limit: 50 },
        ctx,
      );
      return conversations.map((c) => [
        c.id,
        c.title,
        c.display_title,
        c.display_avatar_path,
      ]);
    };
    expect(await list(owner)).toEqual([
      ["spaces/space-1", "Design", "Design", null],
      ["spaces/group-1", null, "Ana Example, Bruno Example", null],
      ["spaces/dm-1", null, "Ana Example", path],
    ]);
    // A share key reads the name (it reads the messages) but no org file.
    expect(await list(shareKey([acmeValueId]))).toEqual([
      ["spaces/dm-1", null, "Ana Example", null],
    ]);
  });

  it("lists a conversation's labels with who keeps them, and filters by visibility and id", async () => {
    const external = await CHANNELS_CONVERSATION_LIST.handler(
      { connection_id: connectionId, visibility: "external", limit: 50 },
      makeCtx("CHANNELS_CONVERSATION_LIST", owner),
    );
    expect(external.conversations.map((c) => c.id)).toEqual(["client-group"]);
    expect(external.conversations[0]?.labels).toMatchObject([
      { key: "account", value: "acme", source: "ingest" },
    ]);
    const one = await CHANNELS_CONVERSATION_LIST.handler(
      {
        connection_id: connectionId,
        conversation_id: "internal-about-client",
        limit: 50,
      },
      makeCtx("CHANNELS_CONVERSATION_LIST", owner),
    );
    expect(one.conversations.map((c) => c.id)).toEqual([
      "internal-about-client",
    ]);
    // A share key asking for a conversation outside its scope gets nothing.
    const hidden = await CHANNELS_CONVERSATION_LIST.handler(
      {
        connection_id: connectionId,
        conversation_id: "internal-about-client",
        limit: 50,
      },
      makeCtx("CHANNELS_CONVERSATION_LIST", shareKey([acmeValueId])),
    );
    expect(hidden.conversations).toEqual([]);
  });

  it("a share key can't list or revoke share keys, and a member without channels:share can't either", async () => {
    const key = shareKey([acmeValueId]);
    await expect(
      CHANNELS_SHARE_KEY_LIST.handler(
        {},
        makeCtx("CHANNELS_SHARE_KEY_LIST", key),
      ),
    ).rejects.toThrow("can only read");
    await expect(
      CHANNELS_SHARE_KEY_REVOKE.handler(
        { id: "key_share" },
        makeCtx("CHANNELS_SHARE_KEY_REVOKE", key),
      ),
    ).rejects.toThrow("can only read");
    await expect(
      CHANNELS_SHARE_KEY_LIST.handler(
        {},
        makeCtx("CHANNELS_SHARE_KEY_LIST", { kind: "member", role: "user" }),
      ),
    ).rejects.toThrow();
  });

  /**
   * The same tools with the real bound auth client and a real Better Auth, for
   * the callers it holds no session for: the Studio CLI's MCP OAuth token, and
   * an API key with the tools in its allowlist.
   */
  describe("a run key's conversation scope", () => {
    const inAnHour = () => Date.now() + 3_600_000;
    const runKey = (runScope: unknown): Principal => ({
      kind: "apiKey",
      allowlist: { "*": ["*"] },
      metadata: { runScope },
    });
    const internalOnly = () =>
      runKey(
        mintRunScopeGrant(
          {
            conversations: [
              { connectionId, conversationId: "internal-about-client" },
            ],
            canSend: false,
          },
          ORG_ID,
          inAnHour(),
        ),
      );

    it("a run key without one reads as today", async () => {
      expect(
        await listIds({ kind: "apiKey", allowlist: { "*": ["*"] } }),
      ).toEqual(["client-group", "internal-about-client"]);
    });

    it("a signed one reads only its conversations, internal too, and sees the channel as the org does", async () => {
      expect(await listIds(internalOnly())).toEqual(["internal-about-client"]);
      const found = await CHANNELS_MESSAGE_SEARCH.handler(
        { query: "renovação", limit: 10 },
        makeCtx("CHANNELS_MESSAGE_SEARCH", internalOnly()),
      );
      expect(found.messages.map((m) => m.id)).toEqual(["m1"]);
      const { connections } = await CHANNELS_CONNECTION_LIST.handler(
        {},
        makeCtx("CHANNELS_CONNECTION_LIST", internalOnly()),
      );
      expect(connections).toHaveLength(1);
      expect(connections[0]?.external_id).toBe("+5500000009001");
      const byLabel = runKey(
        mintRunScopeGrant(
          { labelValueIds: [acmeValueId], canSend: false },
          ORG_ID,
          inAnHour(),
        ),
      );
      expect(await listIds(byLabel)).toEqual([
        "client-group",
        "internal-about-client",
      ]);
    });

    it("an unsigned, forged, expired, malformed or another org's one reads nothing", async () => {
      const valid = mintRunScopeGrant(
        { labelValueIds: [acmeValueId], canSend: true },
        ORG_ID,
        inAnHour(),
      );
      const [payload] = valid.split(".");
      for (const runScope of [
        { labelValueIds: [acmeValueId], canSend: true },
        `${payload}.forged`,
        mintRunScopeGrant(
          { labelValueIds: [acmeValueId], canSend: true },
          ORG_ID,
          Date.now() - 1,
        ),
        mintRunScopeGrant(
          { labelValueIds: [acmeValueId], canSend: true },
          "org_example",
          inAnHour(),
        ),
        mintSignedGrant({
          conversations: ["no-separator"],
          labelValueIds: [],
          canSend: true,
          organizationId: ORG_ID,
          expiresAt: inAnHour(),
        }),
        "",
        null,
      ]) {
        expect(await listIds(runKey(runScope))).toEqual([]);
      }
    });

    it("a key holding a share scope too reads nothing", async () => {
      expect(
        await listIds({
          kind: "apiKey",
          allowlist: { "*": ["*"] },
          metadata: {
            channelsScope: {
              labelValueIds: [acmeValueId],
              visibility: "external",
            },
            runScope: mintRunScopeGrant(
              { labelValueIds: [acmeValueId], canSend: false },
              ORG_ID,
              inAnHour(),
            ),
          },
        }),
      ).toEqual([]);
    });

    it("changes nothing, even with a wildcard allowlist", async () => {
      const limited = "limited to its conversations";
      await expect(
        CHANNELS_LABEL_CREATE.handler(
          { key: "account", value: "other" },
          makeCtx("CHANNELS_LABEL_CREATE", internalOnly()),
        ),
      ).rejects.toThrow(limited);
      await expect(
        CHANNELS_CONVERSATION_LABEL.handler(
          {
            connection_id: connectionId,
            conversation_id: "internal-about-client",
            add: [],
            remove: [],
            visibility: "external",
          },
          makeCtx("CHANNELS_CONVERSATION_LABEL", internalOnly()),
        ),
      ).rejects.toThrow(limited);
      await expect(
        CHANNELS_SHARE_KEY_CREATE.handler(
          { name: "wider", label_value_ids: [acmeValueId] },
          makeCtx("CHANNELS_SHARE_KEY_CREATE", internalOnly()),
        ),
      ).rejects.toThrow(limited);
    });
  });

  describe("without a browser session", () => {
    const table = (): Record<string, unknown>[] => [];
    const betterAuthInstance = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-secret-test-secret-test-secret",
      database: memoryAdapter({
        user: table(),
        session: table(),
        account: table(),
        verification: table(),
        apikey: table(),
        organization: table(),
        member: table(),
        invitation: table(),
      }),
      emailAndPassword: { enabled: true },
      // Lowercase hex ids: the memory adapter sorts strings with localeCompare
      // but compares them with `>`, which agree only on such ids. The key
      // lists page by id with both.
      advanced: {
        database: {
          generateId: () => crypto.randomUUID().replaceAll("-", ""),
        },
      },
      plugins: [
        organization(),
        apiKey({
          ...API_KEY_SCHEMA_OPTIONS,
          enableMetadata: true,
          enableSessionForAPIKeys: true,
          customAPIKeyGetter: apiKeyForSessionCall,
        }),
      ],
    });
    const realAuth = betterAuthInstance as unknown as BetterAuthInstance;
    let me = "";
    let colleague = "";

    type Caller =
      | { method: "mcpOAuth" }
      | { method: "studioJwt" }
      | { method: "apiKey"; id: string; key: string; allowlist: Permission };

    function realCtx(
      toolName: string,
      caller: Caller,
      role = "owner",
    ): StudioContext {
      const boundAuth = createBoundAuthClient({
        auth: realAuth,
        authMethod: caller.method,
        headers: new Headers({
          Authorization: `Bearer ${caller.method === "apiKey" ? caller.key : "cli-access-token"}`,
        }),
        role,
        userId: me,
        permissions: caller.method === "apiKey" ? caller.allowlist : undefined,
        apiKeyId: caller.method === "apiKey" ? caller.id : undefined,
        organizationId: ORG_ID,
      });
      return {
        auth: {
          user: { id: me, role },
          method: caller.method,
          ...(caller.method === "apiKey"
            ? {
                apiKey: {
                  id: caller.id,
                  name: "admin",
                  userId: me,
                  metadata: { organization: { id: ORG_ID } },
                },
              }
            : {}),
        },
        organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
        access: new AccessControl(
          me,
          toolName,
          boundAuth,
          role,
          "self",
          undefined,
          ORG_ID,
        ),
        boundAuth,
        authInstance: realAuth,
        storage: { channels, organizationSettings },
      } as unknown as StudioContext;
    }

    const cli: Caller = { method: "mcpOAuth" };
    const mintKey = (
      userId: string,
      permissions: Permission,
      metadata: Record<string, unknown>,
    ) =>
      betterAuthInstance.api.createApiKey({
        body: { userId, name: "seeded", permissions, metadata },
      });
    const exists = async (id: string) =>
      !!(await (
        await realAuth.$context
      ).adapter.findOne({
        model: "apikey",
        where: [{ field: "id", value: id }],
      }));
    const shareScope = {
      labelValueIds: ["chlv_x"],
      visibility: "external",
    };
    const listPage = (caller: Caller, cursor?: string | null, role?: string) =>
      CHANNELS_SHARE_KEY_LIST.handler(
        { cursor },
        realCtx("CHANNELS_SHARE_KEY_LIST", caller, role),
      );
    /** Every page's ids, following the cursors. */
    const listIds = async (caller: Caller) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listPage>> = await listPage(
          caller,
          cursor,
        );
        ids.push(...page.keys.map((key) => key.id));
        cursor = page.next_cursor;
      } while (cursor);
      return ids;
    };
    const revoke = (id: string, caller: Caller, role?: string) =>
      CHANNELS_SHARE_KEY_REVOKE.handler(
        { id },
        realCtx("CHANNELS_SHARE_KEY_REVOKE", caller, role),
      );
    const mintShareKey = (userId: string, organizationId = ORG_ID) =>
      mintKey(
        userId,
        { self: ["X"] },
        { organization: { id: organizationId }, channelsScope: shareScope },
      );
    const createShareKey = async (caller: Caller) =>
      (
        await CHANNELS_SHARE_KEY_CREATE.handler(
          { name: "acme reads", label_value_ids: [acmeValueId] },
          realCtx("CHANNELS_SHARE_KEY_CREATE", caller),
        )
      ).id;

    const signUp = async (email: string, name = email) =>
      (
        await betterAuthInstance.api.signUpEmail({
          body: { email, password: "password-123", name },
        })
      ).user.id;

    beforeAll(async () => {
      me = await signUp("owner@example.com");
      colleague = await signUp("colleague@example.com", "Colleague Example");
    });

    it("the CLI lists and revokes every share key of this organization, and no other key", async () => {
      const mine = await createShareKey(cli);
      const colleagues = await mintShareKey(colleague);
      const elsewhere = await mintShareKey(me, "org_other");
      const plain = await mintKey(
        me,
        { self: ["X"] },
        { organization: { id: ORG_ID } },
      );

      expect((await listIds(cli)).sort()).toEqual([mine, colleagues.id].sort());
      for (const id of [elsewhere.id, plain.id, "key_unknown"]) {
        expect(await revoke(id, cli)).toEqual({ revoked: false });
      }
      expect(await exists(elsewhere.id)).toBe(true);
      expect(await exists(plain.id)).toBe(true);
      for (const id of [mine, colleagues.id]) {
        expect(await revoke(id, cli)).toEqual({ revoked: true });
        expect(await exists(id)).toBe(false);
      }
      expect(await listIds(cli)).toEqual([]);
    });

    it("lists another member's share key with its creator, and revokes it", async () => {
      const theirs = await mintShareKey(colleague);
      const { keys } = await listPage(cli);
      expect(keys.find((key) => key.id === theirs.id)?.created_by).toEqual({
        id: colleague,
        name: "Colleague Example",
        email: "colleague@example.com",
      });
      expect(await revoke(theirs.id, cli)).toEqual({ revoked: true });
      expect(await exists(theirs.id)).toBe(false);
    });

    it("a key whose creator was deleted still lists, without a name or email", async () => {
      const gone = await signUp("gone@example.com");
      const orphan = await mintShareKey(gone);
      await (await realAuth.$context).adapter.delete({
        model: "user",
        where: [{ field: "id", value: gone }],
      });
      const { keys } = await listPage(cli);
      expect(keys.find((key) => key.id === orphan.id)?.created_by).toEqual({
        id: gone,
        name: null,
        email: null,
      });
      expect(await revoke(orphan.id, cli)).toEqual({ revoked: true });
    });

    it("a member without channels:share can't list or revoke share keys", async () => {
      const theirs = await mintShareKey(colleague);
      await expect(listPage(cli, null, "user")).rejects.toThrow();
      await expect(revoke(theirs.id, cli, "user")).rejects.toThrow();
      expect(await exists(theirs.id)).toBe(true);
      expect(await revoke(theirs.id, cli)).toEqual({ revoked: true });
    });

    it("another organization's share keys are neither listed nor revocable", async () => {
      const others = [
        await mintShareKey(me, "org_other"),
        await mintShareKey(colleague, "org_other"),
      ];
      const listed = await listIds(cli);
      for (const other of others) {
        expect(listed).not.toContain(other.id);
        expect(await revoke(other.id, cli)).toEqual({ revoked: false });
        expect(await exists(other.id)).toBe(true);
      }
    });

    it("a Studio JWT can't list or revoke share keys", async () => {
      const studioJwt: Caller = { method: "studioJwt" };
      const theirs = await mintShareKey(colleague);
      await expect(listPage(studioJwt)).rejects.toThrow("Studio JWT");
      await expect(revoke(theirs.id, studioJwt)).rejects.toThrow("Studio JWT");
      expect(await exists(theirs.id)).toBe(true);
      expect(await revoke(theirs.id, cli)).toEqual({ revoked: true });
    });

    it("an API key with the tools in its allowlist lists and revokes its owner's share key", async () => {
      const shared = await createShareKey(cli);
      const allowlist = {
        self: ["CHANNELS_SHARE_KEY_LIST", "CHANNELS_SHARE_KEY_REVOKE"],
      };
      const admin = await mintKey(me, allowlist, {
        organization: { id: ORG_ID },
      });
      const caller: Caller = {
        method: "apiKey",
        id: admin.id,
        key: admin.key,
        allowlist,
      };
      expect(await listIds(caller)).toEqual([shared]);
      expect(await revoke(shared, caller)).toEqual({ revoked: true });
      expect(await exists(shared)).toBe(false);
    });

    it("an API key without the revoke tool can't revoke", async () => {
      const shared = await createShareKey(cli);
      const allowlist = { self: ["CHANNELS_SHARE_KEY_LIST"] };
      const reader = await mintKey(me, allowlist, {
        organization: { id: ORG_ID },
      });
      await expect(
        revoke(shared, {
          method: "apiKey",
          id: reader.id,
          key: reader.key,
          allowlist,
        }),
      ).rejects.toThrow("Access denied");
      expect(await exists(shared)).toBe(true);
    });

    // Better Auth's adapter stops at 100 rows here unless asked for more.
    it("the CLI pages and revokes every member's share key past the adapter's default limit", async () => {
      const before = new Set(await listIds(cli));
      const minted: string[] = [];
      for (let i = 0; i < 150; i++) {
        // Every third one is a colleague's, to page across creators.
        const key = await mintShareKey(i % 3 === 0 ? colleague : me);
        minted.push(key.id);
        // Plain keys of this organization, mixed in.
        if (i % 5 === 0) {
          await mintKey(me, { self: ["X"] }, { organization: { id: ORG_ID } });
        }
      }

      const first = await listPage(cli);
      expect(first.keys).toHaveLength(50);
      expect(first.next_cursor).not.toBeNull();

      const listed = await listIds(cli);
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed.filter((id) => !before.has(id)).sort()).toEqual(
        [...minted].sort(),
      );

      const last = minted[minted.length - 1] as string;
      expect(await revoke(last, cli)).toEqual({ revoked: true });
      expect(await exists(last)).toBe(false);
      expect(await listIds(cli)).not.toContain(last);
    });
  });
});
