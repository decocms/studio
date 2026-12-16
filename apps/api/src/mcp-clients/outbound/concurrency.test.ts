import { afterEach, describe, expect, it, vi } from "bun:test";
import {
  createOutboundFetchLimiter,
  type OutboundFetchLimits,
  OutboundMcpConcurrencyError,
} from "./concurrency";
import { withFetchDeadlines } from "./fetch-deadlines";

const LIMITS: OutboundFetchLimits = {
  request: { perConnection: 2, perOrg: 3, global: 4 },
  stream: { perConnection: 1, perOrg: 2, global: 2 },
  maxQueuedPerConnection: 2,
  maxWaitMs: 1_000,
};

/** A fetch whose responses are released by hand; each response body stays open until `end`. */
function controllableFetch() {
  const pending: {
    respond: () => void;
    end: () => void;
  }[] = [];
  const fetchImpl = (_url: string | URL, _init?: RequestInit) =>
    new Promise<Response>((resolve) => {
      let close: () => void = () => {};
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          close = () => controller.close();
        },
      });
      pending.push({
        respond: () => resolve(new Response(body)),
        end: () => close(),
      });
    });
  return { pending, fetchImpl };
}

const scope = (connectionId: string, organizationId = "org_a") => ({
  connectionId,
  organizationId,
});
const POST: RequestInit = { method: "POST" };
const GET: RequestInit = { method: "GET" };

/** Lets promise chains settle without advancing fake time. */
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("outbound fetch limiter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a slot until the response body is fully read", async () => {
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));

    const res = fetch("http://upstream.test/mcp", POST);
    await flush();
    pending[0]!.respond();
    const body = (await res).text();
    expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(1);

    pending[0]!.end();
    await body;
    expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(0);
  });

  it("queues over the per-connection cap and starts the waiter when a slot frees", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));

    const first = fetch("http://upstream.test/mcp", POST);
    fetch("http://upstream.test/mcp", POST);
    const third = fetch("http://upstream.test/mcp", POST);
    await flush();
    expect(pending).toHaveLength(2);

    pending[0]!.respond();
    await (await first).body!.cancel();
    await flush();

    expect(pending).toHaveLength(3);
    pending[2]!.respond();
    expect((await third).status).toBe(200);
  });

  it("fails a queued fetch after maxWaitMs instead of hanging", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));

    fetch("http://upstream.test/mcp", POST);
    fetch("http://upstream.test/mcp", POST);
    const waiting = fetch("http://upstream.test/mcp", POST);
    let error: unknown;
    waiting.catch((e) => {
      error = e;
    });

    vi.advanceTimersByTime(999);
    await flush();
    expect(error).toBeUndefined();

    vi.advanceTimersByTime(1);
    await flush();
    expect(error).toBeInstanceOf(OutboundMcpConcurrencyError);
    expect((error as Error).message).toContain("concurrency limit");
  });

  it("rejects at once when the connection's queue is full", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));

    for (let i = 0; i < 4; i++) fetch("http://upstream.test/mcp", POST);
    await expect(fetch("http://upstream.test/mcp", POST)).rejects.toThrow(
      "already waiting",
    );
  });

  it("applies the per-org cap across connections", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();
    const a = limiter.wrap(fetchImpl, scope("conn_1"));
    const b = limiter.wrap(fetchImpl, scope("conn_2"));
    const otherOrg = limiter.wrap(fetchImpl, scope("conn_3", "org_b"));

    a("http://upstream.test/mcp", POST);
    a("http://upstream.test/mcp", POST);
    b("http://upstream.test/mcp", POST);
    b("http://upstream.test/mcp", POST).catch(() => {}); // 4th in org_a: waits
    otherOrg("http://upstream.test/mcp", POST);
    await flush();

    expect(pending).toHaveLength(4);
    expect(limiter.inFlight("request", { organizationId: "org_a" })).toBe(3);
    expect(limiter.inFlight("request", { organizationId: "org_b" })).toBe(1);
  });

  it("applies the global cap across organizations", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();

    for (let i = 0; i < 5; i++) {
      limiter
        .wrap(fetchImpl, scope(`conn_${i}`, `org_${i}`))("http://u.test", POST)
        .catch(() => {});
    }
    await flush();

    expect(pending).toHaveLength(4);
    expect(limiter.inFlight("request")).toBe(4);
  });

  it("keeps idle SSE streams from taking the connection's request slots", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));

    // One open stream fills the stream cap; a second waits.
    fetch("http://upstream.test/mcp", GET);
    const secondStream = fetch("http://upstream.test/mcp", GET);
    secondStream.catch(() => {});
    await flush();
    expect(pending).toHaveLength(1);

    // Tool calls still get both request slots.
    fetch("http://upstream.test/mcp", POST);
    fetch("http://upstream.test/mcp", POST);
    await flush();
    expect(pending).toHaveLength(3);
    expect(limiter.inFlight("stream", { connectionId: "conn_1" })).toBe(1);
    expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(2);

    vi.advanceTimersByTime(1_000);
    await expect(secondStream).rejects.toBeInstanceOf(
      OutboundMcpConcurrencyError,
    );
  });

  it("frees the slot when the fetch's signal aborts (transport closed)", async () => {
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { pending, fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));
    const transport = new AbortController();

    const stream = fetch("http://upstream.test/mcp", {
      method: "GET",
      signal: transport.signal,
    });
    await flush();
    pending[0]!.respond();
    await stream; // body never read
    expect(limiter.inFlight("stream", { connectionId: "conn_1" })).toBe(1);

    transport.abort();
    expect(limiter.inFlight("stream", { connectionId: "conn_1" })).toBe(0);
  });

  it("frees the slot when the fetch itself fails", async () => {
    const limiter = createOutboundFetchLimiter(LIMITS);
    const fetch = limiter.wrap(async () => {
      throw new Error("connection refused");
    }, scope("conn_1"));

    await expect(fetch("http://upstream.test/mcp", POST)).rejects.toThrow(
      "connection refused",
    );
    expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(0);
  });

  it("drops a queued fetch whose signal aborts", async () => {
    vi.useFakeTimers();
    const limiter = createOutboundFetchLimiter(LIMITS);
    const { fetchImpl } = controllableFetch();
    const fetch = limiter.wrap(fetchImpl, scope("conn_1"));
    const caller = new AbortController();

    fetch("http://upstream.test/mcp", POST);
    fetch("http://upstream.test/mcp", POST);
    const queued = fetch("http://upstream.test/mcp", {
      method: "POST",
      signal: caller.signal,
    });
    caller.abort(new Error("caller went away"));

    await expect(queued).rejects.toThrow("caller went away");
    // The queue slot was returned: two more can wait.
    fetch("http://upstream.test/mcp", POST).catch(() => {});
    fetch("http://upstream.test/mcp", POST).catch(() => {});
    await expect(fetch("http://upstream.test/mcp", POST)).rejects.toThrow(
      "already waiting",
    );
  });

  describe("inside withFetchDeadlines (as wired in outbound/index.ts)", () => {
    const rpc = (message: object): RequestInit => ({
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });

    it("frees a request's slot when the client cancels it", async () => {
      const limiter = createOutboundFetchLimiter(LIMITS);
      const { pending, fetchImpl } = controllableFetch();
      const fetch = withFetchDeadlines(
        limiter.wrap(fetchImpl, scope("conn_1")),
      );

      // A tool call whose SSE response is still streaming.
      const call = fetch("http://u.test", rpc({ id: 9, method: "tools/call" }));
      await flush();
      pending[0]!.respond();
      await call;
      expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(1);

      fetch(
        "http://u.test",
        rpc({ method: "notifications/cancelled", params: { requestId: 9 } }),
      ).catch(() => {});
      await flush();

      // Only the cancel notification itself is still in flight.
      expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(1);
      pending[1]!.respond();
      pending[1]!.end();
      await flush();
    });

    it("frees a request's slot at its deadline", async () => {
      vi.useFakeTimers();
      const limiter = createOutboundFetchLimiter(LIMITS);
      const { pending, fetchImpl } = controllableFetch();
      const fetch = withFetchDeadlines(
        limiter.wrap(fetchImpl, scope("conn_1")),
        { requestTimeoutMs: 2_000 },
      );

      const call = fetch("http://u.test", rpc({ id: 1, method: "tools/call" }));
      await flush();
      pending[0]!.respond();
      await call;
      expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(1);

      vi.advanceTimersByTime(2_000);
      expect(limiter.inFlight("request", { connectionId: "conn_1" })).toBe(0);
    });

    it("drops a queued request when it is cancelled before getting a slot", async () => {
      vi.useFakeTimers();
      const limiter = createOutboundFetchLimiter(LIMITS);
      const { pending, fetchImpl } = controllableFetch();
      const fetch = withFetchDeadlines(
        limiter.wrap(fetchImpl, scope("conn_1")),
      );

      fetch("http://u.test", rpc({ id: 1, method: "tools/call" }));
      fetch("http://u.test", rpc({ id: 2, method: "tools/call" }));
      const queued = fetch(
        "http://u.test",
        rpc({ id: 3, method: "tools/call" }),
      );
      queued.catch(() => {});
      await flush();
      expect(pending).toHaveLength(2);

      // The cancel notification queues too; the cancelled request leaves the queue.
      fetch(
        "http://u.test",
        rpc({ method: "notifications/cancelled", params: { requestId: 3 } }),
      ).catch(() => {});
      await expect(queued).rejects.toThrow("cancelled");
    });
  });
});
