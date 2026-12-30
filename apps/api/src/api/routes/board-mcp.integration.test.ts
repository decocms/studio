/**
 * The task board's MCP server over HTTP, against the real app and Postgres:
 * whoever the OAuth token belongs to gets the access they have in Studio, at
 * the address they opened, and the page reaches the board's tools only.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { gunzipSync } from "node:zlib";
import type {
  BoardAppAnswers,
  BoardAppCalls,
} from "@decocms/shared/task-board-app";
import { sql } from "kysely";
import { auth } from "../../auth";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { getSettings } from "../../settings";
import { OrgSsoConfigStorage } from "../../storage/org-sso-config";
import { OrgSsoSessionStorage } from "../../storage/org-sso-sessions";
import { TaskBoardStorage } from "../../storage/task-board";
import type { TaskBoardItem } from "../../storage/types";
import { VirtualMCPStorage } from "../../storage/virtual";
import { createApp } from "../app";

const ORG = "org_board_mcp";
const BIG_ORG = "org_board_mcp_big";
const SSO_ORG = "org_board_mcp_sso";
const OPEN = "vir_board_mcp_open";
const SECOND = "vir_board_mcp_second";
const HIDDEN = "vir_board_mcp_hidden";

/** A bearer token here is the id of the user it was issued to. */
const OWNER = "user_board_mcp_owner";
const MEMBER = "user_board_mcp_member";
/** A member whose role reaches the open project only. */
const LIMITED = "user_board_mcp_limited";
const OUTSIDER = "user_board_mcp_outsider";

/** What a host may cut a tool's answer at. */
const HOST_LIMIT = 4_000_000;

type Call = BoardAppCalls["calls"][number];

describe("the task board's MCP server", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let taskBoard: TaskBoardStorage;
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

  /** The page's one tool, and its unpacked answer. */
  const page = async (
    user: string,
    address: string,
    input: BoardAppCalls,
  ): Promise<BoardAppAnswers> => {
    const { structuredContent } = await ask<{
      structuredContent: { gzip: string };
    }>(user, address, "tools/call", {
      name: "TASK_BOARD_APP_CALL",
      arguments: input,
    });
    return JSON.parse(
      gunzipSync(Buffer.from(structuredContent.gzip, "base64")).toString(),
    ) as BoardAppAnswers;
  };
  const run = async (user: string, address: string, ...calls: Call[]) =>
    (await page(user, address, { calls })).results;
  const list = async (user: string, address: string, input = {}) => {
    const [answer] = await run(user, address, {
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
      return userId
        ? {
            userId,
            clientId: null,
            scopes: "openid profile email offline_access",
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
          }
        : null;
    }) as never);

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const { db } = database;
    taskBoard = new TaskBoardStorage(db);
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
    }
    await taskBoard.create({
      organizationId: ORG,
      title: "Unfiled card",
      by: OWNER,
    });

    app = await createApp({ database, disableNats: true });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeTestPgDatabase(database);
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
        ["TASK_BOARD_APP_CALL", { visibility: ["app"] }],
      ]);
    });

    it("loads the page's script from Studio's own origin only", async () => {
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
      expect(resource!._meta.ui.csp).toEqual({ resourceDomains: [origin!] });
      const loaded = [...resource!.text.matchAll(/(?:src|href)="([^"]+)"/g)];
      expect(loaded).toHaveLength(2);
      for (const [, url] of loaded) expect(new URL(url!).origin).toBe(origin!);
    });
  });

  describe("the page's calls", () => {
    it("run the board's own tools and no other", async () => {
      const results = await run(
        OWNER,
        board(),
        { tool: "API_KEY_CREATE", input: { name: "key" } },
        { tool: "COLLECTION_CONNECTIONS_GET", input: { id: OPEN } },
        { tool: "TASK_BOARD_APP_CALL", input: { calls: [] } },
        { tool: "TASK_BOARD_SPRINT_LIST", input: {} },
      );
      expect(results.map((result) => result.status)).toEqual([
        404, 404, 404, 200,
      ]);
    });

    it("are checked and answered one by one", async () => {
      const results = await run(
        MEMBER,
        board(),
        { tool: "TASK_BOARD_ITEM_LIST", input: {} },
        // A plain member may not: the call before it was allowed.
        { tool: "TAGS_LIST", input: {} },
        { tool: "TASK_BOARD_ITEM_CREATE", input: { title: "" } },
        { tool: "TASK_BOARD_ITEM_UPDATE", input: { id: "none", title: "x" } },
        { tool: "TASK_BOARD_ITEM_LIST", input: { ids: [cards[OPEN]] } },
      );
      expect(results.map((result) => result.status)).toEqual([
        200, 403, 400, 500, 200,
      ]);
      expect(results[4]?.body).toMatchObject({
        items: [{ id: cards[OPEN], description: "Body of the Open card" }],
      });
    });

    it("don't take another organization", async () => {
      const [result] = await run(OWNER, board(), {
        tool: "TASK_BOARD_ITEM_LIST",
        input: { org: BIG_ORG },
      });
      expect(result?.status).toBe(400);
    });

    it("stay in the projects the address names", async () => {
      const address = board(OPEN);
      const update = (input: object) => ({
        tool: "TASK_BOARD_ITEM_UPDATE",
        input: { ...input },
      });
      const results = await run(
        OWNER,
        address,
        update({ id: cards[HIDDEN], title: "renamed" }),
        update({ id: cards[OPEN], virtualMcpId: HIDDEN }),
        update({ id: cards[OPEN], virtualMcpId: null, repo: null }),
        { tool: "TASK_BOARD_ITEM_CREATE", input: { title: "No project" } },
        {
          tool: "TASK_BOARD_ITEM_CREATE",
          input: { title: "Elsewhere", virtualMcpId: HIDDEN },
        },
        {
          tool: "COLLECTION_VIRTUAL_MCP_GET",
          input: { id: HIDDEN },
        },
      );
      expect(results.map((result) => result.status)).toEqual([
        500, 500, 400, 400, 500, 200,
      ]);
      expect(results[5]?.body).toEqual({ item: null });
      expect((await taskBoard.getById(cards[HIDDEN]!, ORG))?.title).toBe(
        "Hidden card",
      );
      expect((await taskBoard.getById(cards[OPEN]!, ORG))?.virtualMcpId).toBe(
        OPEN,
      );
      expect(await titles(OWNER, board())).toHaveLength(4);

      const [connections, repositories] = await run(
        OWNER,
        address,
        { tool: "COLLECTION_CONNECTIONS_LIST", input: {} },
        { tool: "REPOSITORY_LIST", input: {} },
      );
      expect(connections?.body.items).toEqual([]);
      expect(repositories?.body.repositories).toEqual([]);
    });

    it("tell the page who is looking, and nobody's e-mail", async () => {
      const { session } = await page(LIMITED, board(OPEN), {
        session: true,
        calls: [],
      });
      expect(session).toMatchObject({
        organization: { id: ORG, slug: ORG, name: `Name of ${ORG}` },
        user: { id: LIMITED },
        role: "limited",
        projects: [{ id: OPEN, title: "Open" }],
      });
      expect(session?.members.map((member) => member.userId).sort()).toEqual([
        LIMITED,
        MEMBER,
        OWNER,
      ]);
      expect(JSON.stringify([session?.user, session?.members])).not.toContain(
        "@board.test",
      );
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
        name: "TASK_BOARD_APP_CALL",
        arguments: { calls: [{ tool: "TASK_BOARD_ITEM_LIST", input: {} }] },
      });
      expect((await res.text()).length).toBeLessThan(HOST_LIMIT);

      const { items } = await list(OWNER, address);
      expect(items).toHaveLength(3000);
      expect(items[0]?.description).toBeNull();
      expect(items[0]?.threads).toHaveLength(5);
      // Uncompressed it would not fit.
      expect(JSON.stringify(items).length).toBeGreaterThan(HOST_LIMIT);
    }, 60_000);
  });
});
