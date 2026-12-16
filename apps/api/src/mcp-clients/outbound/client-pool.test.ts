import { afterEach, describe, expect, it, vi } from "bun:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { createClientPool } from "./client-pool";

/**
 * A fake transport that answers the MCP `initialize` handshake so `Client.connect()` resolves.
 * `tools/call` is answered when the returned `release` runs, so a call can be held in flight.
 */
function createFakeTransport(): Transport & {
  closed: () => boolean;
  release: () => void;
} {
  let onMessage: ((msg: JSONRPCMessage) => void) | undefined;
  let closed = false;
  const pendingCalls: (() => void)[] = [];
  const transport: Transport & {
    closed: () => boolean;
    release: () => void;
  } = {
    async start() {},
    async send(msg: JSONRPCMessage) {
      if ("method" in msg && msg.method === "initialize" && "id" in msg) {
        onMessage?.({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1.0" },
          },
        });
      }
      if ("method" in msg && msg.method === "tools/call" && "id" in msg) {
        const id = msg.id;
        pendingCalls.push(() =>
          onMessage?.({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "ok" }] },
          }),
        );
      }
    },
    async close() {
      closed = true;
      transport.onclose?.();
    },
    closed: () => closed,
    release: () => {
      for (const answer of pendingCalls.splice(0)) answer();
    },
    set onmessage(fn: ((msg: JSONRPCMessage) => void) | undefined) {
      onMessage = fn;
    },
    get onmessage() {
      return onMessage;
    },
    onerror: undefined,
    onclose: undefined,
  };
  return transport;
}

/** Lets promise chains (request -> finally -> close -> onclose) settle. */
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("createClientPool", () => {
  it("does not invoke createTransport again on a cache hit", async () => {
    const pool = createClientPool();
    let calls = 0;
    const createTransport = () => {
      calls++;
      return createFakeTransport();
    };

    const first = await pool(createTransport, "conn_1");
    const second = await pool(createTransport, "conn_1");

    expect(first).toBe(second);
    expect(calls).toBe(1);

    await pool[Symbol.asyncDispose]();
  });

  it("invokes createTransport separately per key", async () => {
    const pool = createClientPool();
    let calls = 0;
    const createTransport = () => {
      calls++;
      return createFakeTransport();
    };

    await pool(createTransport, "conn_1");
    await pool(createTransport, "conn_2");

    expect(calls).toBe(2);

    await pool[Symbol.asyncDispose]();
  });

  it("closes the transport when start() throws", async () => {
    const pool = createClientPool();
    let closed = false;
    const transport: Transport = {
      async start() {
        throw new Error("spawn failed");
      },
      async send() {},
      async close() {
        closed = true;
      },
      onmessage: undefined,
      onerror: undefined,
      onclose: undefined,
    };

    await expect(pool(() => transport, "conn_1")).rejects.toThrow(
      "spawn failed",
    );
    expect(closed).toBe(true);
  });
});

describe("createClientPool idle timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes a client that stays idle after a call", async () => {
    vi.useFakeTimers();
    const pool = createClientPool({ idleTimeoutMs: 1_000 });
    const transport = createFakeTransport();

    const client = await pool(() => transport, "conn_1");
    const call = client.callTool({ name: "t", arguments: {} });
    await flush();
    transport.release();
    await call;

    vi.advanceTimersByTime(999);
    await flush();
    expect(transport.closed()).toBe(false);

    vi.advanceTimersByTime(1);
    await flush();
    expect(transport.closed()).toBe(true);

    // The closed client left the pool: the next checkout connects a new one.
    const next = createFakeTransport();
    expect(await pool(() => next, "conn_1")).not.toBe(client);
    await pool[Symbol.asyncDispose]();
  });

  it("closes a client that was connected but never used", async () => {
    vi.useFakeTimers();
    const pool = createClientPool({ idleTimeoutMs: 1_000 });
    const transport = createFakeTransport();

    await pool(() => transport, "conn_1");
    vi.advanceTimersByTime(1_000);
    await flush();

    expect(transport.closed()).toBe(true);
  });

  it("does not close a client while a call is in flight", async () => {
    vi.useFakeTimers();
    const pool = createClientPool({ idleTimeoutMs: 1_000 });
    const transport = createFakeTransport();

    const client = await pool(() => transport, "conn_1");
    const call = client.callTool({ name: "t", arguments: {} });
    await flush();

    vi.advanceTimersByTime(5_000);
    await flush();
    expect(transport.closed()).toBe(false);

    transport.release();
    await call;
    vi.advanceTimersByTime(1_000);
    await flush();
    expect(transport.closed()).toBe(true);
  });

  it("restarts the idle timer when the client is checked out again", async () => {
    vi.useFakeTimers();
    const pool = createClientPool({ idleTimeoutMs: 1_000 });
    const transport = createFakeTransport();

    const client = await pool(() => transport, "conn_1");
    vi.advanceTimersByTime(800);
    expect(await pool(() => createFakeTransport(), "conn_1")).toBe(client);

    vi.advanceTimersByTime(800);
    await flush();
    expect(transport.closed()).toBe(false);

    vi.advanceTimersByTime(200);
    await flush();
    expect(transport.closed()).toBe(true);
  });

  it("keeps clients open without idleTimeoutMs (STDIO pool)", async () => {
    vi.useFakeTimers();
    const pool = createClientPool();
    const transport = createFakeTransport();

    await pool(() => transport, "conn_1");
    vi.advanceTimersByTime(60 * 60_000);
    await flush();

    expect(transport.closed()).toBe(false);
    await pool[Symbol.asyncDispose]();
    expect(transport.closed()).toBe(true);
  });

  it("stops the Streamable HTTP transport's GET reconnect loop once idle", async () => {
    // Upstream that, like the one in the incident, ends the standalone GET SSE
    // stream right away, so the transport keeps reopening it.
    const requests: string[] = [];
    const fetchStub = (async (_url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push(method);
      if (method === "GET") {
        return new Response(new ReadableStream({ start: (c) => c.close() }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const body = JSON.parse(String(init?.body));
      if (body.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fake", version: "1.0" },
            },
          },
          { headers: { "mcp-session-id": "session-1" } },
        );
      }
      if (body.method === "tools/call") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "ok" }] },
        });
      }
      if (body.method === undefined || !("id" in body)) {
        return new Response(null, { status: 202 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const pool = createClientPool({ idleTimeoutMs: 100 });
    const client = await pool(
      () =>
        new StreamableHTTPClientTransport(new URL("http://upstream.test/mcp"), {
          fetch: fetchStub,
          reconnectionOptions: {
            initialReconnectionDelay: 10,
            maxReconnectionDelay: 10,
            reconnectionDelayGrowFactor: 1,
            maxRetries: 2,
          },
        }),
      "conn_1",
    );
    await client.callTool({ name: "t", arguments: {} });

    // While the client is pooled, the GET stream keeps being reopened.
    await Bun.sleep(60);
    expect(requests.filter((m) => m === "GET").length).toBeGreaterThan(1);

    // After the idle close, nothing else goes out.
    await Bun.sleep(150);
    const afterClose = requests.length;
    await Bun.sleep(150);
    expect(requests.length).toBe(afterClose);
  });
});
