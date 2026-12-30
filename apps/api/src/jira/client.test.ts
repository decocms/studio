import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  adfToMarkdown,
  collectMentionAccountIds,
  jiraBodyToText,
  jiraRateLimitReason,
  jiraRefusalOf,
  jiraRetryDelayMs,
  assertBoardId,
  normalizeSiteUrl,
  textToAdf,
  JiraClient,
  JiraUserDirectory,
  listAllBoardsCached,
  MAX_LISTED_BOARDS,
  mediaUuidFromLocation,
  narrowJql,
} from "./client";

describe("normalizeSiteUrl", () => {
  it("accepts a bare host, a URL, and trailing slashes", () => {
    expect(normalizeSiteUrl("acme.atlassian.net")).toBe(
      "https://acme.atlassian.net",
    );
    expect(normalizeSiteUrl("https://acme.atlassian.net/")).toBe(
      "https://acme.atlassian.net",
    );
    expect(normalizeSiteUrl(" http://acme.atlassian.net/jira ")).toBe(
      "https://acme.atlassian.net",
    );
  });

  it("rejects a dotless host", () => {
    expect(() => normalizeSiteUrl("acme")).toThrow("Invalid Jira site URL");
  });

  it("refuses any host outside Jira Cloud", () => {
    // This URL is fetched server-side with the tenant's credentials and the
    // response surfaces in `last_sync_error`, so a non-Jira host is an SSRF
    // read primitive for anyone holding org:manage.
    for (const host of [
      "169.254.169.254",
      "http://169.254.169.254/latest/meta-data/",
      "localhost:8080",
      "10.0.0.1",
      "internal.svc.cluster.local",
      "atlassian.net",
      "acme.atlassian.net.evil.com",
      "evil.com/acme.atlassian.net",
      "acme.atlassian.net@evil.com",
    ]) {
      expect(() => normalizeSiteUrl(host)).toThrow("Invalid Jira site URL");
    }
  });

  it("is case-insensitive about the host", () => {
    expect(normalizeSiteUrl("ACME.Atlassian.NET")).toBe(
      "https://acme.atlassian.net",
    );
  });
});

describe("assertBoardId", () => {
  it("passes numeric ids and rejects path injection", () => {
    expect(assertBoardId("42")).toBe("42");
    expect(() => assertBoardId("42/../secrets")).toThrow(
      "Invalid Jira board id",
    );
  });
});

describe("jiraBodyToText", () => {
  it("flattens paragraphs and hard breaks, drops marks", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello " },
            { type: "text", text: "bold", marks: [{ type: "strong" }] },
            { type: "hardBreak" },
            { type: "text", text: "world" },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "Second" }] },
      ],
    };
    expect(jiraBodyToText(adf)).toBe("Hello bold\nworld\n\nSecond");
  });

  it("converts v2-style string bodies (Agile API) to markdown", () => {
    expect(jiraBodyToText("h3. *Title*\nplain wiki text")).toBe(
      "### **Title**\nplain wiki text",
    );
  });

  it("returns empty on null and non-body values", () => {
    expect(jiraBodyToText(null)).toBe("");
    expect(jiraBodyToText(42)).toBe("");
  });
});

/**
 * Every container that holds siblings has to say how they are separated. Only
 * `doc` used to, so a real issue body arrived with its table cells run together
 * ("VerificaçãoResultado…") and its list items run together — all the text
 * present, none of it readable.
 */
describe("jiraBodyToText block structure", () => {
  const para = (text: string) => ({
    type: "paragraph",
    content: [{ type: "text", text }],
  });
  const doc = (...content: unknown[]) => ({ type: "doc", content });

  it("marks headings by level, clamping one it cannot read", () => {
    expect(
      jiraBodyToText(
        doc(
          {
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", text: "Contexto" }],
          },
          {
            type: "heading",
            attrs: { level: 99 },
            content: [{ type: "text", text: "Deep" }],
          },
          { type: "heading", content: [{ type: "text", text: "Level-less" }] },
        ),
      ),
    ).toBe("## Contexto\n\n###### Deep\n\n# Level-less");
  });

  it("keeps a table a table instead of running its cells together", () => {
    const cell = (text: string, type = "tableCell") => ({
      type,
      content: [para(text)],
    });
    expect(
      jiraBodyToText(
        doc({
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                cell("Verificação", "tableHeader"),
                cell("Resultado", "tableHeader"),
              ],
            },
            {
              type: "tableRow",
              content: [cell("#ld-json-product"), cell("não existe")],
            },
          ],
        }),
      ),
    ).toBe(
      "| Verificação | Resultado |\n| --- | --- |\n| #ld-json-product | não existe |",
    );
  });

  /**
   * Order matters: escaping the pipe first would turn `a\|b` into `a\\|b`,
   * which markdown reads as one literal backslash followed by a LIVE column
   * separator — the break the escape exists to prevent. Caught by CodeQL as an
   * incomplete escape, and it is a real one.
   */
  it("escapes a backslash before the pipe it precedes", () => {
    const cell = (text: string) => ({
      type: "tableCell",
      content: [para(text)],
    });
    expect(
      jiraBodyToText(
        doc({
          type: "table",
          content: [
            { type: "tableRow", content: [cell("a\\|b"), cell("c\\\\d")] },
          ],
        }),
      ),
    ).toBe("| a\\\\\\|b | c\\\\\\\\d |\n| --- | --- |");
  });

  it("pads a ragged row and neutralizes a pipe inside a cell", () => {
    const cell = (text: string) => ({
      type: "tableCell",
      content: [para(text)],
    });
    expect(
      jiraBodyToText(
        doc({
          type: "table",
          content: [
            { type: "tableRow", content: [cell("a"), cell("b | c")] },
            { type: "tableRow", content: [cell("only")] },
          ],
        }),
      ),
    ).toBe("| a | b \\| c |\n| --- | --- |\n| only |  |");
  });

  it("folds a multi-line cell onto its row rather than breaking the table", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [para("one"), para("two")] },
                { type: "tableCell", content: [para("x")] },
              ],
            },
          ],
        }),
      ),
    ).toBe("| one two | x |\n| --- | --- |");
  });

  it("gives every list item its own line", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "bulletList",
          content: [
            { type: "listItem", content: [para("PDP: Product")] },
            { type: "listItem", content: [para("Home: Organization")] },
          ],
        }),
      ),
    ).toBe("- PDP: Product\n- Home: Organization");
  });

  it("numbers an ordered list from where the issue starts it", () => {
    const items = [para("first"), para("second")].map((p) => ({
      type: "listItem",
      content: [p],
    }));
    expect(jiraBodyToText(doc({ type: "orderedList", content: items }))).toBe(
      "1. first\n2. second",
    );
    expect(
      jiraBodyToText(
        doc({ type: "orderedList", attrs: { order: 3 }, content: items }),
      ),
    ).toBe("3. first\n4. second");
  });

  it("renders a task list as checkboxes that keep their state", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { state: "DONE" },
              content: [{ type: "text", text: "shipped" }],
            },
            {
              type: "taskItem",
              attrs: { state: "TODO" },
              content: [{ type: "text", text: "pending" }],
            },
          ],
        }),
      ),
    ).toBe("- [x] shipped\n- [ ] pending");
  });

  it("keeps an item's second paragraph inside the item", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "bulletList",
          content: [
            { type: "listItem", content: [para("head"), para("tail")] },
            { type: "listItem", content: [para("next")] },
          ],
        }),
      ),
    ).toBe("- head\n\n  tail\n- next");
  });

  it("fences a code block with the language the issue tagged it", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "codeBlock",
          attrs: { language: "js" },
          content: [{ type: "text", text: "var a = 1;\nreturn a;" }],
        }),
      ),
    ).toBe("```js\nvar a = 1;\nreturn a;\n```");
  });

  it("quotes a panel and a blockquote, blank lines included", () => {
    expect(
      jiraBodyToText(
        doc({ type: "panel", content: [para("careful"), para("really")] }),
      ),
    ).toBe("> careful\n>\n> really");
  });

  it("renders a rule, and the inline widgets that carry no text node", () => {
    expect(
      jiraBodyToText(
        doc(
          { type: "rule" },
          {
            type: "paragraph",
            content: [
              { type: "emoji", attrs: { text: "✅", shortName: ":check:" } },
              { type: "text", text: " see " },
              { type: "inlineCard", attrs: { url: "https://example.test/x" } },
            ],
          },
        ),
      ),
    ).toBe("---\n\n✅ see https://example.test/x");
  });

  it("drops media without leaving a blank block, keeping any caption", () => {
    expect(
      jiraBodyToText(
        doc(
          para("before"),
          {
            type: "mediaSingle",
            content: [{ type: "media", attrs: { id: "m1" } }],
          },
          para("after"),
        ),
      ),
    ).toBe("before\n\nafter");
  });

  it("still contributes the text of a node type it does not know", () => {
    expect(
      jiraBodyToText(
        doc({
          type: "somethingNew",
          content: [{ type: "text", text: "kept" }],
        }),
      ),
    ).toBe("kept");
  });
});

describe("jiraBodyToText mentions", () => {
  const mention = (attrs: Record<string, unknown>) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "mention", attrs }] }],
  });

  it("uses the name ADF already carries, with the id to mention them back", () => {
    expect(
      jiraBodyToText(mention({ id: "557058:abc-123", text: "@Ana Souza" })),
    ).toBe("@[Ana Souza](accountid:557058:abc-123)");
  });

  it("falls back to the resolved name when ADF carries none", () => {
    expect(
      jiraBodyToText(
        mention({ id: "557058:abc-123" }),
        new Map([["557058:abc-123", "Ana Souza"]]),
      ),
    ).toBe("@[Ana Souza](accountid:557058:abc-123)");
  });

  it("keeps the id when the name is unknown, and says @unknown with neither", () => {
    expect(jiraBodyToText(mention({ id: "557058:abc-123" }))).toBe(
      "@[unknown](accountid:557058:abc-123)",
    );
    expect(jiraBodyToText(mention({ text: "  @  " }))).toBe("@unknown");
    expect(jiraBodyToText(mention({ text: "@Ana" }))).toBe("@Ana");
  });

  it("collects only the account ids that need a lookup", () => {
    expect(
      collectMentionAccountIds({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "mention", attrs: { id: "a", text: "@Ana" } },
              { type: "text", text: " e " },
              { type: "mention", attrs: { id: "b" } },
              { type: "mention", attrs: { id: "b" } },
            ],
          },
        ],
      }),
    ).toEqual(["b"]);
  });

  it("collects account ids from wiki-markup bodies too", () => {
    expect(
      collectMentionAccountIds("cc [~accountid:557058:abc-123] e [~jsmith]"),
    ).toEqual(["557058:abc-123"]);
  });

  it("collects nothing from bodies without mentions", () => {
    expect(collectMentionAccountIds(null)).toEqual([]);
    expect(collectMentionAccountIds("plain text")).toEqual([]);
  });
});

describe("JiraUserDirectory", () => {
  const client = () =>
    new JiraClient("https://acme.atlassian.net", "e@acme.com", "tok");

  async function withFetch<T>(
    handler: (url: string) => Response,
    body: (calls: string[]) => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = mock(async (input: unknown) => {
      calls.push(String(input));
      return handler(String(input));
    }) as unknown as typeof fetch;
    try {
      return await body(calls);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { status: 200 });

  it("costs no request when nothing needs resolving", async () => {
    await withFetch(
      () => json({}),
      async (calls) => {
        const names = await new JiraUserDirectory(client()).resolve([]);
        expect(calls).toHaveLength(0);
        expect(names.size).toBe(0);
      },
    );
  });

  it("resolves repeated ids from cache — one request per run", async () => {
    await withFetch(
      () =>
        json({
          values: [
            { accountId: "a", displayName: "Ana Souza" },
            { accountId: "b", displayName: "Bruno Lima" },
          ],
        }),
      async (calls) => {
        const directory = new JiraUserDirectory(client());
        for (let i = 0; i < 50; i++) await directory.resolve(["a", "b"]);
        expect(calls).toHaveLength(1);
        expect(await directory.resolve(["a"])).toEqual(
          new Map([["a", "Ana Souza"]]),
        );
      },
    );
  });

  it("latches off after a 403 so a missing permission costs one request", async () => {
    await withFetch(
      () => new Response("Forbidden", { status: 403 }),
      async (calls) => {
        const directory = new JiraUserDirectory(client());
        for (let i = 0; i < 20; i++) {
          expect((await directory.resolve([`user-${i}`])).size).toBe(0);
        }
        expect(calls).toHaveLength(1);
      },
    );
  });

  it("keeps ids Jira declines to disclose out of the map", async () => {
    await withFetch(
      () =>
        json({ values: [{ accountId: "a", displayName: "Ana" }], total: 1 }),
      async (calls) => {
        const names = await new JiraUserDirectory(client()).resolve([
          "a",
          "b",
          "c",
        ]);
        expect(names).toEqual(new Map([["a", "Ana"]]));
        expect(calls).toHaveLength(1);
      },
    );
  });

  it("pages until a page comes back empty, not on `isLast`", async () => {
    let served = 0;
    await withFetch(
      () =>
        json(
          served < 3
            ? {
                values: [
                  { accountId: `u${served}`, displayName: `U${served++}` },
                ],
              }
            : { values: [] },
        ),
      async (calls) => {
        const names = await new JiraUserDirectory(client()).resolve([
          "u0",
          "u1",
          "u2",
          "u3",
        ]);
        expect(names.size).toBe(3);
        expect(calls).toHaveLength(4);
      },
    );
  });
});

describe("textToAdf", () => {
  it("round-trips through jiraBodyToText, one paragraph per line", () => {
    expect(jiraBodyToText(textToAdf("Alice · via Studio:\nlooks good"))).toBe(
      "Alice · via Studio:\n\nlooks good",
    );
  });

  it("produces a valid empty paragraph for empty input", () => {
    expect(textToAdf("")).toEqual({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [] }],
    });
  });
});

describe("JiraClient", () => {
  it("retries on 503 server error and succeeds on second attempt", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      if (callCount === 1) {
        // First call: 503 Service Unavailable
        return new Response(JSON.stringify({ error: "Service Unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Second call: success
      return new Response(
        JSON.stringify({ accountId: "test", displayName: "Test User" }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      const result = await client.myself();
      expect(result).toEqual({ accountId: "test", displayName: "Test User" });
      expect(callCount).toBe(2); // Retry happened
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry on 401 Unauthorized", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      return new Response(JSON.stringify({ error: "Invalid credentials" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.myself()).rejects.toThrow("401");
      expect(callCount).toBe(1); // No retry on 4xx
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry a 400 whose body happens to contain a network-ish word", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      return new Response(
        JSON.stringify({
          errorMessages: [
            "The value 'network' does not exist for the field 'status'.",
          ],
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.myself()).rejects.toThrow("400");
      expect(callCount).toBe(1); // The status, not the body text, decides
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries on 429 rate limit error", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "Too Many Requests" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ accountId: "test", displayName: "Test User" }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      const result = await client.myself();
      expect(result).toEqual({ accountId: "test", displayName: "Test User" });
      expect(callCount).toBe(2); // Retry happened
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry a 200 response with a malformed JSON body", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      return new Response("not json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.myself()).rejects.toThrow("invalid JSON");
      expect(callCount).toBe(1); // Malformed JSON is deterministic — retrying wastes time
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry addComment on a transient error — a resubmit would duplicate the comment", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      return new Response(JSON.stringify({ error: "Service Unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.addComment("ISSUE-1", "hi")).rejects.toThrow("503");
      expect(callCount).toBe(1); // No retry — a write must not be resubmitted
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry transitionIssue on a transient error — a resubmit could double-transition", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      return new Response(JSON.stringify({ error: "Service Unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.transitionIssue("ISSUE-1", "31")).rejects.toThrow(
        "503",
      );
      expect(callCount).toBe(1); // No retry — a write must not be resubmitted
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not coerce a body-read failure on a 200 into an empty success", async () => {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    const mockFetch = mock(async () => {
      callCount++;
      const response = new Response("", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
      response.text = () => Promise.reject(new Error("stream reset"));
      return response;
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await expect(client.myself()).rejects.toMatchObject({
        cause: {
          message: expect.stringContaining("did not answer"),
        },
      });
      expect(callCount).toBeGreaterThan(1); // Retried as a network failure, not returned as undefined
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("posts a comment as rich ADF, with the author line kept unparsed", async () => {
    const bodies: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)).body);
      return new Response(JSON.stringify({ id: "10001" }), { status: 201 });
    }) as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      await client.addComment("ISSUE-1", "**done** in `Footer.json`", {
        header: "Super Agent *no* markup · via Studio:",
      });
      expect(bodies[0]).toEqual({
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Super Agent *no* markup · via Studio:" },
            ],
          },
          {
            type: "paragraph",
            content: [
              { type: "text", text: "done", marks: [{ type: "strong" }] },
              { type: "text", text: " in " },
              {
                type: "text",
                text: "Footer.json",
                marks: [{ type: "code" }],
              },
            ],
          },
        ],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to a flat body when Jira rejects the document with a 400", async () => {
    const bodies: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)).body);
      return bodies.length === 1
        ? new Response('{"errors":{"body":"INVALID_INPUT"}}', { status: 400 })
        : new Response(JSON.stringify({ id: "10002" }), { status: 201 });
    }) as unknown as typeof fetch;

    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "user@example.com",
        "token",
      );
      const created = await client.addComment("ISSUE-1", "**done**", {
        header: "Super Agent · via Studio:",
      });
      expect(created).toEqual({ id: "10002" });
      // The mirror survives the rejection, carrying the header and the body.
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toEqual(
        textToAdf("Super Agent · via Studio:\n**done**"),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("JiraClient.listAllBoards", () => {
  const originalFetch = globalThis.fetch;

  /** A site holding `total` boards, paged the way Jira pages them. Board
   *  names are generated ("EX1 board") and only the project names differ. */
  function fakeSite(total: number, opts: { ignoreMaxResults?: boolean } = {}) {
    const urls: URL[] = [];
    globalThis.fetch = mock(async (url: string) => {
      const parsed = new URL(url);
      urls.push(parsed);
      const startAt = Number(parsed.searchParams.get("startAt"));
      const max = opts.ignoreMaxResults
        ? 50
        : Number(parsed.searchParams.get("maxResults"));
      const values = [];
      for (let id = startAt + 1; id <= Math.min(total, startAt + max); id++) {
        values.push({
          id,
          name: `EX${id} board`,
          type: "kanban",
          location: { projectKey: `EX${id}`, projectName: `Team ${id}` },
        });
      }
      return new Response(
        JSON.stringify({ values, isLast: startAt + values.length >= total }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    return { urls };
  }

  const client = () =>
    new JiraClient("https://example.atlassian.net", "e@example.com", "tok");

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reads every page until Jira says it was the last", async () => {
    const { urls } = fakeSite(120);

    const { boards, truncated } = await client().listAllBoards();

    expect(boards).toHaveLength(120);
    expect(truncated).toBe(false);
    expect(boards[119]).toEqual({
      id: 120,
      name: "EX120 board",
      type: "kanban",
      projectKey: "EX120",
      projectName: "Team 120",
    });
    expect(urls.map((url) => url.searchParams.get("startAt"))).toEqual([
      "0",
      "50",
      "100",
    ]);
    // The search happens locally: Jira's `name` filter never sees it.
    expect(urls.every((url) => !url.searchParams.has("name"))).toBe(true);
    expect(urls[0]?.pathname).toBe("/rest/agile/1.0/board");
  });

  it("stops at the cap and says the list is truncated", async () => {
    const { urls } = fakeSite(2000);

    const { boards, truncated } = await client().listAllBoards();

    expect(boards).toHaveLength(MAX_LISTED_BOARDS);
    expect(truncated).toBe(true);
    expect(urls).toHaveLength(MAX_LISTED_BOARDS / 50);
  });

  it("asks only for what fits under a smaller cap", async () => {
    const { urls } = fakeSite(200);

    const { boards, truncated } = await client().listAllBoards(70);

    expect(boards.map((board) => board.id)).toEqual(
      Array.from({ length: 70 }, (_, i) => i + 1),
    );
    expect(truncated).toBe(true);
    expect(urls.map((url) => url.searchParams.get("maxResults"))).toEqual([
      "50",
      "20",
    ]);
  });

  it("is not truncated when the site holds exactly the cap", async () => {
    fakeSite(100);

    expect((await client().listAllBoards(100)).truncated).toBe(false);
  });

  it("counts boards Jira sent past `maxResults` as truncated", async () => {
    fakeSite(60, { ignoreMaxResults: true });

    const { boards, truncated } = await client().listAllBoards(30);

    expect(boards).toHaveLength(30);
    expect(truncated).toBe(true);
  });
});

describe("listAllBoardsCached", () => {
  const list = (id: number) => ({
    boards: [{ id, name: `B${id}`, type: "scrum" }],
    truncated: false,
  });

  it("answers repeat and concurrent calls from one read", async () => {
    const listAllBoards = mock(async () => list(1));
    const key = `cache-${crypto.randomUUID()}`;

    const [a, b] = await Promise.all([
      listAllBoardsCached(key, { listAllBoards }),
      listAllBoardsCached(key, { listAllBoards }),
    ]);
    const c = await listAllBoardsCached(key, { listAllBoards });

    expect(a).toEqual(list(1));
    expect(b).toEqual(list(1));
    expect(c).toEqual(list(1));
    expect(listAllBoards).toHaveBeenCalledTimes(1);
  });

  it("reads again on refresh, and per key", async () => {
    let id = 0;
    const listAllBoards = mock(async () => list(++id));
    const key = `cache-${crypto.randomUUID()}`;

    await listAllBoardsCached(key, { listAllBoards });
    const fresh = await listAllBoardsCached(
      key,
      { listAllBoards },
      { refresh: true },
    );
    await listAllBoardsCached(`${key}-other`, { listAllBoards });

    expect(fresh).toEqual(list(2));
    expect(listAllBoards).toHaveBeenCalledTimes(3);
  });

  it("does not keep a failed read", async () => {
    let fail = true;
    const listAllBoards = mock(async () => {
      if (fail) throw new Error("Jira is down");
      return list(1);
    });
    const key = `cache-${crypto.randomUUID()}`;

    await expect(listAllBoardsCached(key, { listAllBoards })).rejects.toThrow(
      "Jira is down",
    );
    fail = false;

    expect(await listAllBoardsCached(key, { listAllBoards })).toEqual(list(1));
  });
});

describe("JiraClient issue reads", () => {
  const client = () =>
    new JiraClient("https://acme.atlassian.net", "e@acme.com", "tok");

  async function withRoutes<T>(
    routes: Array<[RegExp, unknown | (() => Response)]>,
    body: (calls: string[]) => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = mock(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      for (const [pattern, value] of routes) {
        if (!pattern.test(url)) continue;
        return typeof value === "function"
          ? (value as () => Response)()
          : new Response(JSON.stringify(value), { status: 200 });
      }
      return new Response("not stubbed", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      return await body(calls);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("scopes the pull to the board's saved filter, ordering trimmed", async () => {
    await withRoutes(
      [
        [/board\/1610\/configuration/, { filter: { id: "77" } }],
        [/filter\/77/, { jql: 'project = "OS" ORDER BY Rank ASC' }],
      ],
      async () => {
        expect(await client().getBoardScopeJql("1610")).toBe('project = "OS"');
      },
    );
  });

  it("refuses to widen scope when the board's filter is unreadable", async () => {
    // Falling back to the project here would put issues that are NOT on this
    // board — another team's, in a shared project — on the customer's board.
    await withRoutes(
      [
        [/board\/1610\/configuration/, { filter: { id: "77" } }],
        [/filter\/77/, () => new Response("Forbidden", { status: 403 })],
        [/board\/1610$/, { location: { projectKey: "OS" } }],
      ],
      async () => {
        await expect(client().getBoardScopeJql("1610")).rejects.toThrow(
          "cannot read",
        );
      },
    );
  });

  it("scopes by project only when the board has no filter at all", async () => {
    await withRoutes(
      [
        [/board\/1610\/configuration/, { filter: null }],
        [/board\/1610$/, { location: { projectKey: "OS" } }],
      ],
      async () => {
        expect(await client().getBoardScopeJql("1610")).toBe('project = "OS"');
      },
    );
  });

  it("refuses to sync a board that exposes neither, rather than pulling everything", async () => {
    await withRoutes(
      [
        [/board\/1610\/configuration/, {}],
        [/board\/1610$/, { location: {} }],
      ],
      async () => {
        await expect(client().getBoardScopeJql("1610")).rejects.toThrow(
          "nothing to watch",
        );
      },
    );
  });

  it("walks pages by token, and reports the end of the walk as null", async () => {
    await withRoutes(
      [
        [/rest\/api\/3\/field/, []],
        [
          /search\/jql/,
          () =>
            new Response(
              JSON.stringify({ issues: [], nextPageToken: "tok-2" }),
              { status: 200 },
            ),
        ],
      ],
      async (calls) => {
        const first = await client().searchIssues({ jql: "x" });
        expect(first.nextPageToken).toBe("tok-2");
        await client().searchIssues({ jql: "x", nextPageToken: "tok-2" });
        expect(calls.at(-1)).toContain("nextPageToken=tok-2");
      },
    );
  });
});

/**
 * An ADF `media` node addresses the media-services uuid, NOT the numeric
 * attachment id — Jira answers a comment carrying the id with
 * `ATTACHMENT_VALIDATION_ERROR`. The uuid is only available as the last path
 * segment of the 303 the content endpoint answers with, so this parse is the
 * single point where an inline screenshot is won or lost.
 */
describe("mediaUuidFromLocation", () => {
  const uuid = "509aa4a2-390d-4c7a-bfac-aeab2f6a596b";

  it("reads the uuid out of the media CDN redirect", () => {
    expect(
      mediaUuidFromLocation(
        `https://api.media.atlassian.com/file/${uuid}/binary?token=x`,
      ),
    ).toBe(uuid);
    expect(mediaUuidFromLocation(`https://cdn.example/file/${uuid}`)).toBe(
      uuid,
    );
  });

  it("is null when there is no redirect or no uuid in it", () => {
    for (const location of [
      null,
      "",
      "https://example.com/file/not-a-uuid/binary",
      "https://example.com/",
      "509aa4a2390d4c7abfacaeab2f6a596b",
    ]) {
      expect(mediaUuidFromLocation(location)).toBeNull();
    }
  });
});

describe("JiraClient issue creation", () => {
  const client = () =>
    new JiraClient("https://acme.atlassian.net", "e@acme.com", "tok");

  async function withFetch<T>(
    respond: (url: string, init?: RequestInit) => Response,
    body: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return respond(String(input), init);
    }) as unknown as typeof fetch;
    try {
      return await body(calls);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("posts once more with a flat description when Jira refuses the rich one", async () => {
    let posts = 0;
    await withFetch(
      () =>
        ++posts === 1
          ? new Response("bad document", { status: 400 })
          : new Response(JSON.stringify({ id: "1", key: "EX-1" })),
      async (calls) => {
        const out = await client().createIssue({
          projectKey: "EX",
          issueTypeId: "2",
          summary: "s",
          description: "line one\nline two",
        });
        expect(out).toEqual({ id: "1", key: "EX-1" });
        const second = JSON.parse(String(calls[1]?.init?.body));
        expect(second.fields.description).toEqual(
          textToAdf("line one\nline two"),
        );
      },
    );
  });

  it("does not retry a create that timed out or failed upstream", async () => {
    // Jira may have created the issue before answering 502.
    await withFetch(
      () => new Response("bad gateway", { status: 502 }),
      async (calls) => {
        await expect(
          client().createIssue({
            projectKey: "EX",
            issueTypeId: "2",
            summary: "s",
          }),
        ).rejects.toThrow("502");
        expect(calls).toHaveLength(1);
      },
    );
  });

  it("finds a company-managed story points field by its name", async () => {
    await withFetch(
      (url) =>
        new Response(
          JSON.stringify(
            /issuetypes\?/.test(url)
              ? { issueTypes: [{ id: "5", name: "Story" }] }
              : {
                  fields: [
                    { fieldId: "customfield_10028", name: "Story Points" },
                  ],
                },
          ),
        ),
      async () => {
        expect(await client().getCreateMeta("EX", "STORY")).toEqual({
          issueTypeId: "5",
          issueTypeName: "Story",
          storyPointsFieldId: "customfield_10028",
          sprintFieldId: null,
        });
      },
    );
  });

  it("answers null when the board has no active sprint", async () => {
    await withFetch(
      () => new Response(JSON.stringify({ values: [] })),
      async () => {
        expect(await client().getActiveSprint("42")).toBeNull();
      },
    );
  });
});

describe("narrowJql", () => {
  const scope = 'project = "EX"';

  it("ANDs the clause onto the scope and keeps its ordering last", () => {
    expect(narrowJql(scope, "status = Done order by updated DESC")).toBe(
      '(project = "EX") AND (status = Done) order by updated DESC',
    );
    expect(narrowJql(scope, "ORDER BY created")).toBe(
      '(project = "EX") ORDER BY created',
    );
    expect(narrowJql(scope, "  ")).toBe('(project = "EX")');
  });

  it("counts parentheses inside quoted strings as text", () => {
    expect(narrowJql(scope, "summary ~ \"a (b\" AND text ~ 'c)'")).toBe(
      '(project = "EX") AND (summary ~ "a (b" AND text ~ \'c)\')',
    );
  });

  it("refuses a clause that would close the scope's group", () => {
    for (const escape of [
      "status = Done) OR (project = HR",
      "(status = Done",
      "status = Done) OR project = HR OR (key = X",
      'summary ~ "unterminated',
    ]) {
      expect(() => narrowJql(scope, escape)).toThrow("do not balance");
    }
  });
});

describe("JiraClient.isOnBoard", () => {
  it("is false for a key Jira does not know, which search answers with 400", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/configuration")) {
        return new Response(JSON.stringify({ filter: { id: "77" } }));
      }
      if (url.includes("/filter/77")) {
        return new Response(JSON.stringify({ jql: 'project = "EX"' }));
      }
      return new Response("An issue with key 'EX-404' does not exist", {
        status: 400,
      });
    }) as unknown as typeof fetch;
    try {
      const client = new JiraClient(
        "https://acme.atlassian.net",
        "e@acme.com",
        "tok",
      );
      expect(await client.isOnBoard("42", "EX-404")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("adfToMarkdown", () => {
  const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });
  const p = (...content: unknown[]) => ({ type: "paragraph", content });
  const text = (value: string, ...marks: unknown[]) => ({
    type: "text",
    text: value,
    ...(marks.length ? { marks } : {}),
  });

  it("keeps marks, with edge spaces outside the markers", () => {
    const body = doc(
      p(
        text("Plain "),
        text("bold ", { type: "strong" }),
        text("italic", { type: "em" }),
        text(" and "),
        text("gone", { type: "strike" }),
        text(", "),
        text("x = 1", { type: "code" }),
        text(", "),
        text("a link", {
          type: "link",
          attrs: { href: "https://example.com/a b" },
        }),
      ),
    );
    expect(adfToMarkdown(body)).toBe(
      "Plain **bold** *italic* and ~~gone~~, `x = 1`, [a link](https://example.com/a%20b)",
    );
  });

  it("joins adjacent runs with the same marks, nests marks, and drops unsafe links", () => {
    const strong = { type: "strong" };
    const body = doc(
      p(
        text("one ", strong),
        text("two", strong),
        text(" "),
        text("both", strong, { type: "em" }),
        text(" "),
        text("click", { type: "link", attrs: { href: "javascript:alert(1)" } }),
        text(" "),
        text("a`b", { type: "code" }),
      ),
    );
    expect(adfToMarkdown(body)).toBe("**one two** ***both*** click `` a`b ``");
  });

  it("renders headings, lists, quotes and code blocks", () => {
    const item = (value: string) => ({
      type: "listItem",
      content: [p(text(value))],
    });
    const body = doc(
      { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
      { type: "bulletList", content: [item("first"), item("second")] },
      { type: "orderedList", attrs: { order: 3 }, content: [item("third")] },
      { type: "blockquote", content: [p(text("quoted", { type: "em" }))] },
      {
        type: "codeBlock",
        attrs: { language: "md" },
        content: [text("```\nnested")],
      },
    );
    expect(adfToMarkdown(body)).toBe(
      [
        "## Steps",
        "- first\n- second",
        "3. third",
        "> *quoted*",
        "````md\n```\nnested\n````",
      ].join("\n\n"),
    );
  });

  it("renders mentions as @Name, from the node or the directory", () => {
    const body = doc(
      p(
        { type: "mention", attrs: { id: "acc-1", text: "@Ana Souza" } },
        text(" and "),
        { type: "mention", attrs: { id: "acc-2" } },
        text(" and "),
        { type: "mention", attrs: { id: "acc-3" } },
      ),
    );
    expect(
      adfToMarkdown(body, { names: new Map([["acc-2", "Bea_Lima"]]) }),
    ).toBe("@Ana Souza and @Bea\\_Lima and @unknown");
  });

  it("names the attachment a media node shows, when it can tell which", () => {
    const media = (alt?: string) => ({
      type: "mediaSingle",
      content: [{ type: "media", attrs: { id: "uuid", type: "file", alt } }],
    });
    const body = doc(media("screen [1].png"), media("other.png"), media());
    expect(
      adfToMarkdown(body, { attachments: [{ filename: "screen [1].png" }] }),
    ).toBe("[attachment: screen \\[1\\].png]\n\n[attachment]\n\n[attachment]");
  });

  it("converts a wiki-markup body, mentions as @Name", () => {
    expect(
      adfToMarkdown("*Done* by [~accountid:acc-1]", {
        names: new Map([["acc-1", "Ana"]]),
      }),
    ).toBe("**Done** by @Ana");
  });

  it("leaves jiraBodyToText as it was: no marks, no media", () => {
    const body = doc(p(text("bold", { type: "strong" })), {
      type: "mediaSingle",
      content: [{ type: "media", attrs: {} }],
    });
    expect(jiraBodyToText(body)).toBe("bold");
  });
});

describe("JiraClient channel reads", () => {
  const client = () =>
    new JiraClient("https://example.atlassian.net", "e@example.com", "tok");

  async function withFetch<T>(
    handler: (url: URL) => Response,
    run: () => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: unknown) =>
      handler(new URL(String(input))),
    ) as unknown as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it("fails a board whose filter it can't read, instead of reading its project", async () => {
    await withFetch(
      (url) =>
        url.pathname.endsWith("/configuration")
          ? Response.json({ filter: { id: "77" } })
          : url.pathname.endsWith("/filter/77")
            ? new Response("no", { status: 403 })
            : Response.json({ location: { projectKey: "EX" } }),
      async () => {
        await expect(client().getChannelBoard("42")).rejects.toThrow(
          "cannot read",
        );
      },
    );
  });

  it("waits out a rate limit on a board's filter, which isn't one it can't read", async () => {
    await withFetch(
      (url) =>
        url.pathname.endsWith("/filter/77")
          ? new Response("slow down", {
              status: 429,
              headers: { "Retry-After": "30" },
            })
          : Response.json({ filter: { id: "77" } }),
      async () => {
        const err = await client()
          .getChannelBoard("42")
          .catch((e: unknown) => e);
        expect(jiraRetryDelayMs(err)).toBe(30_000);
      },
    );
  });

  it("takes a request the network failed as one to try again", async () => {
    await withFetch(
      () => {
        throw new TypeError("fetch failed");
      },
      async () => {
        const err = await client()
          .getChannelIssue("10001")
          .catch((e: unknown) => e);
        expect(jiraRetryDelayMs(err)).toBe(0);
        expect(jiraRefusalOf(err)).toBeNull();
      },
    );
  });

  it("says how long a 429 asked to wait, after its own retries", async () => {
    await withFetch(
      () =>
        new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "30" },
        }),
      async () => {
        const err = await client()
          .getChannelIssue("10001")
          .catch((e: unknown) => e);
        expect(jiraRetryDelayMs(err)).toBe(30_000);
      },
    );
    expect(jiraRetryDelayMs(new Error("network"))).toBeNull();
  });

  it("takes a 4xx as Jira's refusal, in its words", async () => {
    for (const status of [400, 403]) {
      await withFetch(
        () => new Response("You can't see this issue", { status }),
        async () => {
          const err = await client()
            .getChannelIssue("10001")
            .catch((e: unknown) => e);
          expect(jiraRefusalOf(err)).toContain("You can't see this issue");
          expect(jiraRetryDelayMs(err)).toBeNull();
        },
      );
    }
    expect(jiraRefusalOf(new Error("network"))).toBeNull();
  });

  it("doesn't retry in place a 429 that asks for a longer wait, and names its limit", async () => {
    let requests = 0;
    await withFetch(
      () => {
        requests++;
        return new Response("slow down", {
          status: 429,
          headers: {
            "Retry-After": "30",
            "RateLimit-Reason": "jira-quota-global-based",
          },
        });
      },
      async () => {
        const err = await client()
          .getChannelIssue("10001")
          .catch((e: unknown) => e);
        expect(jiraRetryDelayMs(err)).toBe(30_000);
        expect(jiraRateLimitReason(err)).toBe("jira-quota-global-based");
      },
    );
    expect(requests).toBe(1);
  });

  it("retries in place a 429 whose wait fits its own backoff", async () => {
    let requests = 0;
    await withFetch(
      (url) =>
        url.pathname.endsWith("/myself")
          ? Response.json({ accountId: "acc-bot" })
          : ++requests === 1
            ? new Response("slow down", {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            : new Response("Issue does not exist", { status: 404 }),
      async () => {
        expect(await client().getChannelIssue("10001")).toBeNull();
      },
    );
    expect(requests).toBe(2);
  });

  it("reads several issues' changelogs in bulk, shaped as the issue endpoint's", async () => {
    const bodies: unknown[] = [];
    const originalFetch = globalThis.fetch;
    let page = 0;
    globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      page++;
      return Response.json(
        page === 1
          ? {
              issueChangeLogs: [
                {
                  issueId: "10001",
                  changeHistories: [
                    { id: 30001, created: 1762084800000, items: [] },
                  ],
                },
              ],
              nextPageToken: "next",
            }
          : {
              issueChangeLogs: [
                {
                  issueId: 10002,
                  changeHistories: [
                    { id: "30002", created: "2026-11-02T09:30:00.000-0300" },
                  ],
                },
              ],
            },
      );
    }) as unknown as typeof fetch;
    try {
      const logs = await client().bulkChangelogs(["10001", "10002"]);
      expect([...logs.keys()]).toEqual(["10001", "10002"]);
      expect(logs.get("10001")).toEqual([
        { id: "30001", created: "2025-11-02T12:00:00.000Z", items: [] },
      ]);
      expect(logs.get("10002")).toEqual([
        { id: "30002", created: "2026-11-02T09:30:00.000-0300" },
      ]);
      expect(bodies).toEqual([
        { issueIdsOrKeys: ["10001", "10002"], maxResults: 1000 },
        {
          issueIdsOrKeys: ["10001", "10002"],
          maxResults: 1000,
          nextPageToken: "next",
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reads a missing issue as null", async () => {
    await withFetch(
      (url) =>
        url.pathname.endsWith("/myself")
          ? Response.json({ accountId: "acc-bot" })
          : new Response("Issue does not exist", { status: 404 }),
      async () => {
        expect(await client().getChannelIssue("10001")).toBeNull();
      },
    );
  });

  it("takes a 404 as a refusal when Jira no longer takes the token", async () => {
    await withFetch(
      (url) =>
        new Response("no", {
          status: url.pathname.endsWith("/myself") ? 401 : 404,
        }),
      async () => {
        const err = await client()
          .getChannelIssue("10001")
          .catch((e: unknown) => e);
        expect(jiraRefusalOf(err)).toContain("(401)");
      },
    );
  });

  it("matches a board's scope against the issue as it is, not as the index last saw it", async () => {
    let query: URLSearchParams | undefined;
    await withFetch(
      (url) => {
        query = url.searchParams;
        return Response.json({ issues: [{ id: "10001" }] });
      },
      async () => {
        expect(await client().matchesScope('project = "EX"', "10001")).toBe(
          true,
        );
      },
    );
    expect(query?.get("jql")).toBe('(project = "EX") AND (id = 10001)');
    expect(query?.get("reconcileIssues")).toBe("10001");
  });
});

describe("JiraClient.listStatusChanges", () => {
  const client = () =>
    new JiraClient("https://acme.atlassian.net", "e@acme.com", "tok");

  async function withPages<T>(
    pages: unknown[],
    body: (requests: Array<Record<string, unknown>>) => Promise<T>,
  ): Promise<T> {
    const originalFetch = globalThis.fetch;
    const requests: Array<Record<string, unknown>> = [];
    globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
      expect(String(input)).toBe(
        "https://acme.atlassian.net/rest/api/3/changelog/bulkfetch",
      );
      requests.push(JSON.parse(String(init?.body)));
      const page = pages[requests.length - 1];
      return new Response(JSON.stringify(page ?? {}), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      return await body(requests);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  const history = (
    id: string | number,
    created: number | string,
    from: string,
    to: string,
  ) => ({
    id,
    created,
    author: { accountId: "acc-ana", displayName: "Ana" },
    items: [
      {
        fieldId: "status",
        from: `s-${from}`,
        fromString: from,
        to: `s-${to}`,
        toString: to,
      },
    ],
  });

  it("asks for status only, follows pages and returns the moves oldest first", async () => {
    await withPages(
      [
        {
          issueChangeLogs: [
            { changeHistories: [history("12", 2_000, "Doing", "Review")] },
          ],
          nextPageToken: "p2",
        },
        {
          issueChangeLogs: [
            {
              changeHistories: [
                history(11, "1970-01-01T00:00:01.000Z", "Backlog", "Doing"),
              ],
            },
          ],
        },
      ],
      async (requests) => {
        const changes = await client().listStatusChanges("10001");
        expect(requests).toEqual([
          {
            issueIdsOrKeys: ["10001"],
            fieldIds: ["status"],
            maxResults: 1000,
          },
          {
            issueIdsOrKeys: ["10001"],
            fieldIds: ["status"],
            maxResults: 1000,
            nextPageToken: "p2",
          },
        ]);
        expect(changes).toEqual([
          {
            id: "11",
            at: 1_000,
            by: { accountId: "acc-ana", displayName: "Ana" },
            fromId: "s-Backlog",
            from: "Backlog",
            toId: "s-Doing",
            to: "Doing",
          },
          {
            id: "12",
            at: 2_000,
            by: { accountId: "acc-ana", displayName: "Ana" },
            fromId: "s-Doing",
            from: "Doing",
            toId: "s-Review",
            to: "Review",
          },
        ]);
      },
    );
  });

  it("drops entries that record no readable status move", async () => {
    await withPages(
      [
        {
          issueChangeLogs: [
            {
              changeHistories: [
                { id: "1", created: 1, items: [{ fieldId: "assignee" }] },
                { ...history("2", "not a date", "A", "B") },
                { ...history("3", 3, "A", "B"), author: { displayName: "x" } },
                { id: "4", created: 4, items: [{ fieldId: "status" }] },
              ],
            },
          ],
        },
      ],
      async () => {
        const changes = await client().listStatusChanges("EX-1");
        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({ id: "3", by: null, to: "B" });
      },
    );
  });
});
