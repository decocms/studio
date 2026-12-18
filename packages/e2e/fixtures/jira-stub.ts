/**
 * A stand-in Jira Cloud, in memory.
 *
 * Enough of the REST surface for the run trigger to work end to end: the
 * credential check, the board and its columns, one issue with a comment, an
 * attachment and a status history, the transitions that issue can take, and
 * the writes the run's tools make. State lives per process and is reset by `/__reset`, so a spec can
 * assert on what the server actually received.
 *
 * Studio reaches it because the integration's `siteUrl` points here and the
 * API runs with `JIRA_ALLOW_LOCAL_SITE_URL=1`; nothing else about the code path
 * differs from a real site.
 */

import { createServer, type Server } from "node:http";

/** The issue every spec works with. The spec inlines these values too — a
 *  black-box test owns the shapes it asserts. */
const ISSUE_ID = "10001";
const ISSUE_KEY = "EX-1";
const ATTACHMENT_ID = "77001";
const ATTACHMENT_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const BOARD_ID = "1610";

/** Column name → the status inside it. Deliberately unlike each other: a Jira
 *  column is a bucket of statuses and the two names routinely differ, which is
 *  what keying rules by STATUS is for. */
const COLUMNS: Array<{ name: string; statusId: string; status: string }> = [
  { name: "Backlog", statusId: "1", status: "Backlog" },
  { name: "Em Progresso", statusId: "2", status: "Fazendo" },
  { name: "Code Review", statusId: "3", status: "Code Review" },
  { name: "QA", statusId: "4", status: "Teste" },
];

const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

interface StatusChange {
  id: string;
  at: number;
  from: string;
  to: string;
}

interface StubState {
  status: string;
  comments: Array<{ id: string; body: unknown; created: string }>;
  transitions: string[];
  /** The issue's status history, oldest first — what the trigger settles on. */
  changes: StatusChange[];
  /** Board listings that asked Jira to filter by `name`. */
  boardNameSearches: number;
}

function freshState(): StubState {
  return {
    status: "Backlog",
    changes: [],
    comments: [
      {
        id: "c1",
        body: adf("Please keep the hover state."),
        created: "2026-09-02T10:00:00.000Z",
      },
    ],
    transitions: [],
    boardNameSearches: 0,
  };
}

/** Every board on the site, in the order Jira lists them. Fillers first, so
 *  the board people look for sits past Jira's first pages; its name is the
 *  generated kind a team-managed project gets, and only its project name is
 *  what people know it by. */
const BOARDS = [
  {
    id: Number(BOARD_ID),
    name: "DECO",
    type: "scrum",
    location: { projectKey: "EX", projectName: "Example" },
  },
  ...Array.from({ length: 120 }, (_, i) => ({
    id: 3000 + i,
    name: `F${i} board`,
    type: "simple",
    location: { projectKey: `F${i}`, projectName: `Filler ${i}` },
  })),
  {
    id: 4000,
    name: "quadro TXA",
    type: "simple",
    location: { projectKey: "TXA", projectName: "TEAM X | ALPHA" },
  },
];

const statusIdOf = (name: string) =>
  COLUMNS.find((c) => c.status === name)?.statusId ?? name;

export function createJiraStubServer(): Server {
  let state = freshState();
  let nextChangeId = 50_000;
  const move = (to: string, id = String(nextChangeId++), at = Date.now()) => {
    state.changes.push({ id, at, from: state.status, to });
    state.status = to;
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Jira addresses an issue by id or key alike.
    const path = url.pathname.replace(
      `/issue/${ISSUE_KEY}`,
      `/issue/${ISSUE_ID}`,
    );
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const body = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<
            string,
            unknown
          >)
        : {};
    };

    // Spec-facing control surface, outside Jira's own API shape.
    if (path === "/health") return json({ ok: true });
    if (path === "/__reset") {
      state = freshState();
      return json({ ok: true });
    }
    // A person moving the card: Jira records it, then sends the webhook the
    // spec posts itself. `at` backdates a move the card has long rested in.
    if (path === "/__move" && req.method === "POST") {
      const posted = (await body()) as {
        changelogId?: string;
        to?: string;
        at?: number;
      };
      if (!posted.to) return json({ error: "to is required" }, 400);
      move(posted.to, posted.changelogId, posted.at);
      return json({ ok: true });
    }
    if (path === "/__state") {
      return json({
        status: state.status,
        transitions: state.transitions,
        boardNameSearches: state.boardNameSearches,
        comments: state.comments.length,
        lastComment: state.comments.at(-1)?.body ?? null,
      });
    }

    if (path === "/rest/api/3/myself") {
      return json({ accountId: "bot", displayName: "Studio Bot" });
    }
    if (path === "/rest/agile/1.0/board") {
      if (url.searchParams.has("name")) state.boardNameSearches++;
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      const maxResults = Math.min(
        50,
        Number(url.searchParams.get("maxResults") ?? 50),
      );
      const values = BOARDS.slice(startAt, startAt + maxResults);
      return json({
        startAt,
        maxResults,
        values,
        isLast: startAt + values.length >= BOARDS.length,
      });
    }
    if (path === `/rest/agile/1.0/board/${BOARD_ID}/configuration`) {
      return json({
        filter: { id: "500" },
        columnConfig: {
          columns: COLUMNS.map((c) => ({
            name: c.name,
            statuses: [{ id: c.statusId }],
          })),
        },
      });
    }
    if (path === "/rest/api/3/filter/500") {
      return json({ jql: "project = EX ORDER BY Rank ASC" });
    }
    if (path.startsWith("/rest/api/3/status/")) {
      const id = path.split("/").pop();
      const column = COLUMNS.find((c) => c.statusId === id);
      return json({ id, name: column?.status ?? id });
    }
    if (path === "/rest/api/3/field") return json([]);
    if (path === "/rest/api/3/user/bulk") return json({ values: [] });
    // A search that names the issue (a board membership check) finds it;
    // any other search finds nothing.
    if (path === "/rest/api/3/search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      const named =
        jql.includes(`key = "${ISSUE_KEY}"`) ||
        new RegExp(`\\bid = "?${ISSUE_ID}"?\\b`).test(jql);
      return json({
        issues: named
          ? [
              {
                id: ISSUE_ID,
                key: ISSUE_KEY,
                fields: { summary: "Make the checkout button blue" },
              },
            ]
          : [],
        nextPageToken: null,
      });
    }
    // Newest first with epoch-ms `created`, as the real endpoint answers.
    if (path === "/rest/api/3/changelog/bulkfetch" && req.method === "POST") {
      return json({
        issueChangeLogs: [
          {
            issueId: ISSUE_ID,
            changeHistories: [...state.changes].reverse().map((c) => ({
              id: c.id,
              created: c.at,
              author: { accountId: "acc-ana", displayName: "Ana" },
              items: [
                {
                  field: "status",
                  fieldId: "status",
                  from: statusIdOf(c.from),
                  fromString: c.from,
                  to: statusIdOf(c.to),
                  toString: c.to,
                },
              ],
            })),
          },
        ],
      });
    }

    if (path === `/rest/api/3/issue/${ISSUE_ID}` && req.method === "GET") {
      return json({
        id: ISSUE_ID,
        key: ISSUE_KEY,
        fields: {
          summary: "Make the checkout button blue",
          status: { name: state.status },
          description: adf(
            "The checkout button is green. Product wants it blue. See the mock attached.",
          ),
          attachment: [
            {
              id: ATTACHMENT_ID,
              filename: "mock.png",
              size: ATTACHMENT_BYTES.length,
              mimeType: "image/png",
            },
          ],
        },
      });
    }
    if (path === `/rest/api/3/issue/${ISSUE_ID}/comment`) {
      if (req.method === "POST") {
        const posted = await body();
        const id = `c${state.comments.length + 1}`;
        state.comments.push({
          id,
          body: posted.body,
          created: new Date().toISOString(),
        });
        return json({ id }, 201);
      }
      return json({ comments: state.comments, total: state.comments.length });
    }
    if (path === `/rest/api/3/issue/${ISSUE_ID}/transitions`) {
      if (req.method === "POST") {
        const posted = (await body()) as { transition?: { id?: string } };
        const target = COLUMNS.find(
          (c) => c.statusId === posted.transition?.id,
        );
        if (target) {
          move(target.status);
          state.transitions.push(target.status);
        }
        res.writeHead(204);
        return res.end();
      }
      // Everything but where it already is, so a spec can move it somewhere.
      return json({
        transitions: COLUMNS.filter((c) => c.status !== state.status).map(
          (c) => ({ id: c.statusId, name: c.status, to: { name: c.status } }),
        ),
      });
    }
    if (path === `/rest/api/3/attachment/content/${ATTACHMENT_ID}`) {
      res.writeHead(200, {
        "content-type": "image/png",
        "content-disposition": 'attachment; filename="mock.png"',
      });
      return res.end(Buffer.from(ATTACHMENT_BYTES));
    }

    json({ errorMessages: [`not stubbed: ${req.method} ${path}`] }, 404);
  });
}
