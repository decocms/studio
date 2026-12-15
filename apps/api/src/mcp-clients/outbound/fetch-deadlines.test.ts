import { afterEach, describe, expect, it, vi } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { withFetchDeadlines } from "./fetch-deadlines";

/** Records each fetch's method, body and signal; never answers unless told to. */
function hangingFetch() {
  const calls: { method: string; body: unknown; signal?: AbortSignal }[] = [];
  const fetchImpl = (_url: string | URL, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init?.signal ?? undefined,
    });
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      );
    });
  };
  return { calls, fetchImpl };
}

const post = (message: object, signal?: AbortSignal): RequestInit => ({
  method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  signal,
});

describe("withFetchDeadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a request POST when the client cancels that request", async () => {
    const { calls, fetchImpl } = hangingFetch();
    const fetch = withFetchDeadlines(fetchImpl);

    const call = fetch(
      "http://upstream.test/mcp",
      post({ id: 7, method: "tools/call" }),
    );
    call.catch(() => {});
    expect(calls[0]!.signal!.aborted).toBe(false);

    fetch(
      "http://upstream.test/mcp",
      post({ method: "notifications/cancelled", params: { requestId: 7 } }),
    ).catch(() => {});

    expect(calls[0]!.signal!.aborted).toBe(true);
    await expect(call).rejects.toThrow("cancelled");
  });

  it("aborts a request POST at the backstop deadline", () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = hangingFetch();
    const fetch = withFetchDeadlines(fetchImpl, { requestTimeoutMs: 1_000 });

    fetch(
      "http://upstream.test/mcp",
      post({ id: 1, method: "tools/call" }),
    ).catch(() => {});

    vi.advanceTimersByTime(999);
    expect(calls[0]!.signal!.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(calls[0]!.signal!.aborted).toBe(true);
  });

  it("aborts notification and response POSTs after the message deadline", () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = hangingFetch();
    const fetch = withFetchDeadlines(fetchImpl, {
      requestTimeoutMs: 60_000,
      messageTimeoutMs: 500,
    });

    // The client's answer to a server ping, and a notification.
    fetch("http://upstream.test/mcp", post({ id: 3, result: {} })).catch(
      () => {},
    );
    fetch(
      "http://upstream.test/mcp",
      post({ method: "notifications/initialized" }),
    ).catch(() => {});

    vi.advanceTimersByTime(500);
    expect(calls.map((c) => c.signal!.aborted)).toEqual([true, true]);
  });

  it("keeps the transport's own signal, so close() still aborts everything", () => {
    const { calls, fetchImpl } = hangingFetch();
    const fetch = withFetchDeadlines(fetchImpl);
    const transportSignal = new AbortController();

    fetch(
      "http://upstream.test/mcp",
      post({ id: 1, method: "tools/call" }, transportSignal.signal),
    ).catch(() => {});
    fetch("http://upstream.test/mcp", {
      method: "GET",
      signal: transportSignal.signal,
    }).catch(() => {});

    transportSignal.abort();
    expect(calls.map((c) => c.signal!.aborted)).toEqual([true, true]);
  });

  it("leaves the standalone GET stream without a deadline", () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = hangingFetch();
    const fetch = withFetchDeadlines(fetchImpl, { messageTimeoutMs: 10 });

    fetch("http://upstream.test/mcp", { method: "GET" }).catch(() => {});
    vi.advanceTimersByTime(60 * 60_000);

    expect(calls[0]!.signal).toBeUndefined();
  });

  it("frees the fetch when the SDK request timeout fires", async () => {
    // An upstream that accepts the handshake and never answers tools/call.
    const calls: { body: { method?: string }; signal?: AbortSignal }[] = [];
    const upstream = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ body, signal: init?.signal ?? undefined });
      if ((init?.method ?? "GET") === "GET") {
        return new Response(null, { status: 405 });
      }
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1.0" },
          },
        });
      }
      if (body.method === "tools/call") {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        });
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;

    const client = new Client({ name: "test", version: "1.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://upstream.test/mcp"), {
        fetch: withFetchDeadlines(upstream),
      }),
    );

    await expect(
      client.callTool({ name: "slow", arguments: {} }, undefined, {
        timeout: 20,
      }),
    ).rejects.toThrow("timed out");
    // The SDK sends notifications/cancelled right after rejecting.
    await Bun.sleep(10);

    const toolCall = calls.find((c) => c.body.method === "tools/call");
    expect(toolCall?.signal?.aborted).toBe(true);
    await client.close();
  });
});
