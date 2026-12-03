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
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { getSettings, setGlobalSettings } from "../../settings";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import type { Permission } from "../../storage/types";
import { UserStorage } from "../../storage/user";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_ACTION_LIST,
  CHANNELS_ACTION_SEND,
  CHANNELS_CONNECT_SELECT,
  CHANNELS_CONNECT_START,
  CHANNELS_CONNECT_STATUS,
} from "./index";
import { callWorkerTool } from "./worker";

/**
 * The action tools against a fake channel worker: a real HTTP server on a
 * random port answering the JSON-RPC subset a worker's /api/mcp speaks
 * (tools/list as SSE, tools/call as JSON), recording what Studio sent it.
 */

const ORG_ID = "org_123";
const OTHER_ORG_ID = "org_456";
const USER_ID = "user_1";
const HUB_TOKEN = "hub-token-test";

type Principal =
  | { kind: "member"; role: string; email?: string }
  | { kind: "apiKey"; allowlist: Permission };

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
  const calls: Call[] = [];
  /** What the fake worker's `get_pairing` says. */
  let pairingState = "qr";
  const originalSettings = getSettings();

  const configure = (urls: Record<string, string> | undefined) =>
    setGlobalSettings({
      ...originalSettings,
      channelsHubToken: HUB_TOKEN,
      channelsWorkerUrls: urls,
    });

  function makeCtx(
    toolName: string,
    principal: Principal = { kind: "member", role: "owner" },
    orgId = ORG_ID,
  ): StudioContext {
    const role = principal.kind === "member" ? principal.role : undefined;
    return {
      auth: {
        // An API key's user carries no email; the tool looks it up.
        user:
          principal.kind === "member"
            ? {
                id: USER_ID,
                email: principal.email ?? "member@example.com",
                role,
              }
            : { id: USER_ID },
      },
      organization: { id: orgId, slug: orgId, name: orgId },
      access: new AccessControl(
        USER_ID,
        toolName,
        boundAuthFor(principal),
        role,
        "self",
        undefined,
        orgId,
      ),
      storage: { channels, users, organizationSettings },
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
  ) =>
    CHANNELS_ACTION_CALL.handler(
      { connection_id: connectionId, tool, arguments: args },
      makeCtx("CHANNELS_ACTION_CALL", principal),
    );

  const send = (
    tool: string,
    args: Record<string, unknown> = {},
    principal?: Principal,
  ) =>
    CHANNELS_ACTION_SEND.handler(
      { connection_id: connectionId, tool, arguments: args },
      makeCtx("CHANNELS_ACTION_SEND", principal),
    );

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
                { name: "restart_number", inputSchema: { type: "object" } },
                { name: "send_message", description: "Send a message" },
                { name: "open_inbox", description: "The inbox view" },
                { name: "search_messages", description: "Search" },
                { name: "create_token", description: "Mint a token" },
              ],
            },
          });
          return new Response(`event: message\ndata: ${message}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        const name = body.params.name ?? "";
        calls.push({
          auth: req.headers.get("authorization"),
          name,
          arguments: body.params.arguments,
        });
        if (name === "slow") await Bun.sleep(1000);
        if (name === "restart_number" && body.params.arguments?.fail) {
          return answer({
            isError: true,
            content: [{ type: "text", text: "This number isn't paired." }],
          });
        }
        const connect: Record<string, unknown> = {
          start_pairing: { id: "n_paired1", reused: false },
          get_pairing: {
            state: pairingState,
            qr_data_url:
              pairingState === "qr" ? "data:image/png;base64,AAAA" : null,
            code_live: false,
            message: null,
            duplicate: null,
          },
          request_pairing_code: { code: "ABCD1234" },
          list_number_groups: {
            groups: [
              {
                jid: "1@g.us",
                subject: "Team",
                size: 3,
                blocked: null,
                selected: false,
                others: [],
                last: null,
                mine: null,
              },
            ],
          },
          save_selection: { saved: 1, spool_remaining: null },
        };
        return answer({
          structuredContent: connect[name] ?? { ok: true, tool: name },
        });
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
    for (const org of [ORG_ID, OTHER_ORG_ID]) {
      await organizationSettings.upsert(org, {
        flags: { channels_enabled: true },
      });
    }
    const own = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: "+5500000000001",
    });
    const foreign = await channels.createConnection({
      organizationId: OTHER_ORG_ID,
      source: "whatsapp",
      externalId: "+5500000000002",
    });
    if (!own || !foreign) throw new Error("connections not created");
    connectionId = own.connection.id;
    foreignConnectionId = foreign.connection.id;
  });

  beforeEach(() => {
    calls.length = 0;
    pairingState = "qr";
    configure({ whatsapp: `http://127.0.0.1:${worker.port}` });
  });

  afterAll(async () => {
    setGlobalSettings(originalSettings);
    worker.stop(true);
    await closeTestPgDatabase(database);
  });

  it("lists the worker's allowed actions with their capability", async () => {
    expect(await list({ kind: "member", role: "user" })).toEqual({
      actions: [
        {
          name: "restart_number",
          description: null,
          scope: "connections:manage",
          input_schema: { type: "object" },
        },
        {
          name: "send_message",
          description: "Send a message",
          scope: "channels:send",
          input_schema: null,
        },
      ],
    });
  });

  it("never runs a view", async () => {
    await expect(call("open_inbox")).rejects.toThrow("isn't an action");
    await expect(
      callWorkerTool("whatsapp", "open_inbox", {}, "member@example.com"),
    ).rejects.toThrow("is a view");
    expect(calls).toEqual([]);
  });

  it("forwards only actions on the source's allowlist", async () => {
    for (const tool of ["search_messages", "create_token", "not_listed"]) {
      await expect(call(tool)).rejects.toThrow("isn't an action");
      await expect(send(tool)).rejects.toThrow("CHANNELS_ACTION_CALL");
    }
    expect(calls).toEqual([]);
  });

  it("stamps the caller as the viewer and drops any viewer the caller sent", async () => {
    const result = await send("send_message", {
      chat: "c1",
      text: "hello",
      _viewer: "someone-else@example.com",
      _org: "another-org",
    });
    expect(result).toEqual({ result: { ok: true, tool: "send_message" } });
    expect(calls).toEqual([
      {
        auth: `Bearer ${HUB_TOKEN}`,
        name: "send_message",
        arguments: { chat: "c1", text: "hello", _viewer: "member@example.com" },
      },
    ]);
  });

  it("refuses to send without channels:send, which the built-in user lacks", async () => {
    const user: Principal = { kind: "member", role: "user" };
    await expect(send("send_message", {}, user)).rejects.toThrow(
      "Access denied",
    );
    expect(await call("restart_number", {}, user)).toEqual({
      result: { ok: true, tool: "restart_number" },
    });
    expect(calls.map((c) => c.name)).toEqual(["restart_number"]);
  });

  it("refuses a setup action without connections:manage, and acts as the key's creator", async () => {
    const sendOnly: Principal = {
      kind: "apiKey",
      allowlist: { self: ["CHANNELS_ACTION_SEND", "CHANNELS_ACTION_LIST"] },
    };
    await expect(call("restart_number", {}, sendOnly)).rejects.toThrow(
      "Access denied",
    );
    await send("send_message", { chat: "c1" }, sendOnly);
    expect(calls).toEqual([
      {
        auth: `Bearer ${HUB_TOKEN}`,
        name: "send_message",
        arguments: { chat: "c1", _viewer: `${USER_ID}@test.com` },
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
    await expect(call("restart_number", { fail: true })).rejects.toThrow(
      "This number isn't paired.",
    );
  });

  it("reaches only the org's own connections", async () => {
    await expect(list(undefined, foreignConnectionId)).rejects.toThrow(
      "Channel connection not found",
    );
  });

  it("refuses when the source has no worker configured", async () => {
    configure({ discord: `http://127.0.0.1:${worker.port}` });
    await expect(call("restart_number")).rejects.toThrow(
      "whatsapp has no worker configured",
    );
    configure(undefined);
    await expect(call("restart_number")).rejects.toThrow("aren't configured");
    expect(calls).toEqual([]);
  });

  describe("connecting an account from Studio", () => {
    const start = (orgId = ORG_ID, handle = "+55 11 99999-9999") =>
      CHANNELS_CONNECT_START.handler(
        { source: "whatsapp", handle },
        makeCtx("CHANNELS_CONNECT_START", undefined, orgId),
      );
    const status = (setupToken: string, orgId = ORG_ID) =>
      CHANNELS_CONNECT_STATUS.handler(
        { setup_token: setupToken },
        makeCtx("CHANNELS_CONNECT_STATUS", undefined, orgId),
      );
    const select = (setupToken: string, ids: string[], orgId = ORG_ID) =>
      CHANNELS_CONNECT_SELECT.handler(
        { setup_token: setupToken, target_ids: ids },
        makeCtx("CHANNELS_CONNECT_SELECT", undefined, orgId),
      );

    it("refuses a phone that isn't a full number before calling the worker", async () => {
      await expect(start(ORG_ID, "12345")).rejects.toThrow("Invalid phone");
      expect(calls).toEqual([]);
    });

    it("pairs a number, follows it and creates the connection linked to the hub", async () => {
      const started = await start();
      expect(started.status).toMatchObject({
        state: "pairing",
        code: "ABCD1234",
        targets: null,
      });
      expect(calls.map((c) => c.name)).toEqual([
        "start_pairing",
        "get_pairing",
        "request_pairing_code",
      ]);
      expect(calls[2]?.arguments).toEqual({
        account: "n_paired1",
        phone: "5511999999999",
        _viewer: "member@example.com",
      });

      await expect(status(started.setup_token, OTHER_ORG_ID)).rejects.toThrow(
        "isn't yours",
      );
      await expect(status("not-a-token")).rejects.toThrow("isn't yours");
      await expect(select(started.setup_token, ["1@g.us"])).rejects.toThrow(
        "isn't linked yet",
      );

      pairingState = "connected";
      const followed = await status(started.setup_token);
      expect(followed.status.state).toBe("connected");
      expect(followed.status.targets).toEqual([
        {
          id: "1@g.us",
          name: "Team",
          size: 3,
          selected: false,
          blocked: false,
          last_activity_at: null,
        },
      ]);

      await expect(select(started.setup_token, ["9@g.us"])).rejects.toThrow(
        "isn't one this number can bring in",
      );
      const { connection, saved } = await select(started.setup_token, [
        "1@g.us",
      ]);
      expect(saved).toBe(1);
      expect(connection).toMatchObject({
        source: "whatsapp",
        external_id: "n_paired1",
        name: "+5511999999999",
        kind: "indexer",
        created_by: USER_ID,
      });
      expect((await channels.listSourceSyncs()).map((s) => s.id)).toContain(
        connection.id,
      );

      // The same hub account, paired again from another organization.
      calls.length = 0;
      const other = await start(OTHER_ORG_ID);
      await expect(
        select(other.setup_token, ["1@g.us"], OTHER_ORG_ID),
      ).rejects.toThrow("another organization");
      expect(calls.map((c) => c.name)).not.toContain("save_selection");
    });
  });

  it("gives up on a worker that doesn't answer in time", async () => {
    await expect(
      callWorkerTool("whatsapp", "slow", {}, "member@example.com", 100),
    ).rejects.toThrow("didn't answer in time");
  });
});
