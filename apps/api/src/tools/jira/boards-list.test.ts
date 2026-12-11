import { afterEach, describe, expect, it, mock } from "bun:test";
import { JIRA_BOARDS_LIST } from "./index";

type Ctx = Parameters<typeof JIRA_BOARDS_LIST.handler>[1];

/**
 * A large site, as the picker meets it: Jira lists boards in no useful order,
 * and team-managed boards carry generated names ("quadro EX", "EX board")
 * while people know them by their project's name.
 */
function fakeSite(total: number) {
  const urls: URL[] = [];
  const boardAt = (id: number) => {
    if (id === 180) {
      return {
        id,
        name: "quadro EX",
        type: "kanban",
        location: { projectKey: "EX", projectName: "TEAM X | ALPHA" },
      };
    }
    if (id === 230) {
      return {
        id,
        name: "TXB board",
        type: "simple",
        location: { projectKey: "TXB", projectName: "Équipe X | Beta" },
      };
    }
    return {
      id,
      name: `P${id} board`,
      type: "kanban",
      location: { projectKey: `P${id}`, projectName: `Project ${id}` },
    };
  };
  const fetchMock = mock(async (input: unknown) => {
    const url = new URL(String(input));
    urls.push(url);
    const startAt = Number(url.searchParams.get("startAt"));
    const max = Number(url.searchParams.get("maxResults"));
    const values = [];
    for (let id = startAt + 1; id <= Math.min(total, startAt + max); id++) {
      values.push(boardAt(id));
    }
    return new Response(
      JSON.stringify({ values, isLast: startAt + values.length >= total }),
      { status: 200 },
    );
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { urls };
}

/** Each context is its own integration, so the board cache never carries
 *  over between tests. */
function makeCtx() {
  const id = `jira_${crypto.randomUUID()}`;
  return {
    auth: { user: { id: "user_1" } },
    organization: { id: "org_1" },
    access: { check: mock(async () => {}) },
    storage: {
      jiraIntegrations: {
        getByOrg: mock(async () => ({
          id,
          organizationId: "org_1",
          siteUrl: "https://example.atlassian.net",
          email: "bot@example.com",
          apiToken: "tok",
          boardId: null,
        })),
      },
    },
  } as unknown as Ctx;
}

describe("JIRA_BOARDS_LIST", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns every board past Jira's first pages", async () => {
    fakeSite(250);

    const out = await JIRA_BOARDS_LIST.handler({}, makeCtx());

    expect(out.boards).toHaveLength(250);
    expect(out.truncated).toBe(false);
    expect(out.boards.map((board) => board.id)).toContain(230);
  });

  it("never sends the query to Jira's `name` filter", async () => {
    const { urls } = fakeSite(250);

    await JIRA_BOARDS_LIST.handler({ query: "team x alpha" }, makeCtx());

    expect(urls.length).toBeGreaterThan(1);
    expect(urls.every((url) => !url.searchParams.has("name"))).toBe(true);
  });

  it("finds a board by its project name, which its own name lacks", async () => {
    fakeSite(250);
    const ctx = makeCtx();

    const byProject = await JIRA_BOARDS_LIST.handler(
      { query: "alpha team x" },
      ctx,
    );
    const byKey = await JIRA_BOARDS_LIST.handler({ query: "txb" }, ctx);
    const byAccentFree = await JIRA_BOARDS_LIST.handler(
      { query: "equipe beta" },
      ctx,
    );

    expect(byProject.boards.map((board) => board.id)).toEqual([180]);
    expect(byKey.boards.map((board) => board.id)).toEqual([230]);
    expect(byAccentFree.boards.map((board) => board.id)).toEqual([230]);
  });

  it("reads the site once for repeated calls", async () => {
    const { urls } = fakeSite(120);
    const ctx = makeCtx();

    await JIRA_BOARDS_LIST.handler({}, ctx);
    const reads = urls.length;
    await JIRA_BOARDS_LIST.handler({ query: "project 7" }, ctx);

    expect(urls).toHaveLength(reads);
  });

  it("says when the site holds more boards than it read", async () => {
    fakeSite(1200);

    const out = await JIRA_BOARDS_LIST.handler({}, makeCtx());

    expect(out.boards).toHaveLength(1000);
    expect(out.truncated).toBe(true);
  });
});
