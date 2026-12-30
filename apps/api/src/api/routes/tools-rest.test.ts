import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import { GitProviderError } from "@/git-providers/types";
import { TOOL_BY_NAME } from "@/tools";
import { bindAction } from "@/tools/channels/action-binding";
import {
  resolveThreadToolNames,
  THREAD_TOOL_NAMES,
} from "@/tools/task-board/task-run-context";
import type { Env } from "../hono-env";
import { createToolsRestRoutes, isJsonContentType } from "./tools-rest";

const threads: Record<string, { title: string; virtual_mcp_id: string }> = {
  thrd_chat: { title: "Some chat", virtual_mcp_id: "vir_chat" },
  thrd_review: { title: "Reviewer: Add an H1", virtual_mcp_id: "vir_review" },
};

/** A connection whose stored tool schema forbids extra arguments. */
const strictConnection = {
  id: "conn_strict",
  status: "active",
  tools: [
    {
      name: "search_pull_requests",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        additionalProperties: false,
      },
    },
  ],
};

/**
 * Inert collaborators for `defineTool`'s wrapper; the thread lookup and the
 * interests write are what the assertions read.
 */
function app(auth: StudioContext["auth"], failWith?: unknown) {
  const interestWrites: string[] = [];
  const ctx = {
    organization: { id: "org_tools_rest", slug: "o", name: "O" },
    auth,
    access: { check: async () => {}, setToolName: () => {} },
    timings: {
      measure: async <T>(_n: string, cb: () => Promise<T>) => await cb(),
    },
    meter: {
      createHistogram: () => ({ record: () => {} }),
      createCounter: () => ({ add: () => {} }),
    },
    tracer: {
      startActiveSpan: (
        _n: string,
        _o: unknown,
        fn: (span: unknown) => unknown,
      ) =>
        fn({ setStatus: () => {}, recordException: () => {}, end: () => {} }),
    },
    db: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            where: () => ({ executeTakeFirst: async () => undefined }),
          }),
        }),
      }),
    },
    storage: {
      threads: { get: async (id: string) => threads[id] ?? null },
      connections: { list: async () => ({ items: [strictConnection] }) },
      interests: {
        setForAgent: async (_org: string, agentId: string) => {
          if (failWith !== undefined) throw failWith;
          interestWrites.push(agentId);
        },
      },
    },
  } as unknown as StudioContext;
  const hono = new Hono<Env>();
  hono.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  hono.route("/tools", createToolsRestRoutes());
  return { hono, interestWrites };
}

const user = { id: "user_1" };
const boundTo = (threadId: string): StudioContext["auth"] => ({
  user,
  boundThreadId: threadId,
});

const call = (hono: Hono<Env>, toolName: string, body: unknown) =>
  hono.request(`/tools/${toolName}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const interests = { interests: [{ title: "Ship", summary: "Ship it" }] };

async function listed(hono: Hono<Env>): Promise<string[]> {
  const res = await hono.request("/tools");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { tools: { name: string }[] };
  return body.tools.map((tool) => tool.name);
}

describe("tools REST for a thread-bound key", () => {
  it("runs a run-scoped tool against the key's own thread", async () => {
    const { hono, interestWrites } = app(boundTo("thrd_chat"));
    const res = await call(hono, "update_interests", interests);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, count: 1 });
    expect(interestWrites).toEqual(["vir_chat"]);
  });

  it("takes the thread from the key, never from the request", async () => {
    const { hono, interestWrites } = app(boundTo("thrd_chat"));
    const res = await hono.request(
      "/tools/update_interests?threadId=thrd_review",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-thread-id": "thrd_review",
        },
        body: JSON.stringify({ ...interests, threadId: "thrd_review" }),
      },
    );
    expect(res.status).toBe(200);
    expect(interestWrites).toEqual(["vir_chat"]);
  });

  it("refuses a tool outside the thread's surface", async () => {
    const chat = app(boundTo("thrd_chat")).hono;
    const res = await call(chat, "TASK_BOARD_REVIEW_DECISION", {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "Unknown tool: TASK_BOARD_REVIEW_DECISION",
    });

    const review = app(boundTo("thrd_review")).hono;
    expect((await call(review, "update_interests", interests)).status).toBe(
      404,
    );
  });

  it("lists only the thread's surface", async () => {
    expect(await listed(app(boundTo("thrd_review")).hono)).toEqual([
      ...resolveThreadToolNames(threads.thrd_review),
    ]);
    const chat = await listed(app(boundTo("thrd_chat")).hono);
    expect(chat).toEqual([...THREAD_TOOL_NAMES]);
    expect(chat).not.toContain("TASK_BOARD_REVIEW_DECISION");
  });
});

describe("tools REST for any other caller", () => {
  it("lists every tool", async () => {
    expect(await listed(app({ user }).hono)).toEqual([...TOOL_BY_NAME.keys()]);
  });

  it("refuses a thread-only tool outside a thread", async () => {
    const { hono, interestWrites } = app({ user });
    const res = await call(hono, "update_interests", interests);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain(
      "only available on a thread's MCP endpoint",
    );
    expect(interestWrites).toEqual([]);
  });

  it("reaches a tool a chat's surface leaves out", async () => {
    const res = await call(
      app({ user }).hono,
      "TASK_BOARD_REVIEW_DECISION",
      {},
    );
    // Its own input validation answers, so the route did not refuse the name.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Invalid input" });
  });
});

describe("tools REST for a connection tool call with unknown keys", () => {
  it("answers 400 naming a top-level key the tool does not accept", async () => {
    const res = await call(app({ user }).hono, "CONNECTION_TOOL_CALL", {
      connection_id: "conn_strict",
      toolName: "search_pull_requests",
      arguments: { query: "is:open" },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      issues: { message: string }[];
    };
    expect(body.error).toBe("Invalid input");
    expect(body.issues.map((issue) => issue.message)).toContain(
      'Unknown key "connection_id" in CONNECTION_TOOL_CALL input. ' +
        "Accepted keys: connectionId, toolName, arguments.",
    );
  });

  it("answers 400 naming an argument the connection's tool forbids", async () => {
    const res = await call(app({ user }).hono, "CONNECTION_TOOL_CALL", {
      connectionId: "conn_strict",
      toolName: "search_pull_requests",
      arguments: { q: "is:open" },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'Unknown key "q" in arguments for search_pull_requests. ' +
        "Accepted keys: query.",
    });
  });
});

describe("tools REST for a tool that hits a provider rate limit", () => {
  const limited = (retryAfterMs: number | null, status = 403) =>
    new GitProviderError({
      provider: "github",
      status,
      retryAfterMs,
      message: "GitHub primary rate limit reached; retry in 5s",
    });

  it("answers 429 with the wait the provider named", async () => {
    const { hono } = app(boundTo("thrd_chat"), limited(4_200));
    const res = await call(hono, "update_interests", interests);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toEqual({
      error: "GitHub primary rate limit reached; retry in 5s",
      code: "provider_rate_limited",
      retryAfterMs: 4_200,
    });
  });

  it("assumes a minute when a 429 names no wait", async () => {
    const { hono } = app(boundTo("thrd_chat"), limited(null, 429));
    const res = await call(hono, "update_interests", interests);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toMatchObject({ retryAfterMs: 60_000 });
  });

  it("keeps other provider failures a 500", async () => {
    const failure = new GitProviderError({
      provider: "github",
      status: 502,
      message: "GitHub GraphQL change request failed: 502",
    });
    const res = await call(
      app(boundTo("thrd_chat"), failure).hono,
      "update_interests",
      interests,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("retry-after")).toBeNull();
  });
});

describe("tools REST takes arguments as JSON only", () => {
  const send = (contentType: string | null, body: string | undefined) =>
    app(boundTo("thrd_chat")).hono.request("/tools/update_interests", {
      method: "POST",
      headers: contentType ? { "content-type": contentType } : {},
      body,
    });

  it("refuses the bodies a page on another site can send without a preflight", async () => {
    const json = JSON.stringify(interests);
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      null,
    ]) {
      const res = await send(type, json);
      expect(res.status).toBe(415);
    }
  });

  it("accepts JSON with parameters, and a call with no body at all", async () => {
    expect(
      (await send("application/json; charset=utf-8", JSON.stringify(interests)))
        .status,
    ).toBe(200);
    expect(isJsonContentType("Application/JSON")).toBe(true);
    expect(isJsonContentType("application/jsonp")).toBe(false);
    // No arguments: nothing to smuggle; the tool's own schema decides.
    expect((await send(null, undefined)).status).not.toBe(415);
  });
});

describe("tools REST for a channel action's refusal", () => {
  const refusalOf = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected a refusal");
  };

  it("answers 400, with its text, when the caller names an argument the tool doesn't take", async () => {
    const refusal = refusalOf(() =>
      bindAction(
        "whatsapp",
        "send_message",
        { group_jid: "120363000000000000@g.us", text: "hi", nope: 1 },
        "account-1",
      ),
    );
    const res = await call(
      app(boundTo("thrd_chat"), refusal).hono,
      "update_interests",
      interests,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: (refusal as Error).message,
    });
    expect((refusal as Error).message).toContain("doesn't take 'nope'");
  });

  it("keeps a worker or network failure a 500", async () => {
    const res = await call(
      app(boundTo("thrd_chat"), new Error("fetch failed")).hono,
      "update_interests",
      interests,
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "fetch failed" });
  });
});
