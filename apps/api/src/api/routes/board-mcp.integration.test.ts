/**
 * The task board's MCP server over HTTP, against the real app and Postgres:
 * whoever the OAuth token belongs to gets the access they have in Studio, at
 * the address they opened, and the page reaches the board's tools only.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  setSystemTime,
  vi,
} from "bun:test";
import { rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createDecopilotThreadStatusEvent } from "@decocms/shared/sdk";
import { sleep } from "@decocms/shared/std";
import {
  BOARD_APP_CHANGES_TOOL,
  BOARD_APP_MAX_CALLS,
  BOARD_APP_READ_TOOL,
  BOARD_APP_READS,
  BOARD_APP_UPLOAD_TOOL,
  BOARD_APP_WRITE_TOOL,
  type BoardAppAnswers,
  type BoardAppCall,
  type BoardAppCalls,
  type BoardAppChanges,
  type BoardAppCursor,
  type BoardAppUpload,
} from "@decocms/shared/task-board-app";
import { sql } from "kysely";
import { auth } from "../../auth";
import { IMPLEMENTER_SYSTEM_KEY } from "../../automations/builtin";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { sseHub } from "../../event-bus";
import { mcpKeyMetadata } from "../../mcp-clients/virtual-mcp/mint-endpoint";
import { getSettings } from "../../settings";
import { createAutomationsStorage } from "../../storage/automations";
import { OrgSsoConfigStorage } from "../../storage/org-sso-config";
import { OrgSsoSessionStorage } from "../../storage/org-sso-sessions";
import { RepositoryStorage } from "../../storage/repositories";
import { TaskBoardStorage } from "../../storage/task-board";
import { SqlThreadStorage } from "../../storage/threads";
import type { TaskBoardItem } from "../../storage/types";
import { VirtualMCPStorage } from "../../storage/virtual";
import { resolveToolByName } from "../../tools";
import { createApp } from "../app";

const ORG = "org_board_mcp";
const BIG_ORG = "org_board_mcp_big";
const SSO_ORG = "org_board_mcp_sso";
const OPEN = "vir_board_mcp_open";
const SECOND = "vir_board_mcp_second";
const HIDDEN = "vir_board_mcp_hidden";

/** A bearer token here is the id of the user it was issued to, or an API key
 *  of the owner's. */
const OWNER = "user_board_mcp_owner";
const MEMBER = "user_board_mcp_member";
/** A member whose role reaches the open project only. */
const LIMITED = "user_board_mcp_limited";
const OUTSIDER = "user_board_mcp_outsider";

/** What each API key may call. */
const KEYS: Record<string, string[]> = {
  key_run: ["*"],
  key_cards: ["TASK_BOARD_ITEM_LIST"],
  key_members: ["TASK_BOARD_ITEM_LIST", "ORGANIZATION_MEMBER_LIST"],
};
const RUN_THREAD = "thrd_board_mcp_run";

/** What a host may cut a tool's answer at. */
const HOST_LIMIT = 4_000_000;

describe("the task board's MCP server", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let taskBoard: TaskBoardStorage;
  let threads: SqlThreadStorage;
  const cards: Record<string, string> = {};

  const send = (
    user: string | null,
    address: string,
    method: string,
    params: object = {},
  ) =>
    app.fetch(
      new Request(`http://studio.localhost/api/${address}`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(user && { authorization: `Bearer ${user}` }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
  const ask = async <T>(...request: Parameters<typeof send>): Promise<T> => {
    const res = await send(...request);
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: T }).result;
  };
  const board = (projects?: string) =>
    `${ORG}/mcp/board${projects ? `/${projects}` : ""}`;

  const callTool = async <T>(
    name: string,
    user: string,
    address: string,
    input: object,
  ): Promise<T> => {
    const { structuredContent } = await ask<{ structuredContent: T }>(
      user,
      address,
      "tools/call",
      { name, arguments: input },
    );
    return structuredContent;
  };
  /** Calls one of the page's tools, and unpacks its answer. */
  const callPage = async <T = BoardAppAnswers>(
    ...call: Parameters<typeof callTool>
  ): Promise<T> => {
    const { gzip } = await callTool<{ gzip: string }>(...call);
    return JSON.parse(gunzipSync(Buffer.from(gzip, "base64")).toString()) as T;
  };
  const read = async (
    user: string,
    address: string,
    ...calls: BoardAppCall[]
  ) => (await callPage(BOARD_APP_READ_TOOL, user, address, { calls })).results;
  const change = async (
    user: string,
    address: string,
    ...calls: BoardAppCall[]
  ) => (await callPage(BOARD_APP_WRITE_TOOL, user, address, { calls })).results;
  const session = async (user: string, address: string) => {
    const input: BoardAppCalls = { session: true, calls: [] };
    return (await callPage(BOARD_APP_READ_TOOL, user, address, input)).session;
  };
  const list = async (user: string, address: string, input = {}) => {
    const [answer] = await read(user, address, {
      tool: "TASK_BOARD_ITEM_LIST",
      input,
    });
    expect(answer?.status).toBe(200);
    return answer!.body as { items: TaskBoardItem[]; repos: string[] };
  };
  const titles = async (user: string, address: string) =>
    (await list(user, address)).items.map((card) => card.title).sort();

  beforeAll(async () => {
    vi.spyOn(auth.api, "getMcpSession").mockImplementation((async ({
      headers,
    }: {
      headers: Headers;
    }) => {
      const userId = headers.get("authorization")?.slice("Bearer ".length);
      return userId && !KEYS[userId]
        ? {
            userId,
            clientId: null,
            scopes: "openid profile email offline_access",
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
          }
        : null;
    }) as never);
    vi.spyOn(auth.api, "verifyApiKey").mockImplementation((async ({
      body: { key },
    }: {
      body: { key: string };
    }) => {
      const organization = { id: ORG, slug: ORG, name: ORG };
      return {
        valid: key in KEYS,
        key: {
          id: key,
          name: key,
          referenceId: OWNER,
          permissions: { self: KEYS[key] },
          metadata:
            key === "key_run"
              ? mcpKeyMetadata({
                  organization,
                  target: "thread",
                  threadId: RUN_THREAD,
                })
              : { organization },
        },
      };
    }) as never);

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const { db } = database;
    taskBoard = new TaskBoardStorage(db);
    threads = new SqlThreadStorage(db);
    const now = new Date().toISOString();

    for (const user of [OWNER, MEMBER, LIMITED, OUTSIDER]) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${user}, ${`${user}@board.test`}, true, ${user}, ${now}, ${now})
      `.execute(db);
    }
    const join = (organizationId: string, userId: string, role: string) =>
      sql`
        INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
        VALUES (${crypto.randomUUID()}, ${organizationId}, ${userId}, ${role}, ${now})
      `.execute(db);
    for (const org of [ORG, BIG_ORG, SSO_ORG]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${org}, ${`Name of ${org}`}, ${org}, ${now})
      `.execute(db);
      await join(org, OWNER, "owner");
    }
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES (${crypto.randomUUID()}, ${ORG}, 'limited', ${JSON.stringify({ projects: [OPEN] })}, ${now})
    `.execute(db);
    await join(ORG, MEMBER, "user");
    await join(ORG, LIMITED, "limited");

    const virtualMcps = new VirtualMCPStorage(db);
    const repositories = new RepositoryStorage(db);
    const automations = createAutomationsStorage(db);
    for (const [id, title] of [
      [OPEN, "Open"],
      [SECOND, "Second"],
      [HIDDEN, "Hidden"],
    ] as const) {
      await virtualMcps.create(
        ORG,
        OWNER,
        {
          title,
          connections: [],
          status: "active",
          pinned: false,
          metadata: {
            instructions: null,
            repository: {
              url: `https://github.com/acme/${id}`,
              owner: "acme",
              name: id,
            },
          },
        },
        { id },
      );
      const card = await taskBoard.create({
        organizationId: ORG,
        title: `${title} card`,
        description: `Body of the ${title} card`,
        virtualMcpId: id,
        by: OWNER,
      });
      cards[id] = card.id;
      await repositories.upsert({
        organizationId: ORG,
        ref: { provider: "github", host: "github.com", path: `acme/${id}` },
      });
      await automations.create({
        organization_id: ORG,
        name: `${title} automation`,
        created_by: OWNER,
        messages: "[]",
        models: "{}",
        virtual_mcp_id: id,
      });
    }
    await db
      .insertInto("automations")
      .values({
        id: crypto.randomUUID(),
        organization_id: ORG,
        name: "Built in",
        active: true,
        created_by: OWNER,
        messages: "[]",
        models: "{}",
        tools: null,
        temperature: 0.5,
        max_agent_steps: null,
        virtual_mcp_id: HIDDEN,
        system_key: IMPLEMENTER_SYSTEM_KEY,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await taskBoard.create({
      organizationId: ORG,
      title: "Unfiled card",
      by: OWNER,
    });
    await threads.create({
      id: RUN_THREAD,
      organization_id: ORG,
      created_by: OWNER,
    });
    await threads.setRunFence(RUN_THREAD, "fence");

    app = await createApp({ database, disableNats: true });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeTestPgDatabase(database);
    rmSync(`./data/assets/${ORG}`, { recursive: true, force: true });
  });

  describe("access", () => {
    it("sends whoever has no token to Studio's sign-in", async () => {
      for (const address of [
        board(),
        board(OPEN),
        board(`${OPEN},${SECOND}`),
      ]) {
        const res = await send(null, address, "tools/list");
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain(
          `resource_metadata="http://studio.localhost/api/${address}/.well-known/oauth-protected-resource"`,
        );
      }
    });

    it("refuses someone who isn't in the organization", async () => {
      for (const address of [board(), board(OPEN)]) {
        const res = await send(OUTSIDER, address, "tools/list");
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain("Name of");
      }
    });

    it("shows a member the whole board, and the projects an address names", async () => {
      expect(await titles(MEMBER, board())).toEqual([
        "Hidden card",
        "Open card",
        "Second card",
        "Unfiled card",
      ]);
      expect(await titles(MEMBER, board(OPEN))).toEqual(["Open card"]);
      expect(await titles(MEMBER, board(`${OPEN},${SECOND}`))).toEqual([
        "Open card",
        "Second card",
      ]);
    });

    it("keeps a role limited to some projects to those", async () => {
      expect(await titles(LIMITED, board())).toEqual([
        "Open card",
        "Unfiled card",
      ]);
      expect(await titles(LIMITED, board(OPEN))).toEqual(["Open card"]);
    });

    it("answers for a project the role hides as for one that doesn't exist", async () => {
      const refusals = await Promise.all(
        [HIDDEN, `${OPEN},${HIDDEN}`, "vir_none", `${OPEN},vir_none`].map(
          async (projects) => {
            const res = await send(LIMITED, board(projects), "tools/list");
            return { status: res.status, body: await res.json() };
          },
        ),
      );
      for (const refusal of refusals) {
        expect(refusal).toEqual({
          status: 404,
          body: { error: "Project not found" },
        });
      }
    });

    it("refuses a run's key, which is for its own thread", async () => {
      expect((await send("key_run", board(), "tools/list")).status).toBe(403);
      expect((await send("key_cards", board(), "tools/list")).status).toBe(200);
    });

    it("follows the organization's SSO rule", async () => {
      const { db } = database;
      await new OrgSsoConfigStorage(
        db,
        new CredentialVault(getSettings().encryptionKey),
      ).upsert(SSO_ORG, {
        issuer: "https://sso.board.test",
        clientId: "client",
        clientSecret: "secret",
        domain: "board.test",
        enforced: true,
      });
      const address = `${SSO_ORG}/mcp/board`;
      expect((await send(OWNER, address, "tools/list")).status).toBe(403);
      await new OrgSsoSessionStorage(db).upsert(OWNER, SSO_ORG);
      expect((await send(OWNER, address, "tools/list")).status).toBe(200);
    });
  });

  describe("the server", () => {
    it("offers a model one tool, which opens the page", async () => {
      const { tools } = await ask<{
        tools: { name: string; _meta?: { ui?: object } }[];
      }>(MEMBER, board(), "tools/list");
      expect(tools.map(({ name, _meta }) => [name, _meta?.ui])).toEqual([
        ["TASK_BOARD_OPEN", { resourceUri: "ui://studio/task-board" }],
        [BOARD_APP_READ_TOOL, { visibility: ["app"] }],
        [BOARD_APP_WRITE_TOOL, { visibility: ["app"] }],
        [BOARD_APP_CHANGES_TOOL, { visibility: ["app"] }],
        [BOARD_APP_UPLOAD_TOOL, { visibility: ["app"] }],
      ]);
    });

    it("calls read-only what changes nothing", () => {
      const changing = BOARD_APP_READS.filter(
        (name) => resolveToolByName(name)?.annotations?.readOnlyHint === false,
      );
      expect(changing).toEqual([]);
    });

    it("lets the page reach Studio's own origin only", async () => {
      const { contents } = await ask<{
        contents: {
          text: string;
          mimeType: string;
          _meta: { ui: { csp: Record<string, string[]> } };
        }[];
      }>(MEMBER, board(), "resources/read", { uri: "ui://studio/task-board" });
      const [resource] = contents;
      expect(resource?.mimeType).toBe("text/html;profile=mcp-app");
      const [origin] = resource!._meta.ui.csp.resourceDomains!;
      expect(resource!._meta.ui.csp).toEqual({
        resourceDomains: [origin!],
        connectDomains: [origin!],
      });
      const loaded = [...resource!.text.matchAll(/(?:src|href)="([^"]+)"/g)];
      expect(loaded).toHaveLength(2);
      for (const [, url] of loaded) expect(new URL(url!).origin).toBe(origin!);
    });
  });

  describe("the page's calls", () => {
    const update = (id: string | undefined, input: object) => ({
      tool: "TASK_BOARD_ITEM_UPDATE",
      input: { id, ...input },
    });
    const create = (title: string, input: object = {}) => ({
      tool: "TASK_BOARD_ITEM_CREATE",
      input: { title, ...input },
    });

    it("run the board's own tools and no other", async () => {
      const reads = await read(
        OWNER,
        board(),
        { tool: "API_KEY_LIST", input: {} },
        { tool: "COLLECTION_CONNECTIONS_GET", input: { id: OPEN } },
        { tool: BOARD_APP_READ_TOOL, input: { calls: [] } },
        create("Through the read-only tool"),
        { tool: "TASK_BOARD_SPRINT_LIST", input: {} },
      );
      expect(reads.map(({ status }) => status)).toEqual([
        404, 404, 404, 404, 200,
      ]);
      const changes = await change(
        OWNER,
        board(),
        { tool: "API_KEY_CREATE", input: { name: "key" } },
        { tool: "TASK_BOARD_ITEM_LIST", input: {} },
      );
      expect(changes.map(({ status }) => status)).toEqual([404, 404]);
    });

    it("are checked and answered one by one", async () => {
      const reads = await read(
        MEMBER,
        board(),
        { tool: "TASK_BOARD_ITEM_LIST", input: {} },
        // A plain member may not: the call before it was allowed.
        { tool: "TAGS_LIST", input: {} },
        { tool: "TASK_BOARD_ITEM_LIST", input: { ids: [cards[OPEN]] } },
      );
      expect(reads.map(({ status }) => status)).toEqual([200, 403, 200]);
      expect(reads[2]?.body).toMatchObject({
        items: [{ id: cards[OPEN], description: "Body of the Open card" }],
      });
      const changes = await change(
        MEMBER,
        board(),
        create(""),
        update("none", { title: "x" }),
        update(cards[OPEN], { priority: "high" }),
      );
      expect(changes.map(({ status }) => status)).toEqual([400, 500, 200]);
    });

    it("don't take another organization", async () => {
      const [result] = await read(OWNER, board(), {
        tool: "TASK_BOARD_ITEM_LIST",
        input: { org: BIG_ORG },
      });
      expect(result?.status).toBe(400);
    });

    it("change one card in the order made, one at a time", async () => {
      const { id } = await taskBoard.create({
        organizationId: ORG,
        title: "Draft",
        virtualMcpId: OPEN,
        by: OWNER,
      });
      const save = TaskBoardStorage.prototype.update;
      const slowSave = vi
        .spyOn(TaskBoardStorage.prototype, "update")
        .mockImplementationOnce(async function (
          this: TaskBoardStorage,
          ...args
        ) {
          await Bun.sleep(100);
          return save.apply(this, args);
        });
      const saves = await change(
        OWNER,
        board(),
        update(id, { title: "First", assigneeId: MEMBER }),
        update(id, { title: "Second", assigneeId: MEMBER, priority: "high" }),
      );
      slowSave.mockRestore();
      expect(saves.map(({ status }) => status)).toEqual([200, 200]);
      expect(await taskBoard.getById(id, ORG)).toMatchObject({
        title: "Second",
        assigneeId: MEMBER,
        priority: "high",
      });
      // The second save found the card assigned: whoever it was given to isn't
      // told, or started, twice.
      const assigned = (await taskBoard.listActivity(id, ORG)).filter(
        ({ action }) => action === "assignee_changed",
      );
      expect(assigned).toHaveLength(1);
    });

    it("file a card that names no project in the address's first", async () => {
      const created = await change(
        OWNER,
        board(`${SECOND},${OPEN}`),
        create("Unnamed"),
        // What the board's form sends for none.
        create("None", { virtualMcpId: null, repo: null }),
        create("Named", { virtualMcpId: OPEN }),
      );
      expect(created.map(({ body }) => body.item)).toMatchObject([
        { virtualMcpId: SECOND, repo: `acme/${SECOND}` },
        { virtualMcpId: SECOND, repo: `acme/${SECOND}` },
        { virtualMcpId: OPEN, repo: `acme/${OPEN}` },
      ]);
      const [unfiled] = await change(OWNER, board(), create("Unnamed"));
      expect(unfiled?.body.item).toMatchObject({
        virtualMcpId: null,
        repo: null,
      });
    });

    it("stay in the projects the address names", async () => {
      const address = board(OPEN);
      const results = await change(
        OWNER,
        address,
        update(cards[HIDDEN], { title: "renamed" }),
        update(cards[OPEN], { virtualMcpId: HIDDEN }),
        update(cards[OPEN], { virtualMcpId: null, repo: null }),
        create("Elsewhere", { virtualMcpId: HIDDEN }),
      );
      expect(results.map(({ status }) => status)).toEqual([500, 500, 400, 500]);
      expect((await taskBoard.getById(cards[HIDDEN]!, ORG))?.title).toBe(
        "Hidden card",
      );
      expect((await taskBoard.getById(cards[OPEN]!, ORG))?.virtualMcpId).toBe(
        OPEN,
      );
      expect(await titles(OWNER, board())).not.toContain("Elsewhere");
    });

    it("don't move a card out of the address by linking a chat", async () => {
      const { id } = await taskBoard.create({
        organizationId: ORG,
        title: "By repository",
        repo: `acme/${OPEN}`,
        by: OWNER,
      });
      const chat = await threads.create({
        organization_id: ORG,
        created_by: OWNER,
        virtual_mcp_id: SECOND,
      });
      const link = update(id, { linkThreadId: chat.id });
      const [refused] = await change(OWNER, board(OPEN), link);
      expect(refused?.status).toBe(400);
      expect((await taskBoard.getById(id, ORG))?.threads).toEqual([]);
      const [linked] = await change(OWNER, board(`${OPEN},${SECOND}`), link);
      expect(linked?.status).toBe(200);
    });

    it("name nothing of another project", async () => {
      const read4 = async (address: string) => {
        const [project, connections, repositories, automations] = await read(
          OWNER,
          address,
          { tool: "COLLECTION_VIRTUAL_MCP_GET", input: { id: HIDDEN } },
          { tool: "COLLECTION_CONNECTIONS_LIST", input: {} },
          { tool: "REPOSITORY_LIST", input: {} },
          { tool: "AUTOMATION_LIST", input: {} },
        );
        return { project, connections, repositories, automations };
      };
      const names = (rows: unknown, field: string) =>
        (rows as Record<string, unknown>[]).map((row) => row[field]).sort();

      const whole = await read4(board());
      expect(whole.project?.body.item).toMatchObject({ id: HIDDEN });
      expect(names(whole.repositories?.body.repositories, "path")).toEqual(
        [HIDDEN, OPEN, SECOND].map((id) => `acme/${id}`),
      );
      expect(names(whole.automations?.body.automations, "name")).toEqual([
        "Built in",
        "Hidden automation",
        "Open automation",
        "Second automation",
      ]);

      const one = await read4(board(OPEN));
      expect(one.project?.body.item).toBeNull();
      expect(one.connections?.body.items).toEqual([]);
      expect(names(one.repositories?.body.repositories, "path")).toEqual([
        `acme/${OPEN}`,
      ]);
      expect(names(one.automations?.body.automations, "name")).toEqual([
        "Built in",
        "Open automation",
      ]);
    });

    it("tell the page who is looking, and nobody's e-mail", async () => {
      const seen = await session(LIMITED, board(OPEN));
      expect(seen).toMatchObject({
        organization: { id: ORG, slug: ORG, name: `Name of ${ORG}` },
        user: { id: LIMITED },
        role: "limited",
        projects: [{ id: OPEN, title: "Open" }],
      });
      expect(seen?.members.map(({ userId }) => userId).sort()).toEqual([
        LIMITED,
        MEMBER,
        OWNER,
      ]);
      expect(JSON.stringify([seen?.user, seen?.members])).not.toContain(
        "@board.test",
      );
      expect(
        (await session(OWNER, board(`${SECOND},${OPEN}`)))?.projects,
      ).toEqual([
        { id: SECOND, title: "Second" },
        { id: OPEN, title: "Open" },
      ]);
    });

    it("name the members only to a key that may list them", async () => {
      expect((await session("key_cards", board()))?.members).toEqual([]);
      expect((await session("key_members", board()))?.members).toHaveLength(3);
    });

    it("bring a board of 3,000 cards in one answer", async () => {
      const { db } = database;
      // Random titles compress worse than a real board's.
      await sql`
        INSERT INTO task_board_items (id, organization_id, title, description, status, key_seq, sort_order, created_by, created_at, updated_by, updated_at)
        SELECT 'card_' || n, ${BIG_ORG},
          md5(random()::text) || ' ' || md5(random()::text) || ' ' || md5(random()::text),
          repeat(md5(random()::text), 100),
          (ARRAY['triage', 'todo', 'in_progress', 'in_review', 'done'])[1 + n % 5],
          n, n, ${OWNER}, now(), ${OWNER}, now()
        FROM generate_series(1, 3000) AS n
      `.execute(db);
      await sql`
        INSERT INTO threads (id, organization_id, title, status, created_by, updated_by, virtual_mcp_id, created_at, updated_at)
        SELECT 'thread_' || n, ${BIG_ORG}, md5(random()::text) || ' ' || md5(random()::text), 'completed', ${OWNER}, ${OWNER}, '', now(), now()
        FROM generate_series(1, 15000) AS n
      `.execute(db);
      await sql`
        INSERT INTO task_board_item_threads (task_board_item_id, thread_id, organization_id)
        SELECT 'card_' || (1 + n % 3000), 'thread_' || n, ${BIG_ORG}
        FROM generate_series(1, 15000) AS n
      `.execute(db);

      const address = `${BIG_ORG}/mcp/board`;
      const res = await send(OWNER, address, "tools/call", {
        name: BOARD_APP_READ_TOOL,
        arguments: { calls: [{ tool: "TASK_BOARD_ITEM_LIST", input: {} }] },
      });
      expect((await res.text()).length).toBeLessThan(HOST_LIMIT);

      const { items } = await list(OWNER, address);
      expect(items).toHaveLength(3000);
      expect(items[0]?.description).toBeNull();
      expect(items[0]?.threads).toHaveLength(5);
      // Uncompressed it would not fit.
      expect(JSON.stringify(items).length).toBeGreaterThan(HOST_LIMIT);

      // Half a megabyte each.
      const ids = items.slice(0, 100).map(({ id }) => id);
      const answers = await read(
        OWNER,
        address,
        ...Array<BoardAppCall>(BOARD_APP_MAX_CALLS).fill({
          tool: "TASK_BOARD_ITEM_LIST",
          input: { ids },
        }),
      );
      expect(answers[0]?.status).toBe(200);
      expect(answers.at(-1)?.status).toBe(413);
    }, 60_000);
  });

  describe("the page's wait for changes", () => {
    const start = async (user: string, address: string) =>
      (await session(user, address))!.changes;
    const wait = (user: string, address: string, cursor: BoardAppCursor) =>
      callPage<BoardAppChanges>(BOARD_APP_CHANGES_TOOL, user, address, {
        cursor,
      });
    /** Someone else saves the card, in Studio. */
    const save = async (project: string, description: string) => {
      const [saved] = await change(OWNER, board(), {
        tool: "TASK_BOARD_ITEM_UPDATE",
        input: { id: cards[project], description },
      });
      expect(saved?.status).toBe(200);
    };
    const summary = ({ events }: BoardAppChanges) =>
      events.map(({ type, data }) => [
        type,
        (data as { id: string }).id,
        (data as { description?: string }).description,
      ]);

    it("ends when a card changes, with the card", async () => {
      const waiting = wait(MEMBER, board(), await start(MEMBER, board()));
      await sleep(300);
      await save(OPEN, "during a wait");
      expect(summary(await waiting)).toEqual([
        ["task-board.item.updated", cards[OPEN], "during a wait"],
      ]);
    });

    it("brings what changed since the one before, once", async () => {
      const cursor = await start(MEMBER, board());
      await save(OPEN, "first");
      await save(OPEN, "second");
      const changes = await wait(MEMBER, board(), cursor);
      expect(changes.missed).toBe(false);
      expect(summary(changes)).toEqual([
        ["task-board.item.updated", cards[OPEN], "second"],
      ]);
      await save(SECOND, "third");
      expect(summary(await wait(MEMBER, board(), changes.cursor))).toEqual([
        ["task-board.item.updated", cards[SECOND], "third"],
      ]);
    });

    it("says of a card out of the person's projects only that it left", async () => {
      for (const [user, address] of [
        [LIMITED, board()],
        [LIMITED, board(OPEN)],
        [MEMBER, board(OPEN)],
      ] as const) {
        const cursor = await start(user, address);
        await save(HIDDEN, "not for them");
        await save(OPEN, "for them");
        const { events } = await wait(user, address, cursor);
        expect(events).toMatchObject([
          { type: "task-board.item.deleted", data: { id: cards[HIDDEN] } },
          { type: "task-board.item.updated", data: { id: cards[OPEN] } },
        ]);
        expect(events[0]?.data).toEqual({ id: cards[HIDDEN] });
      }
    });

    it("brings the status of the runs on the person's board, and of no other chat", async () => {
      const run = async (project: string) => {
        const { id } = await threads.create({
          organization_id: ORG,
          created_by: OWNER,
        });
        await taskBoard.linkThread(cards[project]!, id, ORG);
        return id;
      };
      const shown = await run(OPEN);
      const hidden = await run(HIDDEN);
      const cursor = await start(LIMITED, board());
      for (const chat of [RUN_THREAD, hidden, shown]) {
        sseHub.emit(
          ORG,
          createDecopilotThreadStatusEvent(chat, "completed", {
            title: "Chat",
          }),
        );
      }
      const { events } = await wait(LIMITED, board(), cursor);
      expect(events).toEqual([
        {
          type: "decopilot.thread.status",
          subject: shown,
          data: { status: "completed" },
        },
      ]);
    });

    it("sends a page that was away for too long to read the board again", async () => {
      const cursor = { at: Date.now() - 3_600_000, seen: [] };
      expect(await wait(MEMBER, board(), cursor)).toMatchObject({
        missed: true,
        events: [],
      });
    });
  });

  describe("files", () => {
    const SHOT = new TextEncoder().encode("not really a PNG");
    const link = (user: string, name: string, type: string) =>
      callTool<BoardAppUpload>(BOARD_APP_UPLOAD_TOOL, user, board(), {
        name,
        type,
      });
    const put = async (url: string, body: Uint8Array<ArrayBuffer> = SHOT) =>
      app.fetch(
        new Request(url, {
          method: "PUT",
          headers: { origin: "https://host.example" },
          body,
        }),
      );
    const get = async (url: string) => app.fetch(new Request(url));
    const at = async <T>(later: number, act: () => Promise<T>): Promise<T> => {
      setSystemTime(Date.now() + later);
      try {
        return await act();
      } finally {
        setSystemTime();
      }
    };

    it("are stored where the web's editor puts them, from any origin", async () => {
      const shot = await link(MEMBER, "image.png", "image/png");
      expect(shot.path).toMatch(/^editor-images\/[0-9a-f-]{36}\.png$/);
      const stored = await put(shot.uploadUrl);
      expect(stored.status).toBe(200);
      expect(stored.headers.get("access-control-allow-origin")).toBe("*");
      expect(await stored.json()).toMatchObject({
        entry: { path: shot.path, updatedBy: MEMBER },
      });

      const image = await get(shot.images[`uploads/${shot.path}`]!);
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect(await image.bytes()).toEqual(SHOT);

      const notes = await link(MEMBER, "notes.PDF", "application/pdf");
      expect(notes.path).toMatch(/^editor-files\/[0-9a-f-]{36}\.PDF$/);
      expect(notes.images).toEqual({});
    });

    it("have a link each, for that file, a few minutes and the web's size", async () => {
      const [first, second] = await Promise.all([
        link(MEMBER, "a.png", "image/png"),
        link(MEMBER, "b.png", "image/png"),
      ]);
      const dot = (url: string) => url.lastIndexOf(".");
      const firstWithSecondSignature =
        first.uploadUrl.slice(0, dot(first.uploadUrl)) +
        second.uploadUrl.slice(dot(second.uploadUrl));
      for (const refused of [
        firstWithSecondSignature,
        first.uploadUrl.replace("/fs/uploads/", "/fs/home/"),
        first.uploadUrl.replace(`/api/${ORG}/`, `/api/${BIG_ORG}/`),
      ]) {
        expect((await put(refused)).status).toBe(404);
      }
      expect(
        (await put(first.uploadUrl, new Uint8Array(10 * 1024 * 1024 + 1)))
          .status,
      ).toBe(413);
      expect((await at(6 * 60_000, () => put(first.uploadUrl))).status).toBe(
        404,
      );
      expect((await put(first.uploadUrl)).status).toBe(200);
    });

    it("have no link for who may not store one in Studio", async () => {
      const refused = await ask<{ isError: boolean; content: unknown }>(
        "key_cards",
        board(),
        "tools/call",
        {
          name: BOARD_APP_UPLOAD_TOOL,
          arguments: { name: "a.png", type: "image/png" },
        },
      );
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("ORG_FS_WRITE");
    });

    it("answer another origin on the upload link alone", async () => {
      const preflight = (path: string) =>
        app.fetch(
          new Request(`http://studio.localhost/api/${ORG}/fs/${path}`, {
            method: "OPTIONS",
            headers: {
              origin: "https://host.example",
              "access-control-request-method": "PUT",
              "access-control-request-headers": "content-type",
            },
          }),
        );
      const upload = await preflight("uploads/upload/token");
      expect(upload.headers.get("access-control-allow-origin")).toBe("*");
      expect(upload.headers.get("access-control-allow-methods")).toBe("PUT");
      expect(upload.headers.get("access-control-allow-credentials")).toBeNull();
      const file = await preflight("uploads/file");
      expect(file.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("show the images of the cards a person was given", async () => {
      const address = (volume: string, path: string, org = ORG) =>
        `/api/${org}/fs/${volume}/read?path=${encodeURIComponent(path)}`;
      const shown = address("uploads", "editor-images/one.png");
      const inComment = address("uploads", "editor-images/two.webp");
      const kept = [
        address("home", `users/${OWNER}/private.png`),
        address("uploads", "editor-images/one.png", BIG_ORG),
        address("uploads", "editor-images/drawing.svg"),
        address("uploads", "editor-images/../editor-images/one.png"),
        address("uploads", "editor-images/%6Fne.png"),
        address("uploads", "editor-files/notes.pdf"),
        address("public-skills", "logo.png"),
        `https://other.example${shown}`,
      ];
      const description = [shown, ...kept]
        .map((image) => `![](${image})`)
        .join("\n\n");
      const id = cards[OPEN]!;
      await change(
        OWNER,
        board(),
        { tool: "TASK_BOARD_ITEM_UPDATE", input: { id, description } },
        {
          tool: "TASK_BOARD_COMMENT_CREATE",
          input: { taskBoardItemId: id, body: `![](${inComment})` },
        },
      );
      const images = async (
        tool: string,
        input: BoardAppCall["input"],
        user = MEMBER,
      ) => {
        const [answer] = await read(user, board(), { tool, input });
        expect(answer?.status).toBe(200);
        return Object.keys(answer?.images ?? {});
      };

      const card = { ids: [id] };
      expect(await images("TASK_BOARD_ITEM_LIST", {})).toEqual([]);
      expect(await images("TASK_BOARD_ITEM_LIST", card)).toEqual([
        "uploads/editor-images/one.png",
      ]);
      expect(
        await images("TASK_BOARD_COMMENT_LIST", { taskBoardItemId: id }),
      ).toEqual(["uploads/editor-images/two.webp"]);
      // This key reads cards and no files.
      expect(await images("TASK_BOARD_ITEM_LIST", card, "key_cards")).toEqual(
        [],
      );
    });

    it("show for some minutes, and nothing else", async () => {
      const { uploadUrl, path, images } = await link(
        MEMBER,
        "a.png",
        "image/png",
      );
      await put(uploadUrl);
      const address = images[`uploads/${path}`]!;
      expect((await at(9 * 60_000, () => get(address))).status).toBe(200);
      expect((await at(21 * 60_000, () => get(address))).status).toBe(404);
      expect(
        (await get(address.replace("/fs/uploads/", "/fs/home/"))).status,
      ).toBe(404);
      // An upload link shows nothing, and an image's address stores nothing.
      expect((await get(uploadUrl.replace("/upload/", "/image/"))).status).toBe(
        404,
      );
      expect((await put(address.replace("/image/", "/upload/"))).status).toBe(
        404,
      );
    });
  });
});
