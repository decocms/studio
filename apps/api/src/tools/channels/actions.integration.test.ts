import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { checkApiKeyPermission } from "../../auth/api-key-permissions";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { OrgFs } from "../../file-storage/org-fs";
import fixture from "../../jira/fixtures/channel-issue.json";
import { DevObjectStorage } from "../../object-storage/dev-object-storage";
import { getSettings, setGlobalSettings } from "../../settings";
import { ChannelCredentialStorage } from "../../storage/channel-credentials";
import { ChannelsStorage } from "../../storage/channels";
import { JiraIntegrationStorage } from "../../storage/jira-integrations";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import type { Permission } from "../../storage/types";
import { UserStorage } from "../../storage/user";
import {
  NOT_ITS_MESSAGE as NOT_ITS_MESSAGE_TEXT,
  CHANNELS_ACTION_CALL,
  CHANNELS_ACTION_LIST,
  CHANNELS_ACTION_SEND,
  CHANNELS_CONNECTION_CREATE,
  CHANNELS_CONNECTION_DELETE,
  CHANNELS_CONNECTION_LIST,
  CHANNELS_CONNECTION_ROTATE_TOKEN,
  CHANNELS_LABEL_CREATE,
  CHANNELS_MESSAGE_SEND,
} from "./index";
import { __setDecoChatForTesting } from "./native/chat-client";
import { jiraProvider } from "./native/jira";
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

/** A Jira write or read the fake site saw. */
type JiraCall = { method: string; path: string; body: unknown };

/**
 * A stand-in Jira site at its HTTP boundary: issue 10001 (`EX-1`) on board
 * 42, which takes comments, transitions, labels, an assignee, links and new
 * issues, and reads the issue back with what was written.
 */
function fakeJira() {
  const calls: JiraCall[] = [];
  const comments: unknown[] = structuredClone(fixture.comments);
  const handle = (method: string, url: URL, body: unknown): unknown => {
    const path = url.pathname;
    if (method === "POST" && path === "/rest/api/3/issue/EX-1/comment") {
      const id = String(50001 + comments.length);
      comments.push({
        id,
        author: { accountId: "acc-bot", displayName: "Studio Bot" },
        body: (body as { body: unknown }).body,
        created: "2026-11-05T10:00:00.000-0300",
        updated: "2026-11-05T10:00:00.000-0300",
      });
      return { id };
    }
    if (method === "GET" && path === "/rest/api/3/issue/10001") {
      return {
        ...fixture.issue,
        fields: {
          ...fixture.issue.fields,
          comment: { comments, total: comments.length },
        },
        changelog: {
          histories: fixture.changelog,
          total: fixture.changelog.length,
        },
      };
    }
    if (path === "/rest/api/3/search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      if (jql.endsWith("AND (id = 10001)"))
        return { issues: [{ id: "10001" }] };
      const issue = {
        id: "10001",
        key: "EX-1",
        fields: {
          summary: "Checkout fails",
          status: { name: "To Do" },
          issuetype: { name: "Bug" },
          updated: "2026-11-05T10:00:00.000-0300",
        },
      };
      // The same issue twice: a search answers it once.
      return { issues: [issue, issue], nextPageToken: null };
    }
    if (path === "/rest/api/3/issue/EX-1/transitions") {
      return method === "GET"
        ? {
            transitions: [
              { id: "31", name: "Start", to: { name: "In Progress" } },
            ],
          }
        : undefined;
    }
    if (method === "GET" && path === "/rest/api/3/user/search") {
      return [
        {
          accountId: "acc-ana",
          accountType: "atlassian",
          emailAddress: "ana@example.com",
        },
      ];
    }
    if (
      method === "PUT" &&
      (path === "/rest/api/3/issue/EX-1/assignee" ||
        path === "/rest/api/3/issue/EX-1")
    ) {
      return undefined;
    }
    if (method === "POST" && path === "/rest/api/3/issue/EX-1/remotelink") {
      return { id: 9 };
    }
    if (path === "/rest/agile/1.0/board/42") {
      return { location: { projectKey: "EX" } };
    }
    if (path === "/rest/api/3/issue/createmeta/EX/issuetypes") {
      return { issueTypes: [{ id: "1", name: "Task" }] };
    }
    if (path === "/rest/api/3/issue/createmeta/EX/issuetypes/1") {
      return { fields: [] };
    }
    if (method === "POST" && path === "/rest/api/3/issue") {
      return { id: "10002", key: "EX-2" };
    }
    return new Response(`not stubbed: ${method} ${path}`, { status: 404 });
  };
  const original = globalThis.fetch;
  const fetchMock = mock(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    // Only the Jira site is faked; the fake worker is still reached.
    if (url.host !== "example.atlassian.net") {
      return original(input as Request, init);
    }
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const out = handle(method, url, body);
    if (out instanceof Response) return out;
    return new Response(out === undefined ? "" : JSON.stringify(out), {
      status: out === undefined ? 204 : 200,
    });
  });
  return { calls, fetchMock };
}

/** What a Jira call sent; throws when there was no such call. */
function sentBy<T>(call: JiraCall | undefined): T {
  if (!call) throw new Error("Jira wasn't called");
  return call.body as T;
}

/** The text of every paragraph of an ADF document, in order. */
const adfParagraphs = (doc: unknown): string[] =>
  (
    (doc as { content?: { content?: { text?: string }[] }[] }).content ?? []
  ).map((p) => (p.content ?? []).map((c) => c.text ?? "").join(""));

describe("CHANNELS_ACTION tools", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let users: UserStorage;
  let organizationSettings: OrganizationSettingsStorage;
  let jiraIntegrations: JiraIntegrationStorage;
  let channelCredentials: ChannelCredentialStorage;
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
      storage: {
        channels,
        users,
        organizationSettings,
        jiraIntegrations,
        channelCredentials,
      },
      db: database.db,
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
    jiraIntegrations = new JiraIntegrationStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
    channelCredentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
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

  describe("a bot number's founder funnel", () => {
    it("runs for a manager on the connection's own number, as them", async () => {
      expect(
        await call(
          "get_bot_funnel",
          { account: OTHER_ORG_ACCOUNT, include_team: true },
          { kind: "member", role: "admin", email: "admin@example.com" },
          secondConnectionId,
        ),
      ).toEqual({ result: { ok: true, tool: "get_bot_funnel" } });
      expect(calls.map((c) => [c.name, c.arguments])).toEqual([
        [
          "get_bot_funnel",
          {
            include_team: true,
            account: "account-3",
            _viewer: "admin@example.com",
          },
        ],
      ]);
    });

    it("runs for no one without channels:manage, nor on another org's number, nor as a send", async () => {
      await expect(
        call(
          "get_bot_funnel",
          {},
          { kind: "member", role: "user" },
          secondConnectionId,
        ),
      ).rejects.toThrow("Access denied");
      await expect(
        call(
          "get_bot_funnel",
          {},
          {
            kind: "apiKey",
            allowlist: {
              self: ["CHANNELS_ACTION_SEND", "CHANNELS_ACTION_LIST"],
            },
          },
          secondConnectionId,
        ),
      ).rejects.toThrow("Access denied");
      await expect(
        call("get_bot_funnel", {}, undefined, foreignConnectionId),
      ).rejects.toThrow("Channel connection not found");
      await expect(
        call("get_bot_funnel", {}, undefined, unlinkedConnectionId),
      ).rejects.toThrow("isn't verified as this organization's");
      await expect(
        send("get_bot_funnel", {}, undefined, secondConnectionId),
      ).rejects.toThrow("CHANNELS_ACTION_CALL");
      expect(calls).toEqual([]);
    });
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

  describe("on a native connection", () => {
    const BOARD = "board:42";
    const ISSUE = "issue:10001";
    let jiraId: string;
    let jira: ReturnType<typeof fakeJira>;
    const originalFetch = globalThis.fetch;
    const writes = () => jira.calls.filter((c) => c.method !== "GET");

    beforeAll(async () => {
      // Saving the credential creates the site's connection and the board.
      const integration = await jiraIntegrations.upsert({
        organizationId: ORG_ID,
        siteUrl: "https://example.atlassian.net",
        email: "bot@example.com",
        apiToken: "token",
        boardId: "42",
        boardName: "Board 42",
        enabled: true,
        createdBy: USER_ID,
      });
      if (!integration.connectionId) throw new Error("no connection");
      jiraId = integration.connectionId;
      await channels.ingest(ORG_ID, jiraId, [
        {
          type: "conversation.upsert",
          conversation: {
            id: BOARD,
            // Fresh, so ingestion doesn't read the board again.
            raw: {
              scopeJql: 'project = "EX"',
              scopeJqlAt: new Date().toISOString(),
              projectKeys: ["EX"],
            },
          },
        },
        {
          type: "conversation.upsert",
          conversation: {
            id: "board:43",
            raw: {
              scopeJql: 'project = "OPS"',
              scopeJqlAt: new Date().toISOString(),
              projectKeys: ["OPS"],
            },
          },
        },
        {
          type: "message.upsert",
          message: {
            id: ISSUE,
            conversation_id: BOARD,
            thread_id: ISSUE,
            ts: new Date("2026-11-01T10:00:00Z"),
            text: "**EX-1** Checkout fails",
            raw: { key: "EX-1" },
          },
        },
        {
          type: "message.upsert",
          message: {
            id: "comment:40001",
            conversation_id: BOARD,
            thread_id: ISSUE,
            ts: new Date("2026-11-02T10:00:00Z"),
            text: "fixed",
          },
        },
      ]);
      // The board existed before its first ingest: Studio sets what keys read.
      await channels.labelConversation(ORG_ID, {
        connectionId: jiraId,
        conversationId: BOARD,
        add: [acmeValueId],
        remove: [],
        visibility: "external",
      });
    });

    beforeEach(() => {
      jira = fakeJira();
      globalThis.fetch = jira.fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    /** The comment's text as the channel stores it. */
    const storedText = async (messageId: string) =>
      (
        await database.db
          .selectFrom("channels.messages")
          .select("text")
          .where("connection_id", "=", jiraId)
          .where("external_id", "=", messageId)
          .where("deleted_at", "is", null)
          .executeTakeFirst()
      )?.text ?? null;

    it("lists its provider's actions with their scope, with no worker configured", async () => {
      configure({});
      const { actions, owner } = await list(undefined, jiraId);
      expect(owner).toBeNull();
      expect(actions.every((a) => !a.owner_only)).toBe(true);
      expect(Object.fromEntries(actions.map((a) => [a.name, a.scope]))).toEqual(
        {
          list_boards: "channels:manage",
          save_board_selection: "channels:manage",
          backfill_board: "channels:manage",
          disconnect: "channels:manage",
          send_message: "channels:send",
          transition_issue: "channels:send",
          assign_issue: "channels:send",
          edit_labels: "channels:send",
          create_issue: "channels:send",
          add_remote_link: "channels:send",
          list_transitions: "channels:read",
          search_issues: "channels:read",
        },
      );
      const schema = actions.find((a) => a.name === "send_message")
        ?.input_schema as { properties?: Record<string, unknown> } | undefined;
      expect(Object.keys(schema?.properties ?? {})).toEqual([
        "conversation_id",
        "thread",
        "text",
      ]);
    });

    it("refuses an unknown action as the provider's, never asking for a worker", async () => {
      configure({});
      const unknown = "isn't an action Studio runs on jira";
      await expect(call("get_issue", {}, undefined, jiraId)).rejects.toThrow(
        unknown,
      );
      await expect(
        send("delete_issue", { conversation_id: BOARD }, undefined, jiraId),
      ).rejects.toThrow(unknown);
      configure({ whatsapp: `http://127.0.0.1:${worker.port}` });
      await expect(
        call("restart_number", {}, undefined, jiraId),
      ).rejects.toThrow(unknown);
      expect(calls).toEqual([]);
      expect(jira.calls).toEqual([]);
    });

    it("comments as the credential's account with a footer naming the member, and the comment is in the channel at once", async () => {
      const member: Principal = {
        kind: "member",
        role: "owner",
        email: `${USER_ID}@test.com`,
      };
      const { result } = await send(
        "send_message",
        {
          conversation_id: BOARD,
          thread: ISSUE,
          text: "Fixed in **retry.ts**",
        },
        member,
        jiraId,
      );
      expect(result).toEqual({
        ok: true,
        id: "comment:50003",
        embedded_images: [],
      });
      const posted = writes();
      expect(posted.map((c) => `${c.method} ${c.path}`)).toEqual([
        "POST /rest/api/3/issue/EX-1/comment",
      ]);
      const body = sentBy<{ body: unknown }>(posted[0]).body;
      expect(adfParagraphs(body)).toEqual([
        "Fixed in retry.ts",
        "via deco Studio, by Test user_1",
      ]);
      // No webhook ran: the action read the issue back itself.
      expect(await storedText("comment:50003")).toContain(
        "via deco Studio, by Test user_1",
      );
    });

    it("names the key's creator on a share key's send, and tells the key only the outcome", async () => {
      const { result } = await send(
        "send_message",
        { conversation_id: BOARD, thread: ISSUE, text: "From the client" },
        shareKey(),
        jiraId,
      );
      expect(result).toEqual({ ok: true, id: "comment:50003" });
      const body = sentBy<{ body: unknown }>(writes()[0]).body;
      expect(adfParagraphs(body).at(-1)).toBe(
        "via deco Studio, by Test user_1",
      );
    });

    it("names who asked on a send made on their behalf", async () => {
      // A channel added with a key acts as the key's creator for the asker.
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES ('mem-asker', 'user_123', ${OTHER_ORG_ID}, 'member', ${new Date().toISOString()})
        ON CONFLICT DO NOTHING
      `.execute(database.db);
      await sql`UPDATE "user" SET "emailVerified" = true WHERE id = 'user_123'`.execute(
        database.db,
      );
      const asker = {
        auth: { user: { id: "user_123" } },
        organization: { id: OTHER_ORG_ID, slug: OTHER_ORG_ID },
        storage: { channels, users, organizationSettings, jiraIntegrations },
        db: database.db,
        orgFs: null,
      } as unknown as StudioContext;
      await jiraProvider.callTool({
        ctx: asker,
        target: { organizationId: ORG_ID, connectionId: jiraId },
        tool: "send_message",
        args: { conversation_id: BOARD, thread: ISSUE, text: "Please check" },
        actor: {
          viewer: `${USER_ID}@test.com`,
          onBehalfOf: `user_123@test.com (org ${OTHER_ORG_ID})`,
        },
        signal: new AbortController().signal,
      });
      const body = sentBy<{ body: unknown }>(writes()[0]).body;
      expect(adfParagraphs(body).at(-1)).toBe(
        "via deco Studio, by Test user_123",
      );
    });

    it("acts on an issue by its stored key, and reads it back after a write", async () => {
      expect(
        await send(
          "transition_issue",
          { conversation_id: BOARD, message_id: ISSUE, to: "in progress" },
          undefined,
          jiraId,
        ),
      ).toEqual({ result: { ok: true, status: "In Progress" } });
      expect(writes()).toEqual([
        {
          method: "POST",
          path: "/rest/api/3/issue/EX-1/transitions",
          body: { transition: { id: "31" } },
        },
      ]);
      expect(
        jira.calls.some(
          (c) => c.method === "GET" && c.path === "/rest/api/3/issue/10001",
        ),
      ).toBe(true);
    });

    it("assigns by email, edits labels and links, each at its endpoint", async () => {
      const on = { conversation_id: BOARD, message_id: ISSUE };
      await send(
        "assign_issue",
        { ...on, email: "ana@example.com" },
        undefined,
        jiraId,
      );
      await send(
        "assign_issue",
        { ...on, account_id: null },
        undefined,
        jiraId,
      );
      await send(
        "edit_labels",
        { ...on, add: ["ops"], remove: ["old"] },
        undefined,
        jiraId,
      );
      await send(
        "add_remote_link",
        { ...on, url: "https://example.com/pr/1", title: "PR" },
        undefined,
        jiraId,
      );
      expect(writes()).toEqual([
        {
          method: "PUT",
          path: "/rest/api/3/issue/EX-1/assignee",
          body: { accountId: "acc-ana" },
        },
        {
          method: "PUT",
          path: "/rest/api/3/issue/EX-1/assignee",
          body: { accountId: null },
        },
        {
          method: "PUT",
          path: "/rest/api/3/issue/EX-1",
          body: { update: { labels: [{ add: "ops" }, { remove: "old" }] } },
        },
        {
          method: "POST",
          path: "/rest/api/3/issue/EX-1/remotelink",
          body: { object: { url: "https://example.com/pr/1", title: "PR" } },
        },
      ]);
      await expect(
        send(
          "assign_issue",
          { ...on, account_id: "acc-ana", email: "ana@example.com" },
          undefined,
          jiraId,
        ),
      ).rejects.toThrow("either account_id");
    });

    it("creates an issue in the board's project with the footer and its parent's key", async () => {
      const { result } = await send(
        "create_issue",
        {
          conversation_id: BOARD,
          summary: "Follow-up",
          description: "Found while fixing EX-1",
          labels: ["ops"],
          parent: ISSUE,
        },
        { kind: "member", role: "owner", email: `${USER_ID}@test.com` },
        jiraId,
      );
      expect(result).toEqual({
        ok: true,
        id: "issue:10002",
        key: "EX-2",
        url: "https://example.atlassian.net/browse/EX-2",
      });
      const create = writes().find((c) => c.path === "/rest/api/3/issue");
      const { fields } = sentBy<{ fields: Record<string, unknown> }>(create);
      expect(fields).toMatchObject({
        project: { key: "EX" },
        issuetype: { id: "1" },
        summary: "Follow-up",
        labels: ["ops"],
        parent: { key: "EX-1" },
      });
      expect(adfParagraphs(fields.description)).toEqual([
        "Found while fixing EX-1",
        "via deco Studio, by Test user_1",
      ]);
    });

    it("runs a channels:read action for a caller with channels:send, never through CHANNELS_ACTION_CALL", async () => {
      const on = { conversation_id: BOARD, message_id: ISSUE };
      expect(await send("list_transitions", on, undefined, jiraId)).toEqual({
        result: {
          transitions: [{ id: "31", name: "Start", to: "In Progress" }],
        },
      });
      const { result } = await send(
        "search_issues",
        { conversation_id: BOARD, jql: 'status = "To Do"' },
        undefined,
        jiraId,
      );
      expect(result).toEqual({
        issues: [
          {
            message_id: ISSUE,
            key: "EX-1",
            url: "https://example.atlassian.net/browse/EX-1",
            summary: "Checkout fails",
            status: "To Do",
            type: "Bug",
            updated: "2026-11-05T10:00:00.000-0300",
          },
        ],
        truncated: false,
      });
      const search = jira.calls.find(
        (c) => c.path === "/rest/api/3/search/jql",
      );
      expect(search).toBeDefined();
      await expect(
        call("list_transitions", on, undefined, jiraId),
      ).rejects.toThrow("run it with CHANNELS_ACTION_SEND");
      await expect(
        send("list_transitions", on, { kind: "member", role: "user" }, jiraId),
      ).rejects.toThrow("Access denied");
      expect(writes()).toEqual([]);
    });

    it("refuses a message that isn't an issue of that board, before Jira hears of it", async () => {
      await expect(
        send(
          "transition_issue",
          { conversation_id: BOARD, message_id: "comment:40001", to: "Done" },
          undefined,
          jiraId,
        ),
      ).rejects.toThrow("must name a thread's root message");
      await expect(
        send(
          "transition_issue",
          { conversation_id: "board:43", message_id: ISSUE, to: "Done" },
          undefined,
          jiraId,
        ),
      ).rejects.toThrow(NOT_ITS_MESSAGE_TEXT);
      await expect(
        send(
          "create_issue",
          {
            conversation_id: "board:43",
            summary: "x",
            description: "y",
            parent: ISSUE,
          },
          undefined,
          jiraId,
        ),
      ).rejects.toThrow("isn't on that board");
      expect(jira.calls).toEqual([]);
    });

    it("a share key runs no read action", async () => {
      await expect(
        send(
          "list_transitions",
          { conversation_id: BOARD, message_id: ISSUE },
          shareKey(),
          jiraId,
        ),
      ).rejects.toThrow("not run 'list_transitions'");
      expect(jira.calls).toEqual([]);
    });

    it("can't be created with an ingestion token, nor have one rotated", async () => {
      await expect(
        CHANNELS_CONNECTION_CREATE.handler(
          { source: "jira", external_id: "other.atlassian.net" },
          makeCtx("CHANNELS_CONNECTION_CREATE"),
        ),
      ).rejects.toThrow("connected with `credentials`");
      await expect(
        CHANNELS_CONNECTION_CREATE.handler(
          {
            source: "slack",
            credentials: {
              site_url: "example.atlassian.net",
              email: "bot@example.com",
              api_token: "token",
            },
          },
          makeCtx("CHANNELS_CONNECTION_CREATE"),
        ),
      ).rejects.toThrow("not `credentials`");
      await expect(
        CHANNELS_CONNECTION_ROTATE_TOKEN.handler(
          { id: jiraId },
          makeCtx("CHANNELS_CONNECTION_ROTATE_TOKEN"),
        ),
      ).rejects.toThrow("no ingestion token");
      expect(
        (await channels.listConnections(ORG_ID)).filter(
          (c) => c.source === "jira",
        ),
      ).toHaveLength(1);
    });

    it("says it authenticates with the organization's integration, not a token", async () => {
      const { connections } = await CHANNELS_CONNECTION_LIST.handler(
        {},
        makeCtx("CHANNELS_CONNECTION_LIST"),
      );
      expect(
        connections.map((c) => [c.source === "jira", c.credential]),
      ).toContainEqual([true, "org-integration"]);
      for (const c of connections.filter((c) => c.source !== "jira")) {
        expect(c.credential, c.id).toBe("connection-token");
      }
    });

    it("acts only while the site's credential is saved", async () => {
      const bare = await channels.createNativeConnection(ORG_ID, {
        source: "jira",
        externalId: "gone.atlassian.net",
        name: "gone.atlassian.net",
        kind: "api_token",
        createdBy: USER_ID,
      });
      try {
        await expect(list(undefined, bare.id)).rejects.toThrow(
          "connect the site again",
        );
      } finally {
        await channels.deleteConnection(ORG_ID, bare.id);
      }
    });
  });

  describe("through a share key", () => {
    describe("in a Cloud API number's customer DM", () => {
      const DM = "5500000000001@s.whatsapp.net";

      beforeAll(async () => {
        await channels.recordSourceAccount(connectionId, {
          kind: "cloud",
          ownerEmail: `${USER_ID}@test.com`,
        });
        await channels.ingest(ORG_ID, connectionId, [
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
        await channels.recordSourceAccount(connectionId, {
          kind: "indexer",
          ownerEmail: `${USER_ID}@test.com`,
        });
      });

      it("used directly, runs no founder's tool and says no organization", async () => {
        await expect(
          send("invite", { chat: DM, phone: "+55 21 9999" }, shareKey()),
        ).rejects.toThrow(
          "A shared channels key can only run 'invite' from a channel added in an organization.",
        );
        expect(calls).toEqual([]);
        await send("send_message", { group_jid: DM, text: "oi" }, shareKey());
        expect(calls.map((c) => c.arguments)).toEqual([
          {
            group_jid: DM,
            text: "oi",
            bot: ACCOUNT,
            source: "share:key_share",
            _viewer: `${USER_ID}@test.com`,
          },
        ]);
      });
    });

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

  describe("one message to several channels", () => {
    const ROOM = "room_example";
    const posts: { path: string; text: unknown }[] = [];
    const sendAll = (
      input: {
        channels: string[];
        text: string;
        overrides?: Record<string, string>;
      },
      principal?: Principal,
    ) =>
      CHANNELS_MESSAGE_SEND.handler(
        input,
        makeCtx("CHANNELS_MESSAGE_SEND", principal),
      );
    const sentTexts = () =>
      calls.map((c) => {
        const a = c.arguments as Record<string, unknown>;
        return [a.group_jid ?? a.channel_id, a.text];
      });

    beforeAll(async () => {
      const chat = await CHANNELS_CONNECTION_CREATE.handler(
        { source: "chat", name: "Example bot" },
        makeCtx("CHANNELS_CONNECTION_CREATE"),
      );
      await channelCredentials.set(ORG_ID, chat.connection.id, {
        bot_id: "0123456789abcdef",
        bot_token: "bot-token-example",
        signing_secret: "example-signing-secret-0123456789abcdefghijk",
      });
      const discord = await channels.createConnection({
        organizationId: ORG_ID,
        source: "discord",
        externalId: "discord-bot",
      });
      if (!discord) throw new Error("connection not created");
      await channels.setSourceLink(ORG_ID, discord.connection.id, "admin");
      for (const [id, conversation] of [
        [chat.connection.id, ROOM],
        [discord.connection.id, "123456789"],
      ] as const) {
        await channels.ingest(ORG_ID, id, [
          { type: "conversation.upsert", conversation: { id: conversation } },
        ]);
      }
    });

    beforeEach(() => {
      posts.length = 0;
      const url = `http://127.0.0.1:${worker.port}`;
      configure({ whatsapp: url, discord: url });
      __setDecoChatForTesting({
        origin: "https://chat.example.com",
        fetch: async (input, init) => {
          posts.push({
            path: new URL(input).pathname,
            text: JSON.parse(String(init?.body)).text,
          });
          return Response.json({ id: 7 });
        },
      });
    });

    afterEach(() => __setDecoChatForTesting(null));

    it("sends the same text everywhere, each on its own source, once", async () => {
      const { results } = await sendAll({
        channels: ["client@g.us", ROOM, "123456789", "client@g.us"],
        text: "Deploy done",
      });
      expect(results.map((r) => [r.channel, r.error])).toEqual([
        ["client@g.us", null],
        [ROOM, null],
        ["123456789", null],
      ]);
      expect(sentTexts().sort()).toEqual([
        ["123456789", "Deploy done"],
        ["client@g.us", "Deploy done"],
      ]);
      expect(posts.map((p) => p.text)).toEqual(["Deploy done"]);
      expect(posts[0]?.path).toContain(ROOM);
    });

    it("a channel in overrides gets its own text", async () => {
      await sendAll({
        channels: ["client@g.us", ROOM],
        text: "Deploy done",
        overrides: { [ROOM]: "**Deploy done**" },
      });
      expect(sentTexts()).toEqual([["client@g.us", "Deploy done"]]);
      expect(posts.map((p) => p.text)).toEqual(["**Deploy done**"]);
    });

    it("sends nothing when overrides names a channel it isn't sending to", async () => {
      await expect(
        sendAll({
          channels: ["client@g.us"],
          text: "a",
          overrides: { [ROOM]: "b" },
        }),
      ).rejects.toThrow("Nothing was sent");
      expect([calls, posts]).toEqual([[], []]);
    });

    it("one that fails says why, and the others still go", async () => {
      const { results } = await sendAll({
        channels: ["unknown@g.us", "foreign@g.us", "client@g.us", ROOM],
        text: "hello",
        overrides: { "client@g.us": "refuse" },
      });
      expect(results.map((r) => r.error === null)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(results[0]?.error).toContain("No channel connection");
      expect(results[2]?.error).toContain("can't send there");
      expect(posts).toHaveLength(1);
    });

    it("refuses a member without channels:send", async () => {
      await expect(
        sendAll(
          { channels: ["client@g.us", ROOM], text: "hello" },
          { kind: "member", role: "user" },
        ),
      ).rejects.toThrow("Access denied");
      expect([calls, posts]).toEqual([[], []]);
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
