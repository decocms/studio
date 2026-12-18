/**
 * Concurrency limits for outbound MCP fetches.
 *
 * Every HTTP/SSE MCP transport fetches through `limitOutboundFetch`, so tool
 * calls, notifications, answers to server pings and the standalone GET SSE
 * streams all count. Fetch slots are a per-process resource (Bun runs at most
 * BUN_CONFIG_MAX_HTTP_REQUESTS concurrent fetches, 256 by default) shared with
 * the AI gateway, the control plane and every other outbound call, so MCP
 * traffic is capped per connection, per organization and per process, and
 * the process-wide caps leave the rest of the runtime's slots free.
 *
 * Two independent pools:
 * - `request`: POSTs and DELETEs. Short-lived, except a tool call whose
 *   response streams as SSE, which holds its slot until the stream ends.
 * - `stream`: GETs, i.e. long-lived SSE streams. They have their own small
 *   caps so idle streams can never use up a connection's request slots.
 *
 * A slot is held until the response body is fully read, cancelled or errors,
 * or the fetch's signal aborts. A fetch over a cap waits in a bounded FIFO
 * queue for at most `maxWaitMs`, then fails with OutboundMcpConcurrencyError.
 */

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

type OutboundFetchKind = "request" | "stream";

interface PoolLimits {
  perConnection: number;
  perOrg: number;
  global: number;
}

export interface OutboundFetchLimits {
  request: PoolLimits;
  stream: PoolLimits;
  /** Fetches allowed to wait per connection (both pools); more fail at once. */
  maxQueuedPerConnection: number;
  /** Longest a fetch waits for a slot before failing. */
  maxWaitMs: number;
}

/** The runtime's per-process fetch limit (Bun's default is 256). */
const RUNTIME_FETCH_LIMIT =
  Number(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS) || 256;

/**
 * Defaults, per API process. With the default runtime limit (256), MCP can
 * hold at most 128 + 32 = 160 fetches, leaving 96 for everything else.
 */
const OUTBOUND_MCP_FETCH_LIMITS: OutboundFetchLimits = {
  request: {
    perConnection: 16,
    perOrg: 64,
    global: Math.max(1, Math.floor(RUNTIME_FETCH_LIMIT / 2)),
  },
  stream: {
    perConnection: 4,
    perOrg: 16,
    global: Math.max(1, Math.floor(RUNTIME_FETCH_LIMIT / 8)),
  },
  maxQueuedPerConnection: 32,
  maxWaitMs: 5_000,
};

export class OutboundMcpConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundMcpConcurrencyError";
  }
}

interface Scope {
  connectionId: string;
  organizationId: string;
}

interface Waiter {
  kind: OutboundFetchKind;
  scope: Scope;
  grant: () => void;
}

interface OutboundFetchLimiter {
  /** Wraps a transport's fetch so each call takes a slot for `scope`. */
  wrap: (fetchImpl: FetchLike, scope: Scope) => FetchLike;
  /** Current in-flight count, for tests and metrics. */
  inFlight: (kind: OutboundFetchKind, scope?: Partial<Scope>) => number;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function createOutboundFetchLimiter(
  limits: OutboundFetchLimits = OUTBOUND_MCP_FETCH_LIMITS,
): OutboundFetchLimiter {
  const counts = new Map<string, number>();
  const queue: Waiter[] = [];
  const queuedPerConnection = new Map<string, number>();

  const keys = (kind: OutboundFetchKind, scope: Scope) => [
    `${kind}:conn:${scope.connectionId}`,
    `${kind}:org:${scope.organizationId}`,
    `${kind}:global`,
  ];
  const caps = (kind: OutboundFetchKind) => [
    limits[kind].perConnection,
    limits[kind].perOrg,
    limits[kind].global,
  ];

  const hasRoom = (kind: OutboundFetchKind, scope: Scope) => {
    const c = caps(kind);
    return keys(kind, scope).every((k, i) => (counts.get(k) ?? 0) < c[i]!);
  };

  const take = (kind: OutboundFetchKind, scope: Scope) => {
    for (const k of keys(kind, scope)) counts.set(k, (counts.get(k) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys(kind, scope)) {
        const n = (counts.get(k) ?? 1) - 1;
        if (n === 0) counts.delete(k);
        else counts.set(k, n);
      }
      drain();
    };
  };

  const changeQueued = (connectionId: string, delta: number) => {
    const n = (queuedPerConnection.get(connectionId) ?? 0) + delta;
    if (n === 0) queuedPerConnection.delete(connectionId);
    else queuedPerConnection.set(connectionId, n);
  };

  // FIFO, but a waiter blocked on a full connection does not hold up waiters
  // for other connections.
  function drain() {
    for (let i = 0; i < queue.length; ) {
      const w = queue[i]!;
      if (hasRoom(w.kind, w.scope)) {
        queue.splice(i, 1);
        changeQueued(w.scope.connectionId, -1);
        w.grant();
      } else {
        i++;
      }
    }
  }

  function acquire(
    kind: OutboundFetchKind,
    scope: Scope,
    signal: AbortSignal | null | undefined,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    if (hasRoom(kind, scope)) return Promise.resolve(take(kind, scope));

    if (
      (queuedPerConnection.get(scope.connectionId) ?? 0) >=
      limits.maxQueuedPerConnection
    ) {
      return Promise.reject(
        new OutboundMcpConcurrencyError(
          `Too many pending requests to MCP connection ${scope.connectionId}: ` +
            `${limits.maxQueuedPerConnection} already waiting for a slot`,
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        kind,
        scope,
        grant: () => {
          cleanup();
          resolve(take(kind, scope));
        },
      };
      const leave = (err: unknown) => {
        const i = queue.indexOf(waiter);
        if (i !== -1) {
          queue.splice(i, 1);
          changeQueued(scope.connectionId, -1);
        }
        cleanup();
        reject(err);
      };
      const timer = setTimeout(
        () =>
          leave(
            new OutboundMcpConcurrencyError(
              `MCP connection ${scope.connectionId} is at its concurrency limit ` +
                `(${limits[kind].perConnection} per connection, ` +
                `${limits[kind].perOrg} per organization, ` +
                `${limits[kind].global} per process for ${kind} fetches); ` +
                `no slot freed within ${limits.maxWaitMs}ms`,
            ),
          ),
        limits.maxWaitMs,
      );
      const onAbort = () => leave(signal?.reason);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      changeQueued(scope.connectionId, 1);
    });
  }

  /** Releases the slot once the body is done, cancelled or errored. */
  function releaseWithBody(res: Response, release: () => void): Response {
    if (!res.body || NULL_BODY_STATUSES.has(res.status)) {
      release();
      return res;
    }
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  return {
    wrap: (fetchImpl, scope) => async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const kind: OutboundFetchKind = method === "GET" ? "stream" : "request";
      const signal = init?.signal;
      const releaseSlot = await acquire(kind, scope, signal);
      // An aborted fetch (transport closed, deadline) frees its slot even if
      // nobody reads or cancels the body. The listener is removed on release:
      // the transport reuses one signal for all of its fetches.
      const release = () => {
        signal?.removeEventListener("abort", release);
        releaseSlot();
      };
      signal?.addEventListener("abort", release, { once: true });
      try {
        return releaseWithBody(await fetchImpl(url, init), release);
      } catch (err) {
        release();
        throw err;
      }
    },
    inFlight: (kind, scope) => {
      if (scope?.connectionId)
        return counts.get(`${kind}:conn:${scope.connectionId}`) ?? 0;
      if (scope?.organizationId)
        return counts.get(`${kind}:org:${scope.organizationId}`) ?? 0;
      return counts.get(`${kind}:global`) ?? 0;
    },
  };
}

/** Process-wide limiter used by every outbound HTTP/SSE MCP transport. */
export const outboundFetchLimiter = createOutboundFetchLimiter();
