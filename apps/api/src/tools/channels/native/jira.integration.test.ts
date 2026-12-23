/**
 * Connecting a Jira site as a channel and its setup actions, through the
 * channel tools, against real Postgres with Jira faked at its HTTP
 * boundary. Backfills are recorded instead of started: no DBOS here
 * (`channel-sync.integration.test.ts` runs them).
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { sql } from "kysely";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../../auth/builtin-role-permission";
import { AccessControl } from "../../../core/access-control";
import type {
  BoundAuthClient,
  StudioContext,
} from "../../../core/studio-context";
import type { StudioDatabase } from "../../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../../database/test-db-pg";
import { CredentialVault } from "../../../encryption/credential-vault";
import type { JiraBackfillArgs } from "../../../jira/dbos-jira-channel-sync";
import { ChannelWebhookStorage } from "../../../storage/channel-webhooks";
import { ChannelsStorage } from "../../../storage/channels";
import { CredentialStorage } from "../../../storage/credentials";
import { JiraConnectionStorage } from "../../../storage/jira-connections";
import { OrganizationSettingsStorage } from "../../../storage/organization-settings";
import type { Permission } from "../../../storage/types";
import { UserStorage } from "../../../storage/user";
import {
  CHANNELS_ACTION_CALL,
  CHANNELS_CONNECTION_CREATE,
  CHANNELS_CONNECTION_DELETE,
  NOT_ITS_CONVERSATION,
} from "../index";
import { ChannelRefusal } from "../refusal";
import { __setJiraBackfillStarterForTesting, jiraProvider } from "./jira";

const ORG = "org_1";
const USER = "user_1";
const KEY = "0".repeat(64);
const HOST = "example.atlassian.net";

const BOARDS: Record<
  string,
  { name: string; type: string; filter: string; jql: string }
> = {
  "42": {
    name: "Team board",
    type: "scrum",
    filter: "77",
    jql: 'project = "EX"',
  },
  "43": {
    name: "Ops board",
    type: "kanban",
    filter: "78",
    jql: 'project = "EX" AND labels = "ops"',
  },
};

function fakeJira() {
  const state = {
    token: "good-token",
    unreadableBoard: null as string | null,
  };
  const calls: string[] = [];
  const handle = (url: URL, auth: string | null): unknown => {
    const path = url.pathname;
    const expected = `Basic ${Buffer.from(`bot@example.com:${state.token}`).toString("base64")}`;
    if (auth !== expected) return new Response("Unauthorized", { status: 401 });
    if (path === "/rest/api/3/myself") {
      return { accountId: "acc-bot", displayName: "Bot" };
    }
    if (path === "/rest/agile/1.0/board") {
      return {
        values: Object.entries(BOARDS).map(([id, b]) => ({
          id: Number(id),
          name: b.name,
          type: b.type,
          location: { projectKey: "EX", projectName: "Example" },
        })),
        isLast: true,
      };
    }
    const board = path.match(/^\/rest\/agile\/1\.0\/board\/(\d+)(\/.*)?$/);
    if (board?.[1]) {
      const b = BOARDS[board[1]];
      if (!b || board[1] === state.unreadableBoard) {
        return new Response("Board does not exist", { status: 404 });
      }
      if (board[2] === "/configuration") {
        return {
          filter: { id: b.filter },
          columnConfig: {
            columns: [
              { name: "To Do", statuses: [{ id: "10000" }] },
              { name: "Done", statuses: [{ id: "10001" }, { id: "10002" }] },
            ],
          },
        };
      }
      if (board[2] === "/project")
        return { values: [{ key: "EX" }], isLast: true };
      return { name: b.name, type: b.type, location: { projectKey: "EX" } };
    }
    const status = path.match(/^\/rest\/api\/3\/status\/(\d+)$/)?.[1];
    if (status) return { name: `Status ${status}` };
    const filter = path.match(/^\/rest\/api\/3\/filter\/(\d+)$/)?.[1];
    if (filter) {
      const b = Object.values(BOARDS).find((x) => x.filter === filter);
      return { jql: `${b?.jql} ORDER BY Rank ASC` };
    }
    return new Response(`not stubbed: ${path}`, { status: 404 });
  };
  const fetchMock = mock(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const headers = new Headers(init?.headers);
    const out = handle(url, headers.get("authorization"));
    return out instanceof Response ? out : Response.json(out);
  });
  return { state, calls, fetchMock };
}

function boundAuth(): BoundAuthClient {
  return {
    isApiKeyPrincipal: false,
    hasPermission: async (requested: Permission) =>
      resolveBuiltinRolePermission(
        "owner",
        requested,
        getCachedBuiltinRoleStatements(),
      ) === "grant",
  } as unknown as BoundAuthClient;
}

describe("Jira as a channel connection (real Postgres)", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let jiraConnections: JiraConnectionStorage;
  let jira: ReturnType<typeof fakeJira>;
  let backfills: JiraBackfillArgs[];
  const originalFetch = globalThis.fetch;

  const ctx = (
    tool: string,
    role = "owner",
    auth: Pick<StudioContext["auth"], "method"> = { method: "session" },
  ): StudioContext =>
    ({
      auth: { ...auth, user: { id: USER, email: "member@example.com", role } },
      organization: { id: ORG, slug: ORG, name: ORG },
      baseUrl: "https://studio.example.com/",
      access: new AccessControl(
        USER,
        tool,
        boundAuth(),
        role,
        "self",
        undefined,
        ORG,
      ),
      storage: {
        channels,
        jiraConnections,
        users: new UserStorage(database.db),
        organizationSettings: new OrganizationSettingsStorage(database.db),
      },
    }) as unknown as StudioContext;

  const connect = (token = "good-token", site = HOST) =>
    CHANNELS_CONNECTION_CREATE.handler(
      {
        source: "jira",
        credentials: {
          site_url: site,
          email: "bot@example.com",
          api_token: token,
        },
      },
      ctx("CHANNELS_CONNECTION_CREATE"),
    );

  const action = (
    connectionId: string,
    tool: string,
    args: Record<string, unknown> = {},
    role = "owner",
    auth?: Pick<StudioContext["auth"], "method">,
  ) =>
    CHANNELS_ACTION_CALL.handler(
      { connection_id: connectionId, tool, arguments: args },
      ctx("CHANNELS_ACTION_CALL", role, auth),
    ).then((out) => out.result as Record<string, unknown>);

  /** Connects the site, as Jira's first signed delivery leaves it. */
  const connectVerified = async () => {
    const { id } = (await connect()).connection;
    await new ChannelWebhookStorage(database.db).markVerified(id);
    return id;
  };

  const connections = () =>
    database.db
      .selectFrom("channels.connections")
      .selectAll()
      .where("organization_id", "=", ORG)
      .where("source", "=", "jira")
      .execute();

  const conversations = () =>
    database.db
      .selectFrom("channels.conversations")
      .select(["external_id", "kind", "title", "space", "raw", "deleted_at"])
      .where("organization_id", "=", ORG)
      .orderBy("external_id")
      .execute();

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
      VALUES ('mem-jira', ${USER}, ${ORG}, 'owner', ${new Date().toISOString()})
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    jiraConnections = new JiraConnectionStorage(
      database.db,
      new CredentialVault(KEY),
    );
    await new OrganizationSettingsStorage(database.db).upsert(ORG, {
      flags: { channels_enabled: true },
    });
    jira = fakeJira();
    globalThis.fetch = jira.fetchMock as unknown as typeof fetch;
    backfills = [];
    __setJiraBackfillStarterForTesting(async (args) => {
      backfills.push(args);
      return `wf-${args.conversationId}-${args.days}`;
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __setJiraBackfillStarterForTesting(null);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  describe("connecting a site", () => {
    it("creates the connection, named by the credential's account, and its credential, with no token", async () => {
      const out = await connect();
      expect(out.token).toBeUndefined();
      expect(out.connection).toMatchObject({
        source: "jira",
        external_id: "acc-bot",
        name: HOST,
        webhook_verified_at: null,
        virtual: false,
      });
      const [connection] = await connections();
      expect(connection?.source_linked_at).not.toBeNull();
      expect(await jiraConnections.getByOrg(ORG)).toMatchObject({
        connectionId: out.connection.id,
        siteUrl: `https://${HOST}`,
        email: "bot@example.com",
        apiToken: "good-token",
      });
      // Stored encrypted, and the webhook's signing secret made.
      const [token, webhook] = await database.db
        .selectFrom("credentials")
        .select(["type", "secret"])
        .orderBy("type")
        .execute();
      expect(token?.type).toBe("token");
      expect(token?.secret).not.toContain("good-token");
      expect(webhook?.type).toBe("webhook");
    });

    it("refuses a credential Jira doesn't accept, keeping nothing", async () => {
      await expect(connect("wrong-token")).rejects.toThrow(
        "Could not authenticate with Jira",
      );
      expect(await connections()).toEqual([]);
      expect(await jiraConnections.getByOrg(ORG)).toBeNull();
    });

    it("connecting the same site again updates its credential and its account", async () => {
      const first = await connect();
      // As an earlier release left it: named by the site.
      await database.db
        .updateTable("channels.connections")
        .set({ external_id: HOST, source_error: "Unauthorized (401)" })
        .where("id", "=", first.connection.id)
        .execute();
      jira.state.token = "rotated-token";
      const second = await connect("rotated-token", `https://${HOST}/`);
      expect(second.connection.id).toBe(first.connection.id);
      expect(await connections()).toEqual([
        expect.objectContaining({ external_id: "acc-bot", source_error: null }),
      ]);
      expect((await jiraConnections.getByOrg(ORG))?.apiToken).toBe(
        "rotated-token",
      );
    });

    it("refuses a second site while one is connected", async () => {
      await connect();
      await expect(
        connect("good-token", "other.atlassian.net"),
      ).rejects.toThrow("disconnect it before connecting another site");
      expect(await connections()).toHaveLength(1);
    });
  });

  describe("the webhook", () => {
    let connectionId: string;

    beforeEach(async () => {
      connectionId = (await connect()).connection.id;
    });

    it("is the native URL, with the signing secret for an owner or admin, the same each time", async () => {
      const owner = await action(connectionId, "webhook_setup");
      expect(owner.webhook_url).toBe(
        `https://studio.example.com/api/_channels/native/jira/${connectionId}/webhook`,
      );
      expect(owner.signing_secret).toMatch(/^[0-9a-f]{64}$/);
      expect(
        (await action(connectionId, "webhook_setup", {}, "admin"))
          .signing_secret,
      ).toBe(owner.signing_secret);
      // What deliveries are checked against.
      const checked = await new CredentialStorage(
        database.db,
        new CredentialVault(KEY),
      ).read({ organizationId: ORG, connectionId, purpose: "webhook" });
      expect(checked?.secret).toBe(String(owner.signing_secret));
    });

    it("never gives the secret to anyone else", async () => {
      const member = await action(connectionId, "webhook_setup", {}, "user");
      expect(member.webhook_url).toContain(connectionId);
      expect(member.signing_secret).toBeNull();
    });

    it("gives the secret in a person's own session: an agent's run and a key are told where it is", async () => {
      for (const method of [undefined, "studioJwt", "apiKey"] as const) {
        const setup = await action(connectionId, "webhook_setup", {}, "owner", {
          method,
        });
        expect(setup.webhook_url).toContain(connectionId);
        expect(setup.signing_secret).toBeNull();
      }
      await expect(
        action(connectionId, "save_board_selection", { board_ids: ["42"] }),
      ).rejects.toThrow("the connection's page in Studio");
    });

    it("must have been called before a board can be picked", async () => {
      const pick = () =>
        action(connectionId, "save_board_selection", { board_ids: ["42"] });
      await expect(pick()).rejects.toThrow(
        "Jira hasn't called this connection's webhook yet",
      );
      expect(await conversations()).toEqual([]);
      await new ChannelWebhookStorage(database.db).markVerified(connectionId);
      expect(await pick()).toMatchObject({ selected: ["board:42"] });
    });
  });

  describe("the statuses of its boards", () => {
    const statuses = (connectionId: string) =>
      jiraProvider.callTool({
        ctx: ctx("CHANNELS_ACTION_SEND"),
        target: { organizationId: ORG, connectionId },
        tool: "list_statuses",
        args: {},
        actor: { viewer: "member@example.com" },
        signal: new AbortController().signal,
      });

    it("are each selected board's columns, left to right; none with no board", async () => {
      const connectionId = await connectVerified();
      expect(await statuses(connectionId)).toEqual({ boards: [] });
      await action(connectionId, "save_board_selection", {
        board_ids: ["43", "42"],
      });
      const columns = [
        { name: "To Do", statuses: ["Status 10000"] },
        { name: "Done", statuses: ["Status 10001", "Status 10002"] },
      ];
      expect(await statuses(connectionId)).toEqual({
        boards: [
          { conversation_id: "board:42", columns },
          { conversation_id: "board:43", columns },
        ],
      });
    });
  });

  describe("its setup actions", () => {
    let connectionId: string;

    beforeEach(async () => {
      connectionId = await connectVerified();
    });

    it("lists the site's boards and which are selected", async () => {
      await action(connectionId, "save_board_selection", { board_ids: ["42"] });
      expect(
        await action(connectionId, "list_boards", { refresh: true }),
      ).toEqual({
        boards: [
          {
            id: "42",
            name: "Team board",
            type: "scrum",
            project_key: "EX",
            project_name: "Example",
            selected: true,
          },
          {
            id: "43",
            name: "Ops board",
            type: "kanban",
            project_key: "EX",
            project_name: "Example",
            selected: false,
          },
        ],
        truncated: false,
      });
    });

    it("saving a selection creates each board's conversation and starts its backfill", async () => {
      const out = await action(connectionId, "save_board_selection", {
        board_ids: ["42", 43],
      });
      expect(out).toEqual({
        selected: ["board:42", "board:43"],
        removed: [],
        backfills: [
          {
            conversation_id: "board:42",
            days: 90,
            workflow_id: "wf-board:42-90",
          },
          {
            conversation_id: "board:43",
            days: 90,
            workflow_id: "wf-board:43-90",
          },
        ],
      });
      expect(backfills).toEqual([
        {
          organizationId: ORG,
          connectionId,
          conversationId: "board:42",
          days: 90,
        },
        {
          organizationId: ORG,
          connectionId,
          conversationId: "board:43",
          days: 90,
        },
      ]);
      const [board42, board43] = await conversations();
      expect(board42).toMatchObject({
        external_id: "board:42",
        kind: "scrum",
        title: "Team board",
        space: "EX",
        deleted_at: null,
      });
      expect(board43).toMatchObject({ kind: "kanban", title: "Ops board" });
      expect(board42?.raw).toEqual({
        boardId: "42",
        type: "scrum",
        filterId: "77",
        scopeJql: 'project = "EX"',
        scopeJqlAt: expect.any(String),
        projectKeys: ["EX"],
        columns: [
          { name: "To Do", statusIds: ["10000"] },
          { name: "Done", statusIds: ["10001", "10002"] },
        ],
      });
      const {
        conversations: [listed],
      } = await channels.listConversations(ORG, {
        connectionId,
        conversationId: "board:42",
        limit: 1,
      });
      expect(
        listed?.labels.map((l) => [l.key, l.value, l.source]).sort(),
      ).toEqual([
        ["jira_project", "EX", "ingest"],
        ["jira_site", HOST, "ingest"],
      ]);
    });

    it("unpicking a board soft-deletes it with its messages kept; picking it again restores it", async () => {
      await action(connectionId, "save_board_selection", {
        board_ids: ["42", "43"],
      });
      await channels.ingest(ORG, connectionId, [
        {
          type: "message.upsert",
          message: {
            id: "issue:10001",
            conversation_id: "board:43",
            thread_id: "issue:10001",
            ts: new Date("2026-11-02T12:00:00.000Z"),
            text: "EX-1",
          },
        },
      ]);
      const cursor = { backfill: { days: 90, issues: 1 } };
      await channels.mergeConversationCursor(
        ORG,
        connectionId,
        "board:43",
        cursor,
      );
      backfills = [];

      const unpicked = await action(connectionId, "save_board_selection", {
        board_ids: ["42"],
      });
      expect(unpicked).toMatchObject({ removed: ["board:43"], backfills: [] });
      let [, board43] = await conversations();
      expect(board43?.deleted_at).not.toBeNull();
      const kept = await database.db
        .selectFrom("channels.messages")
        .select(["external_id", "deleted_at"])
        .where("conversation_id", "=", "board:43")
        .execute();
      expect(kept).toEqual([{ external_id: "issue:10001", deleted_at: null }]);
      // A webhook no longer writes to it.
      expect(
        (await channels.listConversationRaws(ORG, connectionId)).map(
          (r) => r.id,
        ),
      ).toEqual(["board:42"]);

      const repicked = await action(connectionId, "save_board_selection", {
        board_ids: ["42", "43"],
      });
      expect(repicked).toMatchObject({
        removed: [],
        backfills: [{ conversation_id: "board:43" }],
      });
      [, board43] = await conversations();
      expect(board43?.deleted_at).toBeNull();
      // How far its backfill got survives the refresh of its raw.
      expect(board43?.raw).toMatchObject({ cursor });
      expect(backfills.map((b) => b.conversationId)).toEqual(["board:43"]);
    });

    it("a board the credential can't read fails the save before anything changes", async () => {
      await action(connectionId, "save_board_selection", { board_ids: ["42"] });
      jira.state.unreadableBoard = "43";
      backfills = [];
      const refused = await action(connectionId, "save_board_selection", {
        board_ids: ["43"],
      }).catch((e: unknown) => e);
      // Jira's 404 is the channel's refusal: logged, redacted, masked for a key.
      expect(refused).toBeInstanceOf(ChannelRefusal);
      expect((refused as ChannelRefusal).detail).toContain("404");
      const rows = await conversations();
      expect(rows.map((r) => [r.external_id, r.deleted_at])).toEqual([
        ["board:42", null],
      ]);
      expect(backfills).toEqual([]);
    });

    it("backfills one selected board again, over a window it is given", async () => {
      await action(connectionId, "save_board_selection", { board_ids: ["42"] });
      backfills = [];
      expect(
        await action(connectionId, "backfill_board", {
          conversation_id: "board:42",
          days: 7,
        }),
      ).toEqual({
        conversation_id: "board:42",
        days: 7,
        workflow_id: "wf-board:42-7",
      });
      await expect(
        action(connectionId, "backfill_board", {
          conversation_id: "board:42",
          days: 0,
        }),
      ).rejects.toThrow("days");
      await expect(
        action(connectionId, "backfill_board", {
          conversation_id: "board:43",
          days: 7,
        }),
      ).rejects.toThrow(NOT_ITS_CONVERSATION);
      await expect(
        action(connectionId, "backfill_board", {
          conversation_id: "board:42",
          days: 7,
          jql: "project = OTHER",
        }),
      ).rejects.toThrow("doesn't take 'jql'");
      expect(backfills).toHaveLength(1);
    });

    it("disconnects only when confirmed, deleting the credential and the channel", async () => {
      await action(connectionId, "save_board_selection", { board_ids: ["42"] });
      await expect(
        action(connectionId, "disconnect", { confirm: false }),
      ).rejects.toThrow("confirm");
      const out = await action(connectionId, "disconnect", { confirm: true });
      expect(out.disconnected).toBe(true);
      expect(String(out.note)).toContain("webhook");
      expect(await jiraConnections.getByOrg(ORG)).toBeNull();
      expect(await connections()).toEqual([]);
      expect(await conversations()).toEqual([]);
    });

    it("deleting the connection leaves no credential and lets another site connect", async () => {
      // As before migration 330.
      await sql`
        INSERT INTO org_jira_integrations
          (organization_id, site_url, email, api_token, created_by, connection_id)
        VALUES (${ORG}, 'https://example.atlassian.net', 'bot@example.com',
          'encrypted', ${USER}, ${connectionId})
      `.execute(database.db);
      await CHANNELS_CONNECTION_DELETE.handler(
        { id: connectionId },
        ctx("CHANNELS_CONNECTION_DELETE"),
      );
      expect(
        await database.db.selectFrom("credentials").select("id").execute(),
      ).toEqual([]);
      const old = sql`SELECT 1 FROM org_jira_integrations`;
      expect((await old.execute(database.db)).rows).toEqual([]);
      const { connection } = await connect("good-token", "other.atlassian.net");
      expect(connection.name).toBe("other.atlassian.net");
    });
  });
});
