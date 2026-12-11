import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { checkApiKeyPermission } from "../../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import { mintRunScopeGrant, type RunScopeInput } from "../../core/run-scope";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { OrgFs } from "../../file-storage/org-fs";
import { DevObjectStorage } from "../../object-storage/dev-object-storage";
import { getSettings, setGlobalSettings } from "../../settings";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import type { Permission } from "../../storage/types";
import { UserStorage } from "../../storage/user";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_ACTION_LIST,
  CHANNELS_ACTION_SEND,
  CHANNELS_CONNECTION_CREATE,
  CHANNELS_CONNECTION_DELETE,
  CHANNELS_CONNECTION_ROTATE_TOKEN,
  CHANNELS_LABEL_CREATE,
} from "./index";
import { callWorkerTool } from "./worker";

/**
 * The action tools against a fake channel worker: a real HTTP server on a
 * random port answering the JSON-RPC subset a worker's /api/mcp speaks
 * (tools/list as SSE, tools/call as JSON), recording what Studio sent it.
 * Like the real ones it knows no organization: it runs what it is asked on
 * whichever account the arguments name.
 */

const ORG_ID = "org_123";
const OTHER_ORG_ID = "org_456";
const USER_ID = "user_1";
const WORKER_TOKEN = "worker-token-test";
const ACCOUNT = "account-1";
/** What Studio adds to whatsapp send_message's description. */
const SEND_IMAGE_NOTE =
  "Through Studio, send a JPEG, PNG or WebP image by its path in the organization's home folder as 'image_path'; 'image' in base64 isn't taken.";
const OTHER_ORG_ACCOUNT = "account-2";

/** The worker's whole queue: one message of each account. */
const OUTBOX = [
  { id: 7, bot: ACCOUNT, text: "ours" },
  { id: 8, bot: OTHER_ORG_ACCOUNT, text: "theirs" },
];

type Principal =
  | {
      kind: "member";
      role: string;
      email?: string;
      /** Another member than the default one. */
      userId?: string;
    }
  | {
      kind: "apiKey";
      allowlist: Permission;
      /** A share key carries its scope here. */
      metadata?: Record<string, unknown>;
    };

/** A bound auth that answers the way the real one does for each principal. */
function boundAuthFor(principal: Principal): BoundAuthClient {
  return {
    isApiKeyPrincipal: principal.kind === "apiKey",
    hasPermission: async (requested: Permission) =>
      principal.kind === "apiKey"
        ? checkApiKeyPermission(principal.allowlist, requested)
        : resolveBuiltinRolePermission(
            principal.role,
            requested,
            getCachedBuiltinRoleStatements(),
          ) === "grant",
  } as unknown as BoundAuthClient;
}

type Call = { auth: string | null; name: string; arguments: unknown };

describe("CHANNELS_ACTION tools", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let users: UserStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let worker: ReturnType<typeof Bun.serve>;
  let connectionId: string;
  let foreignConnectionId: string;
  let secondConnectionId: string;
  let unlinkedConnectionId: string;
  let acmeValueId: string;
  const calls: Call[] = [];
  const originalSettings = getSettings();

  /** An organization's files, as a request in it gets them. */
  const orgFsOf = (orgId: string) =>
    new OrgFs(
      new DevObjectStorage(orgId, "http://test"),
      new OrgFsEntryStorage(database.db),
      orgId,
    );

  const configure = (urls: Record<string, string>) =>
    setGlobalSettings({
      ...originalSettings,
      channelsWorkers: Object.fromEntries(
        Object.entries(urls).map(([source, url]) => [
          source,
          { url, token: WORKER_TOKEN },
        ]),
      ),
    });

  function makeCtx(
    toolName: string,
    principal: Principal = { kind: "member", role: "owner" },
  ): StudioContext {
    const role = principal.kind === "member" ? principal.role : undefined;
    const userId = (principal.kind === "member" && principal.userId) || USER_ID;
    return {
      auth: {
        // An API key's user carries no email; the tool looks it up.
        user:
          principal.kind === "member"
            ? {
                id: userId,
                email: principal.email ?? "member@example.com",
                role,
              }
            : { id: USER_ID },
        ...(principal.kind === "apiKey" && principal.metadata
          ? {
              apiKey: {
                id: "key_share",
                name: "share",
                userId: USER_ID,
                metadata: principal.metadata,
              },
            }
          : {}),
      },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        userId,
        toolName,
        boundAuthFor(principal),
        role,
        "self",
        undefined,
        ORG_ID,
      ),
      storage: { channels, users, organizationSettings },
      orgFs: orgFsOf(ORG_ID),
    } as unknown as StudioContext;
  }

  const list = (principal?: Principal, id = connectionId) =>
    CHANNELS_ACTION_LIST.handler(
      { connection_id: id },
      makeCtx("CHANNELS_ACTION_LIST", principal),
    );

  const call = (
    tool: string,
    args: Record<string, unknown> = {},
    principal?: Principal,
    id = connectionId,
  ) =>
    CHANNELS_ACTION_CALL.handler(
      { connection_id: id, tool, arguments: args },
      makeCtx("CHANNELS_ACTION_CALL", principal),
    );

  const send = (
    tool: string,
    args: Record<string, unknown> = {},
    principal?: Principal,
    id = connectionId,
  ) =>
    CHANNELS_ACTION_SEND.handler(
      { connection_id: id, tool, arguments: args },
      makeCtx("CHANNELS_ACTION_SEND", principal),
    );

  /** A share key for the `acme` account, with the tools a sending one gets. */
  const shareKey = (
    scope: Record<string, unknown> = {},
    allowlist: Permission = {
      self: ["CHANNELS_MESSAGE_LIST", "CHANNELS_ACTION_SEND"],
    },
  ): Principal => ({
    kind: "apiKey",
    allowlist,
    metadata: {
      channelsScope: {
        labelValueIds: [acmeValueId],
        visibility: "external",
        canSend: true,
        ...scope,
      },
    },
  });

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
          const message = JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "restart_number",
                  inputSchema: {
                    type: "object",
                    properties: {
                      account: { type: "string" },
                      _viewer: { type: "string" },
                    },
                    required: ["account"],
                  },
                },
                { name: "send_message", description: "Send a message" },
                { name: "list_number_groups" },
                { name: "save_selection" },
                { name: "start_pairing", description: "Pair a new number" },
                { name: "list_numbers", description: "Every number" },
                { name: "brand_new_tool", description: "Added yesterday" },
                { name: "open_inbox", description: "The inbox view" },
              ],
            },
          });
          return new Response(`event: message\ndata: ${message}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        const name = body.params.name ?? "";
        const args = body.params.arguments ?? {};
        calls.push({
          auth: req.headers.get("authorization"),
          name,
          arguments: args,
        });
        if (name === "slow") await Bun.sleep(1000);
        if (name === "set_profile" && args.name === "refused") {
          return answer({
            isError: true,
            content: [{ type: "text", text: "This number isn't paired." }],
          });
        }
        if (
          (name === "set_profile" && args.name === "leaky") ||
          (name === "send_message" && args.text === "refuse")
        ) {
          return answer({
            isError: true,
            content: [
              {
                type: "text",
                text: "Bot 123456789012345678 can't send there: ask owner@example.com about 5500000000009@g.us.",
              },
            ],
          });
        }
        if (name === "list_number_groups") {
          return answer({
            structuredContent: {
              groups: [{ jid: "client@g.us", selected: true, others: [] }],
            },
          });
        }
        if (name === "list_number_directs") {
          return answer({
            structuredContent: {
              items: [{ jid: "5500000000008@s.whatsapp.net", selected: false }],
            },
          });
        }
        if (name === "list_outbox") {
          // Asked for one message, it answers with it whoever queued it.
          return answer({
            structuredContent: {
              items: OUTBOX.filter(
                (row) => args.id === undefined || row.id === args.id,
              ),
              next_cursor: null,
            },
          });
        }
        return answer({ structuredContent: { ok: true, tool: name } });
      },
    });

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-actions', ${USER_ID}, ${ORG_ID}, 'owner', ${new Date().toISOString()})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    users = new UserStorage(database.db);
    organizationSettings = new OrganizationSettingsStorage(database.db);
    await organizationSettings.upsert(ORG_ID, {
      flags: { channels_enabled: true },
    });
    const own = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: ACCOUNT,
    });
    const foreign = await channels.createConnection({
      organizationId: OTHER_ORG_ID,
      source: "whatsapp",
      externalId: OTHER_ORG_ACCOUNT,
    });
    if (!own || !foreign) throw new Error("connections not created");
    connectionId = own.connection.id;
    foreignConnectionId = foreign.connection.id;
    const second = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: "account-3",
    });
    if (!second) throw new Error("connection not created");
    secondConnectionId = second.connection.id;
    // What any member can do: a connection naming another org's account.
    const unlinked = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: OTHER_ORG_ACCOUNT,
    });
    if (!unlinked) throw new Error("connection not created");
    unlinkedConnectionId = unlinked.connection.id;
    // A deployment admin linked the others to their accounts in the hub.
    await channels.setSourceLink(ORG_ID, connectionId, "admin");
    await channels.setSourceLink(ORG_ID, secondConnectionId, "admin");
    await channels.setSourceLink(OTHER_ORG_ID, foreignConnectionId, "admin");
    // The hub forwarder's copy: a person's own number, connected by USER_ID
    // (whose email is verified), and a bot's.
    await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${USER_ID}`.execute(
      database.db,
    );
    await channels.recordSourceAccount(connectionId, {
      kind: "indexer",
      ownerEmail: `${USER_ID}@test.com`,
    });
    await channels.recordSourceAccount(secondConnectionId, {
      kind: "bot",
      ownerEmail: `${USER_ID}@test.com`,
    });
    const acme = [{ key: "account", value: "acme" }];
    await channels.ingest(ORG_ID, connectionId, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "client@g.us",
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
          id: "other-client@g.us",
          visibility: "external",
          labels: [{ key: "account", value: "globex" }],
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-client",
          conversation_id: "client@g.us",
          ts: new Date("2026-11-01T10:00:00Z"),
          text: "hello",
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "m-internal",
          conversation_id: "internal@g.us",
          ts: new Date("2026-11-01T10:00:00Z"),
          text: "between us",
        },
      },
    ]);
    await channels.ingest(ORG_ID, secondConnectionId, [
      {
        type: "conversation.upsert",
        conversation: {
          id: "second-client@g.us",
          visibility: "external",
          labels: acme,
        },
      },
    ]);
    const value = (await channels.listLabels(ORG_ID))
      .find((k) => k.key === "account")
      ?.values.find((v) => v.value === "acme");
    if (!value) throw new Error("label missing");
    acmeValueId = value.id;
  });

  beforeEach(() => {
    calls.length = 0;
    configure({ whatsapp: `http://127.0.0.1:${worker.port}` });
  });

  afterAll(async () => {
    setGlobalSettings(originalSettings);
    worker.stop(true);
    await closeTestPgDatabase(database);
  });

  it("lists only the actions Studio runs, without the account in their inputs", async () => {
    expect(await list({ kind: "member", role: "user" })).toEqual({
      actions: [
        {
          name: "restart_number",
          description: null,
          scope: "channels:manage",
          owner_only: false,
          input_schema: { type: "object", properties: {}, required: [] },
        },
        {
          name: "send_message",
          description: `Send a message ${SEND_IMAGE_NOTE}`,
          scope: "channels:send",
          owner_only: false,
          input_schema: null,
        },
        {
          name: "list_number_groups",
          description: null,
          scope: "channels:manage",
          owner_only: false,
          input_schema: null,
        },
        {
          name: "save_selection",
          description: null,
          scope: "channels:manage",
          owner_only: true,
          input_schema: null,
        },
      ],
      owner: {
        email: `${USER_ID}@test.com`,
        name: `Test ${USER_ID}`,
        you: true,
      },
    });
  });

  it("runs no tool outside the inventory: a view, a new tool, one that creates or lists accounts", async () => {
    await expect(call("open_inbox")).rejects.toThrow("isn't an action");
    await expect(call("brand_new_tool")).rejects.toThrow("isn't an action");
    await expect(call("start_pairing")).rejects.toThrow("is closed");
    await expect(call("list_numbers")).rejects.toThrow("is closed");
    await expect(send("search_messages", { q: "x" })).rejects.toThrow(
      "is closed",
    );
    expect(calls).toEqual([]);
  });

  it("acts on the connection's account whatever account the caller names", async () => {
    await call("set_profile", { account: OTHER_ORG_ACCOUNT, name: "Mine" });
    await call("restart_number");
    await send("send_message", {
      group_jid: "client@g.us",
      text: "hello",
      bot: OTHER_ORG_ACCOUNT,
    });
    await send("list_outbox", { account: OTHER_ORG_ACCOUNT });
    expect(calls.map((c) => [c.name, c.arguments])).toEqual([
      [
        "set_profile",
        { account: ACCOUNT, name: "Mine", _viewer: "member@example.com" },
      ],
      ["restart_number", { account: ACCOUNT, _viewer: "member@example.com" }],
      [
        "send_message",
        {
          group_jid: "client@g.us",
          text: "hello",
          bot: ACCOUNT,
          _viewer: "member@example.com",
        },
      ],
      ["list_outbox", { account: ACCOUNT, _viewer: "member@example.com" }],
    ]);
    expect(calls.every((c) => c.auth === `Bearer ${WORKER_TOKEN}`)).toBe(true);
  });

  it("refuses an argument that reaches past the account", async () => {
    await expect(
      call("set_profile", { name: "x", owner_email: "me@example.com" }),
    ).rejects.toThrow("doesn't take 'owner_email'");
    expect(calls).toEqual([]);
  });

  it("stamps the caller as the viewer and drops any viewer the caller sent", async () => {
    const result = await send("send_message", {
      group_jid: "client@g.us",
      text: "hello",
      _viewer: "someone-else@example.com",
      _org: "another-org",
      _sender: "admin token",
    });
    expect(result).toEqual({ result: { ok: true, tool: "send_message" } });
    expect(calls[0]?.arguments).toEqual({
      group_jid: "client@g.us",
      text: "hello",
      bot: ACCOUNT,
      _viewer: "member@example.com",
    });
  });

  it("runs nothing on a connection nobody verified, even one a member made for another org's account", async () => {
    const unverified = "isn't verified as this organization's";
    await expect(list(undefined, unlinkedConnectionId)).rejects.toThrow(
      unverified,
    );
    await expect(
      call("restart_number", {}, undefined, unlinkedConnectionId),
    ).rejects.toThrow(unverified);
    await expect(
      send("list_outbox", {}, undefined, unlinkedConnectionId),
    ).rejects.toThrow(unverified);
    // Events pushed with the connection's own token prove nothing.
    await channels.ingest(ORG_ID, unlinkedConnectionId, [
      { type: "conversation.upsert", conversation: { id: "theirs@g.us" } },
    ]);
    await expect(
      send(
        "send_message",
        { group_jid: "theirs@g.us", text: "hello" },
        undefined,
        unlinkedConnectionId,
      ),
    ).rejects.toThrow(unverified);
    expect(calls).toEqual([]);
  });

  it("reaches only the org's own connections", async () => {
    const notFound = "Channel connection not found";
    await expect(list(undefined, foreignConnectionId)).rejects.toThrow(
      notFound,
    );
    await expect(
      call("restart_number", {}, undefined, foreignConnectionId),
    ).rejects.toThrow(notFound);
    await expect(
      send("list_outbox", {}, undefined, foreignConnectionId),
    ).rejects.toThrow(notFound);
    expect(calls).toEqual([]);
  });

  it("sends only to a conversation the connection holds", async () => {
    const notIts = "isn't one of this connection's";
    for (const group_jid of ["second-client@g.us", "unknown@g.us"]) {
      await expect(
        send("send_message", { group_jid, text: "hello" }),
      ).rejects.toThrow(notIts);
    }
    await expect(
      send(
        "send_message",
        { group_jid: "client@g.us", text: "hello" },
        undefined,
        secondConnectionId,
      ),
    ).rejects.toThrow(notIts);
    expect(calls).toEqual([]);
    await send(
      "send_message",
      { group_jid: "second-client@g.us", text: "hello" },
      undefined,
      secondConnectionId,
    );
    expect(calls.map((c) => c.arguments)).toEqual([
      {
        group_jid: "second-client@g.us",
        text: "hello",
        bot: "account-3",
        _viewer: "member@example.com",
      },
    ]);
  });

  it("shows only the account's own messages of the worker's queue", async () => {
    expect(await send("list_outbox")).toEqual({
      result: { items: [OUTBOX[0]], next_cursor: null },
    });
  });

  it("cancels only a message the account queued", async () => {
    expect(await send("cancel_message", { id: 7 })).toEqual({
      result: { ok: true, tool: "cancel_message" },
    });
    expect(calls.map((c) => [c.name, c.arguments])).toEqual([
      [
        "list_outbox",
        { account: ACCOUNT, id: 7, limit: 1, _viewer: "member@example.com" },
      ],
      ["cancel_message", { id: 7, _viewer: "member@example.com" }],
    ]);
    calls.length = 0;
    await expect(send("cancel_message", { id: 8 })).rejects.toThrow(
      "isn't one this connection's account queued",
    );
    expect(calls.map((c) => c.name)).toEqual(["list_outbox"]);
  });

  it("picks only conversations the account already has, per the worker's own pickers", async () => {
    const own = [
      { jid: "client@g.us", selected: true },
      { jid: "5500000000008@s.whatsapp.net", selected: true },
    ];
    expect(await call("save_selection", { groups: own, finish: true })).toEqual(
      { result: { ok: true, tool: "save_selection" } },
    );
    expect(calls.map((c) => [c.name, c.arguments])).toEqual([
      [
        "list_number_groups",
        { account: ACCOUNT, _viewer: "member@example.com" },
      ],
      [
        "list_number_directs",
        { account: ACCOUNT, _viewer: "member@example.com" },
      ],
      [
        "save_selection",
        {
          groups: own,
          finish: true,
          account: ACCOUNT,
          _viewer: "member@example.com",
        },
      ],
    ]);
    calls.length = 0;
    // A group of another organization's number, named by its jid.
    await expect(
      call("save_selection", {
        groups: [...own, { jid: "someone-elses@g.us", selected: true }],
      }),
    ).rejects.toThrow("aren't this connection's account's");
    await expect(
      call("save_selection", { groups: [{ selected: true }] }),
    ).rejects.toThrow("must list items with a 'jid'");
    expect(calls.map((c) => c.name)).not.toContain("save_selection");
  });

  describe("on a person's own account, what it ingests is its owner's to choose", () => {
    const ADMIN_ID = "user_owner_gate_admin";
    const admin: Principal = {
      kind: "member",
      role: "admin",
      userId: ADMIN_ID,
    };

    beforeAll(async () => {
      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${ADMIN_ID}, 'gate-admin@example.com', true, 'Gate Admin', ${now}, ${now}),
          ('user_owner_gate_unverified', 'unverified-owner@example.com', false, 'Not Verified', ${now}, ${now})
      `.execute(database.db);
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES ('mem-gate-admin', ${ADMIN_ID}, ${ORG_ID}, 'admin', ${now}),
          ('mem-gate-unverified', 'user_owner_gate_unverified', ${ORG_ID}, 'admin', ${now})
      `.execute(database.db);
    });

    /** A fresh linked whatsapp connection, as the forwarder left it. */
    const linked = async (account: {
      kind: string | null;
      ownerEmail: string | null;
    }) => {
      const created = await channels.createConnection({
        organizationId: ORG_ID,
        source: "whatsapp",
        externalId: `gate-${crypto.randomUUID()}`,
      });
      if (!created) throw new Error("connection not created");
      await channels.setSourceLink(ORG_ID, created.connection.id, "admin");
      await channels.recordSourceAccount(created.connection.id, account);
      return created.connection.id;
    };

    it("the owner saves the selection", async () => {
      expect(
        await call(
          "save_selection",
          { finish: true },
          {
            kind: "member",
            role: "owner",
          },
        ),
      ).toEqual({ result: { ok: true, tool: "save_selection" } });
      expect(calls.map((c) => c.name)).toEqual(["save_selection"]);
    });

    it("an admin lists what it holds but is refused the save, before the worker hears of it", async () => {
      expect(await call("list_number_groups", {}, admin)).toEqual({
        result: { groups: [{ jid: "client@g.us", selected: true }] },
      });
      calls.length = 0;
      await expect(
        call("save_selection", { finish: true }, admin),
      ).rejects.toThrow(
        `Only Test ${USER_ID}, who connected this account, can choose what it ingests.`,
      );
      await expect(
        call("save_selection_draft", { groups: [] }, admin),
      ).rejects.toThrow("who connected this account");
      expect(calls).toEqual([]);
    });

    it("the list says who the owner is and what is theirs only", async () => {
      const { actions, owner } = await list(admin);
      expect(owner).toEqual({
        email: `${USER_ID}@test.com`,
        name: `Test ${USER_ID}`,
        you: false,
      });
      expect(actions.filter((a) => a.owner_only).map((a) => a.name)).toEqual([
        "save_selection",
      ]);
    });

    it("a bot's number keeps the channels:manage rule", async () => {
      expect(
        await call(
          "save_selection",
          { finish: true },
          admin,
          secondConnectionId,
        ),
      ).toEqual({ result: { ok: true, tool: "save_selection" } });
      const { actions, owner } = await list(admin, secondConnectionId);
      expect(owner).toBeNull();
      expect(actions.some((a) => a.owner_only)).toBe(false);
    });

    it("a business (cloud) number keeps it too", async () => {
      const id = await linked({ kind: "cloud", ownerEmail: null });
      expect(await call("save_selection", { finish: true }, admin, id)).toEqual(
        { result: { ok: true, tool: "save_selection" } },
      );
    });

    it("refuses everyone while Studio doesn't know who connected it", async () => {
      const id = await linked({ kind: null, ownerEmail: null });
      await expect(
        call("save_selection", { finish: true }, undefined, id),
      ).rejects.toThrow("Studio doesn't know yet who that is");
      const { actions, owner } = await list(admin, id);
      expect(owner).toBeNull();
      expect(actions.find((a) => a.name === "save_selection")?.owner_only).toBe(
        true,
      );
      expect(calls.map((c) => c.name)).not.toContain("save_selection");
    });

    it("names an owner who isn't a member here, and refuses", async () => {
      const id = await linked({
        kind: "indexer",
        ownerEmail: "Someone@Elsewhere.example",
      });
      await expect(
        call("save_selection", { finish: true }, admin, id),
      ).rejects.toThrow(
        "Only Someone@Elsewhere.example, who connected this account, can choose what it ingests, and they aren't a member of this organization.",
      );
      expect((await list(admin, id)).owner).toEqual({
        email: "Someone@Elsewhere.example",
        name: null,
        you: false,
      });
    });

    it("matches the owner's email whatever its case, but only when verified", async () => {
      const mixed = await linked({
        kind: "indexer",
        ownerEmail: "GATE-ADMIN@example.com",
      });
      expect(
        await call("save_selection", { finish: true }, admin, mixed),
      ).toEqual({ result: { ok: true, tool: "save_selection" } });
      const unverified = await linked({
        kind: "indexer",
        ownerEmail: "unverified-owner@example.com",
      });
      await expect(
        call(
          "save_selection",
          { finish: true },
          {
            kind: "member",
            role: "admin",
            userId: "user_owner_gate_unverified",
          },
          unverified,
        ),
      ).rejects.toThrow("aren't a member of this organization");
    });
  });

  it("answers a message only of the conversation it sends to", async () => {
    await send("send_message", {
      group_jid: "client@g.us",
      text: "hello",
      reply_to: "m-client",
    });
    expect(calls.map((c) => c.name)).toEqual(["send_message"]);
    calls.length = 0;
    for (const reply_to of ["m-internal", "unknown"]) {
      await expect(
        send("send_message", { group_jid: "client@g.us", text: "x", reply_to }),
      ).rejects.toThrow("isn't in that conversation");
    }
    expect(calls).toEqual([]);
  });

  it("says and reacts in a group the connection holds, as its account", async () => {
    await send("bot_say", {
      chat: "client@g.us",
      text: "on it",
      bot: OTHER_ORG_ACCOUNT,
    });
    await send("react_message", {
      chat: "client@g.us",
      message_id: "m-client",
      participant: "5500000000001@s.whatsapp.net",
      emoji: "😂",
      bot: OTHER_ORG_ACCOUNT,
    });
    expect(calls.map((c) => [c.name, c.arguments])).toEqual([
      [
        "bot_say",
        {
          chat: "client@g.us",
          text: "on it",
          bot: ACCOUNT,
          _viewer: "member@example.com",
        },
      ],
      [
        "react_message",
        {
          chat: "client@g.us",
          message_id: "m-client",
          participant: "5500000000001@s.whatsapp.net",
          emoji: "😂",
          bot: ACCOUNT,
          _viewer: "member@example.com",
        },
      ],
    ]);
  });

  it("says and reacts only in the connection's groups, on their own messages", async () => {
    const notIts = "isn't one of this connection's";
    for (const chat of ["second-client@g.us", "unknown@g.us"]) {
      await expect(send("bot_say", { chat, text: "hi" })).rejects.toThrow(
        notIts,
      );
      await expect(
        send("react_message", { chat, message_id: "m-client", emoji: "👍" }),
      ).rejects.toThrow(notIts);
    }
    for (const message_id of ["m-internal", "unknown"]) {
      await expect(
        send("react_message", { chat: "client@g.us", message_id, emoji: "👍" }),
      ).rejects.toThrow("isn't in that conversation");
    }
    await expect(
      send("react_message", { chat: "client@g.us", emoji: "👍" }),
    ).rejects.toThrow("'message_id' must be a message id");
    // A direct chat goes out through whichever number talks to it.
    await expect(
      send("bot_say", { chat: "5500000000001@s.whatsapp.net", text: "hi" }),
    ).rejects.toThrow("doesn't reach");
    await expect(
      send("bot_say", { chat: "client@g.us", text: "hi", group_jid: "x@g.us" }),
    ).rejects.toThrow("doesn't take 'group_jid'");
    // Not with a setup tool, nor by a role without channels:send.
    await expect(
      call("bot_say", { chat: "client@g.us", text: "hi" }),
    ).rejects.toThrow("run it with CHANNELS_ACTION_SEND");
    await expect(
      send(
        "bot_say",
        { chat: "client@g.us", text: "hi" },
        { kind: "member", role: "user" },
      ),
    ).rejects.toThrow("Access denied");
    await expect(
      send("wait_for", {
        chat: "client@g.us",
        kind: "permission_request",
        ref: "prq_abcd",
      }),
    ).rejects.toThrow("is closed");
    expect(calls).toEqual([]);
  });

  it("tells a member the worker's refusal without the ids and emails in it", async () => {
    const refusal = await call("set_profile", { name: "leaky" }).catch(
      (e: Error) => e.message,
    );
    expect(refusal).toContain("can't send there");
    for (const leaked of [
      "123456789012345678",
      "owner@example.com",
      "5500000000009@g.us",
    ]) {
      expect(refusal).not.toContain(leaked);
    }
  });

  it("links an account to one organization only", async () => {
    // Another org's connection to the same account is linked.
    expect(
      await channels.setSourceLink(ORG_ID, unlinkedConnectionId, "admin"),
    ).toBe("taken");
    expect(await channels.setSourceLink(ORG_ID, "chan_none", "admin")).toBe(
      "not_found",
    );
    expect(await channels.setSourceLink(ORG_ID, connectionId, "admin")).toBe(
      "done",
    );
    await expect(list(undefined, unlinkedConnectionId)).rejects.toThrow(
      "isn't verified",
    );
  });

  it("refuses the built-in user both sending and setup: it lacks channels:send and channels:manage", async () => {
    const user: Principal = { kind: "member", role: "user" };
    await expect(send("list_outbox", {}, user)).rejects.toThrow(
      "Access denied",
    );
    await expect(call("restart_number", {}, user)).rejects.toThrow(
      "Access denied",
    );
    expect(calls).toEqual([]);
    expect(
      await call("restart_number", {}, { kind: "member", role: "admin" }),
    ).toEqual({
      result: { ok: true, tool: "restart_number" },
    });
  });

  it("keeps connecting, rotating, deleting and the label vocabulary from the built-in user", async () => {
    const as = (tool: string) =>
      makeCtx(tool, { kind: "member", role: "user" });
    const denied = "Access denied";
    await expect(
      CHANNELS_CONNECTION_CREATE.handler(
        { source: "whatsapp", external_id: "account-9" },
        as("CHANNELS_CONNECTION_CREATE"),
      ),
    ).rejects.toThrow(denied);
    await expect(
      CHANNELS_CONNECTION_ROTATE_TOKEN.handler(
        { id: connectionId },
        as("CHANNELS_CONNECTION_ROTATE_TOKEN"),
      ),
    ).rejects.toThrow(denied);
    await expect(
      CHANNELS_CONNECTION_DELETE.handler(
        { id: connectionId },
        as("CHANNELS_CONNECTION_DELETE"),
      ),
    ).rejects.toThrow(denied);
    await expect(
      CHANNELS_LABEL_CREATE.handler(
        { key: "account" },
        as("CHANNELS_LABEL_CREATE"),
      ),
    ).rejects.toThrow(denied);
  });

  it("refuses a setup action without channels:manage, and acts as the key's creator", async () => {
    const sendOnly: Principal = {
      kind: "apiKey",
      allowlist: { self: ["CHANNELS_ACTION_SEND", "CHANNELS_ACTION_LIST"] },
    };
    await expect(call("restart_number", {}, sendOnly)).rejects.toThrow(
      "Access denied",
    );
    await send(
      "send_message",
      { group_jid: "client@g.us", text: "hi" },
      sendOnly,
    );
    expect(calls.map((c) => c.arguments)).toEqual([
      {
        group_jid: "client@g.us",
        text: "hi",
        bot: ACCOUNT,
        _viewer: `${USER_ID}@test.com`,
      },
    ]);
  });

  it("keeps each tool to its own scope", async () => {
    await expect(call("send_message")).rejects.toThrow("CHANNELS_ACTION_SEND");
    await expect(send("restart_number")).rejects.toThrow(
      "CHANNELS_ACTION_CALL",
    );
    expect(calls).toEqual([]);
  });

  it("surfaces the worker's error as the tool's error", async () => {
    await expect(call("set_profile", { name: "refused" })).rejects.toThrow(
      "This number isn't paired.",
    );
  });

  it("refuses when the source has no worker configured", async () => {
    configure({ discord: `http://127.0.0.1:${worker.port}` });
    await expect(call("restart_number")).rejects.toThrow(
      "whatsapp has no worker configured",
    );
    configure({});
    await expect(call("restart_number")).rejects.toThrow("aren't configured");
    expect(calls).toEqual([]);
  });

  it("says actions aren't configured before it checks the arguments", async () => {
    configure({});
    // Missing arguments, an unknown tool, the wrong tool for SEND: the
    // configuration is what the caller hears about first.
    await expect(send("bot_say", {})).rejects.toThrow("aren't configured");
    await expect(send("no_such_tool")).rejects.toThrow("aren't configured");
    await expect(call("send_message")).rejects.toThrow("aren't configured");
    configure({ discord: `http://127.0.0.1:${worker.port}` });
    await expect(send("bot_say", {})).rejects.toThrow(
      "whatsapp has no worker configured",
    );
    expect(calls).toEqual([]);
  });

  describe("through a share key", () => {
    it("a key created to send sends to a conversation it reads, as its creator", async () => {
      const result = await send(
        "send_message",
        { group_jid: "client@g.us", text: "hello", reply_to: "m-client" },
        shareKey(),
      );
      // The worker's answer named the sending account; the key isn't told.
      expect(result).toEqual({ result: { ok: true } });
      expect(calls).toEqual([
        {
          auth: `Bearer ${WORKER_TOKEN}`,
          name: "send_message",
          arguments: {
            group_jid: "client@g.us",
            text: "hello",
            reply_to: "m-client",
            bot: ACCOUNT,
            source: "share:key_share",
            _viewer: `${USER_ID}@test.com`,
          },
        },
      ]);
    });

    it("a key without send can't send, whatever its permissions say", async () => {
      const args = { group_jid: "client@g.us", text: "hello" };
      await expect(
        send("send_message", args, shareKey({ canSend: false })),
      ).rejects.toThrow("can only read");
      // A key from before the choice existed has no field at all.
      await expect(
        send("send_message", args, shareKey({ canSend: undefined })),
      ).rejects.toThrow("can only read");
      await expect(
        send("send_message", args, shareKey({ canSend: "yes" })),
      ).rejects.toThrow();
      await expect(
        send(
          "send_message",
          args,
          shareKey({}, { self: ["CHANNELS_MESSAGE_LIST"] }),
        ),
      ).rejects.toThrow("Access denied");
      expect(calls).toEqual([]);
    });

    it("refuses a conversation the key doesn't read", async () => {
      const outOfScope = "the conversation isn't one it reads";
      for (const group_jid of [
        "internal@g.us",
        "other-client@g.us",
        "second-client@g.us",
        "unknown@g.us",
      ]) {
        await expect(
          send("send_message", { group_jid, text: "hello" }, shareKey()),
        ).rejects.toThrow(outOfScope);
      }
      // Its own conversation, asked through another connection.
      for (const id of [secondConnectionId, foreignConnectionId, "chc_none"]) {
        await expect(
          send(
            "send_message",
            { group_jid: "client@g.us", text: "hello" },
            shareKey(),
            id,
          ),
        ).rejects.toThrow(outOfScope);
      }
      await expect(
        send(
          "send_message",
          { group_jid: "client@g.us", text: "hello" },
          shareKey({ labelValueIds: [] }),
        ),
      ).rejects.toThrow(outOfScope);
      expect(calls).toEqual([]);
    });

    it("learns only that the send failed when the worker refuses it", async () => {
      const refusal = await send(
        "send_message",
        { group_jid: "client@g.us", text: "refuse" },
        shareKey(),
      ).catch((e: Error) => e.message);
      expect(refusal).toBe("The channel didn't take this message.");
    });

    it("sends nothing through a connection nobody verified", async () => {
      await expect(
        send(
          "send_message",
          { group_jid: "theirs@g.us", text: "hello" },
          shareKey(),
          unlinkedConnectionId,
        ),
      ).rejects.toThrow("isn't verified as this organization's");
      expect(calls).toEqual([]);
    });

    it("refuses to answer a message of another conversation", async () => {
      await expect(
        send(
          "send_message",
          { group_jid: "client@g.us", text: "hello", reply_to: "m-internal" },
          shareKey(),
        ),
      ).rejects.toThrow("isn't in that conversation");
      expect(calls).toEqual([]);
    });

    it("refuses arguments that pick the account or another target", async () => {
      const base = { group_jid: "client@g.us", text: "hello" };
      for (const forged of [
        { bot: "another-bot" },
        { account: "another-number" },
        { channel_id: "another-channel" },
        { source: "someone-else" },
        { _sender: "token" },
      ]) {
        await expect(
          send("send_message", { ...base, ...forged }, shareKey()),
        ).rejects.toThrow("can't set");
      }
      expect(calls).toEqual([]);
    });

    it("says and reacts in a conversation the key reads, not in another", async () => {
      await send("bot_say", { chat: "client@g.us", text: "on it" }, shareKey());
      await send(
        "react_message",
        { chat: "client@g.us", message_id: "m-client", emoji: "👍" },
        shareKey(),
      );
      expect(calls.map((c) => [c.name, c.arguments])).toEqual([
        [
          "bot_say",
          {
            chat: "client@g.us",
            text: "on it",
            bot: ACCOUNT,
            _viewer: `${USER_ID}@test.com`,
          },
        ],
        [
          "react_message",
          {
            chat: "client@g.us",
            message_id: "m-client",
            emoji: "👍",
            bot: ACCOUNT,
            _viewer: `${USER_ID}@test.com`,
          },
        ],
      ]);
      calls.length = 0;
      await expect(
        send("bot_say", { chat: "internal@g.us", text: "hi" }, shareKey()),
      ).rejects.toThrow("isn't one it reads");
      await expect(
        send(
          "react_message",
          { chat: "client@g.us", message_id: "m-internal", emoji: "👍" },
          shareKey(),
        ),
      ).rejects.toThrow("isn't in that conversation");
      await expect(
        send(
          "bot_say",
          { chat: "client@g.us", text: "hi" },
          shareKey({ canSend: false }),
        ),
      ).rejects.toThrow("can only read");
      await expect(
        send(
          "react_message",
          {
            chat: "client@g.us",
            message_id: "m-client",
            emoji: "👍",
            bot: "x",
          },
          shareKey(),
        ),
      ).rejects.toThrow("can't set 'bot'");
      expect(calls).toEqual([]);
    });

    it("runs no send action but what goes into one conversation", async () => {
      for (const tool of ["list_outbox", "cancel_message", "update_message"]) {
        await expect(send(tool, { id: 1 }, shareKey())).rejects.toThrow(
          "can only send into a conversation it reads",
        );
      }
      expect(calls).toEqual([]);
    });

    it("runs no setup action and lists none, even with a wildcard allowlist", async () => {
      const key = shareKey({}, { "*": ["*"] });
      await expect(call("restart_number", {}, key)).rejects.toThrow(
        "can only read and send messages",
      );
      await expect(list(key)).rejects.toThrow(
        "can only read and send messages",
      );
      expect(calls).toEqual([]);
    });
  });

  describe("through a run's conversation scope", () => {
    const runKey = (
      scope: RunScopeInput,
      allowlist: Permission = { self: ["CHANNELS_ACTION_SEND"] },
    ): Principal => ({
      kind: "apiKey",
      allowlist,
      metadata: {
        runScope: mintRunScopeGrant(scope, ORG_ID, Date.now() + 60_000),
      },
    });
    const internalOnly = (canSend: boolean) =>
      runKey({
        conversations: [{ connectionId, conversationId: "internal@g.us" }],
        canSend,
      });

    it("sends to a conversation in scope, internal too, as the key's creator", async () => {
      await send(
        "send_message",
        { group_jid: "internal@g.us", text: "hi", reply_to: "m-internal" },
        internalOnly(true),
      );
      expect(calls.map((c) => c.arguments)).toEqual([
        {
          group_jid: "internal@g.us",
          text: "hi",
          reply_to: "m-internal",
          bot: ACCOUNT,
          _viewer: `${USER_ID}@test.com`,
        },
      ]);
    });

    it("refuses a conversation out of scope, the same conversation on another connection, and one named only by label it lacks", async () => {
      const outOfScope = "limited to its conversations";
      for (const group_jid of ["client@g.us", "unknown@g.us"]) {
        await expect(
          send("send_message", { group_jid, text: "hi" }, internalOnly(true)),
        ).rejects.toThrow(outOfScope);
      }
      await expect(
        send(
          "send_message",
          { group_jid: "internal@g.us", text: "hi" },
          internalOnly(true),
          secondConnectionId,
        ),
      ).rejects.toThrow(outOfScope);
      await expect(
        send(
          "send_message",
          { group_jid: "client@g.us", text: "hi" },
          runKey({ canSend: true }),
        ),
      ).rejects.toThrow(outOfScope);
      expect(calls).toEqual([]);
    });

    it("by label, sends to the labelled conversations of the org, internal too", async () => {
      const byLabel = runKey({ labelValueIds: [acmeValueId], canSend: true });
      await send(
        "send_message",
        { group_jid: "internal@g.us", text: "hi" },
        byLabel,
      );
      await expect(
        send(
          "send_message",
          { group_jid: "other-client@g.us", text: "hi" },
          byLabel,
        ),
      ).rejects.toThrow("limited to its conversations");
      expect(calls.map((c) => c.name)).toEqual(["send_message"]);
    });

    it("without canSend sends nowhere", async () => {
      for (const group_jid of ["internal@g.us", "client@g.us"]) {
        await expect(
          send("send_message", { group_jid, text: "hi" }, internalOnly(false)),
        ).rejects.toThrow("can only read its conversations");
      }
      expect(calls).toEqual([]);
    });

    it("finds the connection by the conversation only within its scope", async () => {
      const sendNamed = (group_jid: string) =>
        CHANNELS_ACTION_SEND.handler(
          { tool: "send_message", arguments: { group_jid, text: "hi" } },
          makeCtx("CHANNELS_ACTION_SEND", internalOnly(true)),
        );
      await sendNamed("internal@g.us");
      await expect(sendNamed("client@g.us")).rejects.toThrow(
        "No channel connection you can send through",
      );
      expect(calls.map((c) => c.name)).toEqual(["send_message"]);
    });

    it("an unsigned or forged scope sends nothing", async () => {
      const forged = (runScope: unknown): Principal => ({
        kind: "apiKey",
        allowlist: { self: ["CHANNELS_ACTION_SEND"] },
        metadata: { runScope },
      });
      for (const principal of [
        forged({
          conversations: [`${connectionId}:internal@g.us`],
          canSend: true,
        }),
        forged(
          `${mintRunScopeGrant({ canSend: true }, ORG_ID, Date.now() + 60_000).split(".")[0]}.forged`,
        ),
      ]) {
        await expect(
          send(
            "send_message",
            { group_jid: "internal@g.us", text: "hi" },
            principal,
          ),
        ).rejects.toThrow("can only read its conversations");
      }
      expect(calls).toEqual([]);
    });

    it("runs no setup action, even with a wildcard allowlist", async () => {
      const wildcard = runKey(
        {
          conversations: [{ connectionId, conversationId: "internal@g.us" }],
          canSend: true,
        },
        { "*": ["*"] },
      );
      await expect(call("restart_number", {}, wildcard)).rejects.toThrow(
        "limited to its conversations",
      );
      // Listing is a read: refused only where the scope holds nothing.
      await expect(list(wildcard, secondConnectionId)).rejects.toThrow(
        "limited to its conversations",
      );
      expect(calls).toEqual([]);
    });

    it("lists the send actions of a connection holding a conversation in scope, and no other's", async () => {
      const lister = (scope: RunScopeInput) =>
        runKey(scope, { self: ["CHANNELS_ACTION_LIST"] });
      const internal = lister({
        conversations: [{ connectionId, conversationId: "internal@g.us" }],
        canSend: false,
      });
      expect(await list(internal)).toEqual({
        actions: [
          {
            name: "send_message",
            description: `Send a message ${SEND_IMAGE_NOTE}`,
            scope: "channels:send",
            owner_only: false,
            input_schema: null,
          },
        ],
        owner: null,
      });
      expect(
        (await list(lister({ labelValueIds: [acmeValueId], canSend: false })))
          .actions,
      ).toHaveLength(1);
      for (const [principal, id] of [
        [internal, secondConnectionId],
        [internal, unlinkedConnectionId],
        [internal, foreignConnectionId],
        [lister({ canSend: false }), connectionId],
      ] as const) {
        await expect(list(principal, id)).rejects.toThrow(
          "limited to its conversations",
        );
      }
      expect(calls).toEqual([]);
    });
  });

  describe("naming only the conversation", () => {
    const sendTo = (
      tool: string,
      args: Record<string, unknown>,
      principal?: Principal,
    ) =>
      CHANNELS_ACTION_SEND.handler(
        { tool, arguments: args },
        makeCtx("CHANNELS_ACTION_SEND", principal),
      );
    const none = "No channel connection you can send through";

    beforeAll(async () => {
      // The same group with both of the org's linked numbers in it.
      for (const id of [connectionId, secondConnectionId]) {
        await channels.ingest(ORG_ID, id, [
          { type: "conversation.upsert", conversation: { id: "both@g.us" } },
        ]);
      }
      await channels.ingest(ORG_ID, unlinkedConnectionId, [
        { type: "conversation.upsert", conversation: { id: "unlinked@g.us" } },
      ]);
      await channels.ingest(OTHER_ORG_ID, foreignConnectionId, [
        {
          type: "conversation.upsert",
          conversation: {
            id: "foreign@g.us",
            visibility: "external",
            labels: [{ key: "account", value: "acme" }],
          },
        },
      ]);
    });

    it("sends through the one connection of the org that holds the group", async () => {
      await sendTo("send_message", { group_jid: "client@g.us", text: "a" });
      await sendTo("bot_say", { chat: "second-client@g.us", text: "b" });
      await sendTo("react_message", {
        chat: "client@g.us",
        message_id: "m-client",
        emoji: "👍",
      });
      expect(calls.map((c) => [c.name, c.arguments])).toEqual([
        [
          "send_message",
          {
            group_jid: "client@g.us",
            text: "a",
            bot: ACCOUNT,
            _viewer: "member@example.com",
          },
        ],
        [
          "bot_say",
          {
            chat: "second-client@g.us",
            text: "b",
            bot: "account-3",
            _viewer: "member@example.com",
          },
        ],
        [
          "react_message",
          {
            chat: "client@g.us",
            message_id: "m-client",
            emoji: "👍",
            bot: ACCOUNT,
            _viewer: "member@example.com",
          },
        ],
      ]);
    });

    it("asks for connection_id when several connections hold it, naming them", async () => {
      const refusal = await sendTo("send_message", {
        group_jid: "both@g.us",
        text: "hello",
      }).catch((e: Error) => e.message);
      expect(refusal).toContain("pass connection_id");
      expect(refusal).toContain(connectionId);
      expect(refusal).toContain(secondConnectionId);
      expect(calls).toEqual([]);
      // Named, it goes.
      await send("send_message", { group_jid: "both@g.us", text: "hello" });
      expect(calls.map((c) => c.name)).toEqual(["send_message"]);
    });

    it("finds nothing the org can't send to: unknown, unlinked, another org's", async () => {
      for (const group_jid of [
        "unknown@g.us",
        "unlinked@g.us",
        "foreign@g.us",
      ]) {
        await expect(
          sendTo("send_message", { group_jid, text: "hello" }),
        ).rejects.toThrow(none);
      }
      expect(calls).toEqual([]);
    });

    it("needs the conversation in the tool's own argument", async () => {
      await expect(sendTo("send_message", { text: "hello" })).rejects.toThrow(
        "name the conversation in 'arguments' (group_jid on whatsapp",
      );
      await expect(sendTo("list_outbox", {})).rejects.toThrow(
        "'list_outbox' names no conversation: pass connection_id.",
      );
      // Another source's argument for the tool doesn't reach a WhatsApp group.
      await expect(
        sendTo("send_message", { channel_id: "client@g.us", text: "hello" }),
      ).rejects.toThrow(none);
      expect(calls).toEqual([]);
    });

    it("keeps the checks the send runs with connection_id given", async () => {
      await expect(
        sendTo("send_message", {
          group_jid: "client@g.us",
          text: "hello",
          reply_to: "m-internal",
        }),
      ).rejects.toThrow("isn't in that conversation");
      await expect(
        sendTo(
          "send_message",
          { group_jid: "client@g.us", text: "hello" },
          { kind: "member", role: "user" },
        ),
      ).rejects.toThrow("Access denied");
      expect(calls).toEqual([]);
    });

    it("a share key sends to a conversation it reads, and finds no other", async () => {
      expect(
        await sendTo(
          "send_message",
          { group_jid: "client@g.us", text: "hello" },
          shareKey(),
        ),
      ).toEqual({ result: { ok: true } });
      expect(calls.map((c) => c.arguments)).toEqual([
        {
          group_jid: "client@g.us",
          text: "hello",
          bot: ACCOUNT,
          source: "share:key_share",
          _viewer: `${USER_ID}@test.com`,
        },
      ]);
      calls.length = 0;
      for (const group_jid of [
        "internal@g.us",
        "other-client@g.us",
        "both@g.us",
        "foreign@g.us",
      ]) {
        await expect(
          sendTo("send_message", { group_jid, text: "hello" }, shareKey()),
        ).rejects.toThrow(none);
      }
      await expect(
        sendTo(
          "send_message",
          { group_jid: "client@g.us", text: "hello" },
          shareKey({ canSend: false }),
        ),
      ).rejects.toThrow("can only read");
      expect(calls).toEqual([]);
    });
  });

  describe("an image named by its path", () => {
    const MB = 1024 * 1024;
    const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const png = (size = 16) => {
      const bytes = new Uint8Array(size);
      bytes.set(PNG);
      return bytes;
    };
    const picture = png();
    const base = { group_jid: "client@g.us", text: "look" };

    beforeAll(async () => {
      const actor = "system:test";
      const home = orgFsOf(ORG_ID);
      await home.write("home", "shots/pic.png", picture, { actor });
      await home.write("home", "notes.png", "just text", { actor });
      await home.write("home", "big.png", png(5 * MB + 1), { actor });
      await home.write("home", "users/user_2/pic.png", picture, { actor });
      await orgFsOf(OTHER_ORG_ID).write("home", "theirs.png", picture, {
        actor,
      });
    });

    afterAll(async () => {
      for (const orgId of [ORG_ID, OTHER_ORG_ID]) {
        await rm(`./data/assets/${orgId}`, { recursive: true, force: true });
      }
    });

    it("a member sends the file's bytes, never its path", async () => {
      for (const image_path of [
        "/app/org/home/shots/pic.png",
        "shots/pic.png",
      ]) {
        calls.length = 0;
        await send("send_message", { ...base, image_path });
        expect(calls.map((c) => c.arguments)).toEqual([
          {
            ...base,
            image: Buffer.from(picture).toString("base64"),
            mimetype: "image/png",
            bot: ACCOUNT,
            _viewer: "member@example.com",
          },
        ]);
      }
    });

    it("a share key's send reads no organization's files, not even the issuer's", async () => {
      // The issuing organization holds the file; the key's holder is another one.
      await expect(
        send(
          "send_message",
          { ...base, image_path: "/app/org/home/shots/pic.png" },
          shareKey(),
        ),
      ).rejects.toThrow("A shared channels key can't send a file");
      await expect(
        send(
          "send_message",
          { ...base, image: Buffer.from(picture).toString("base64") },
          shareKey(),
        ),
      ).rejects.toThrow("Studio doesn't take 'image' in base64");
      expect(calls).toEqual([]);
    });

    it("refuses a path out of the home folder", async () => {
      for (const image_path of [
        "/app/org/home/../../etc/passwd",
        "../shots/pic.png",
        "shots/../../pic.png",
        "%2e%2e/shots/pic.png",
        "/app/org/output/pic.png",
        "/etc/passwd",
      ]) {
        await expect(
          send("send_message", { ...base, image_path }),
        ).rejects.toThrow("must be a file in the organization's home folder");
      }
      expect(calls).toEqual([]);
    });

    it("finds only the caller's organization's files", async () => {
      for (const image_path of ["missing.png", "theirs.png", "shots"]) {
        await expect(
          send("send_message", { ...base, image_path }),
        ).rejects.toThrow("File not found");
      }
      expect(calls).toEqual([]);
      // Each missing file is waited for, in case the sandbox is still writing it.
    }, 20_000);

    it("refuses a file that isn't a JPEG, PNG or WebP, or is past 5 MB", async () => {
      await expect(
        send("send_message", { ...base, image_path: "notes.png" }),
      ).rejects.toThrow("'image_path' is not a JPEG, PNG or WebP image.");
      await expect(
        send("send_message", { ...base, image_path: "big.png" }),
      ).rejects.toThrow("'image_path' is larger than 5 MB.");
      expect(calls).toEqual([]);
    });

    it("refuses the bytes, with the path or without it", async () => {
      for (const extra of [
        { image: Buffer.from(picture).toString("base64") },
        {
          image_path: "shots/pic.png",
          image: Buffer.from(picture).toString("base64"),
        },
        { mimetype: "image/png" },
      ]) {
        await expect(
          send("send_message", { ...base, ...extra }),
        ).rejects.toThrow(
          "Studio doesn't take 'image' in base64: save the file in the organization's home folder and pass its path as 'image_path'.",
        );
      }
      expect(calls).toEqual([]);
    });

    it("reads with the caller's own access", async () => {
      await expect(
        send("send_message", { ...base, image_path: "users/user_2/pic.png" }),
      ).rejects.toThrow("another member's folder");
      const sendOnly: Principal = {
        kind: "apiKey",
        allowlist: { self: ["CHANNELS_ACTION_SEND"] },
      };
      await expect(
        send(
          "send_message",
          { ...base, image_path: "shots/pic.png" },
          sendOnly,
        ),
      ).rejects.toThrow("ORG_FS_READ");
      expect(calls).toEqual([]);
      await send(
        "send_message",
        { ...base, image_path: "shots/pic.png" },
        {
          kind: "apiKey",
          allowlist: { self: ["CHANNELS_ACTION_SEND", "ORG_FS_READ"] },
        },
      );
      expect(calls).toHaveLength(1);
    });
  });

  it("gives up on a worker that doesn't answer in time", async () => {
    await expect(
      callWorkerTool("whatsapp", "slow", {}, "member@example.com", 100),
    ).rejects.toThrow("didn't answer in time");
  });
});
