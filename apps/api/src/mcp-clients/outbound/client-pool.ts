/**
 * Client Pool
 *
 * Manages a pool of MCP clients using a Map for connection reuse.
 * Scoped per-request — reuses connections within the same request cycle
 * (e.g., virtual MCP calling multiple tools on the same downstream connection).
 *
 * Must NOT be used as a singleton across requests — HTTP transports bake
 * Studio token headers at creation time, which go stale.
 *
 * Nothing disposes the per-request pool when the request ends (streamed
 * responses keep using it after the handler returns), so a pool created with
 * `idleTimeoutMs` closes each client once it has had no request in flight for
 * that long. Without it, a Streamable HTTP client stays connected forever: its
 * transport keeps the standalone GET SSE stream open, reopens it whenever the
 * server ends it, and answers the server's pings with POSTs.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { sharedJsonSchemaValidator } from "@decocms/mcp-utils";

/** Idle time after which the per-request pool closes an outbound client. */
export const OUTBOUND_CLIENT_IDLE_TIMEOUT_MS = 30_000;

export interface ClientPoolOptions {
  /**
   * Close a client after it has had no request in flight for this long.
   * Omit to keep clients open until the pool is disposed (STDIO pool).
   */
  idleTimeoutMs?: number;
}

/**
 * Closes `client` once it has had no request in flight for `idleTimeoutMs`.
 * Every Client method (callTool, listTools, the initialize handshake, ...)
 * goes through `request`, so wrapping it is enough to count in-flight work.
 * Returns `touch`, which restarts the idle timer when the client is checked
 * out of the pool again.
 */
function closeWhenIdle(
  client: Client,
  idleTimeoutMs: number,
): { touch: () => void } {
  let inFlight = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (inFlight === 0) client.close().catch(() => {});
    }, idleTimeoutMs);
    // An idle client must not keep the process alive.
    timer.unref?.();
  };

  const request = client.request.bind(client);
  client.request = ((...args: Parameters<typeof request>) => {
    inFlight++;
    clearTimeout(timer);
    return request(...args).finally(() => {
      inFlight--;
      if (inFlight === 0) arm();
    });
  }) as Client["request"];

  const onclose = client.onclose;
  client.onclose = () => {
    clearTimeout(timer);
    onclose?.();
  };

  return {
    touch: () => {
      if (inFlight === 0) arm();
    },
  };
}

/**
 * Create a client pool
 * Returns a function to get or create clients from the pool
 *
 * @returns Function to get or create a client connection from the pool
 */
export function createClientPool(options: ClientPoolOptions = {}): (<
  T extends Transport,
>(
  createTransport: () => T | Promise<T>,
  key: string,
) => Promise<Client>) & {
  [Symbol.asyncDispose]: () => Promise<void>;
} {
  const { idleTimeoutMs } = options;
  // Map to store client promises (single-flight pattern)
  const clientMap = new Map<string, Promise<Client>>();
  // Restarts a pooled client's idle timer on checkout (only with idleTimeoutMs)
  const touchers = new Map<Promise<Client>, () => void>();

  /**
   * Get or create a client connection from the pool
   * Implements single-flight pattern: concurrent requests for the same key share the same connection promise
   *
   * `createTransport` is called lazily — only on a cache miss. On a cache hit
   * (the common case for a virtual MCP calling multiple tools on the same
   * downstream connection within one request) it never runs, so callers that
   * build headers via a DB lookup + JWT issuance (see `buildRequestHeaders`)
   * don't pay that cost for a client they're about to reuse anyway.
   *
   * @param createTransport - Builds the transport for the connection; only invoked on a cache miss
   * @param key - Unique key for the cache (typically connectionId)
   * @returns The connected client
   */
  function getOrCreateClientImpl<T extends Transport>(
    createTransport: () => T | Promise<T>,
    key: string,
  ): Promise<Client> {
    // Check cache for existing promise (single-flight pattern)
    const cachedPromise = clientMap.get(key);
    if (cachedPromise) {
      touchers.get(cachedPromise)?.();
      return cachedPromise;
    }

    // Set once the client exists; restarts its idle timer on checkout.
    const idle = { touch: () => {} };

    // Create the connection promise immediately and store it
    // This ensures concurrent requests for the same key get the same promise
    const clientPromise: Promise<Client> = (async () => {
      const transport = await createTransport();
      const client = new Client(
        {
          name: `outbound-client-${key}`,
          version: "1.0.0",
        },
        {
          capabilities: {
            tasks: {
              list: {},
              cancel: {},
              requests: { tool: { call: {} } },
            },
          },
          jsonSchemaValidator: sharedJsonSchemaValidator,
        },
      );

      // Set up cleanup handler BEFORE connecting - remove from cache when connection closes.
      // Only evict our own entry: a newer client may already sit under this key.
      client.onclose = () => {
        if (clientMap.get(key) === clientPromise) clientMap.delete(key);
        touchers.delete(clientPromise);
      };

      // Installed before connect() so the initialize handshake counts as in flight
      // and the timer starts when it finishes.
      if (idleTimeoutMs !== undefined) {
        idle.touch = closeWhenIdle(client, idleTimeoutMs).touch;
      }

      try {
        await client.connect(transport);
      } catch (err) {
        // A transport.start() failure (unlike a failed initialize handshake) leaves the transport unclosed.
        await transport.close?.().catch(() => {});
        throw err;
      }
      return client;
    })().catch((e) => {
      if (clientMap.get(key) === clientPromise) clientMap.delete(key);
      touchers.delete(clientPromise);
      throw e;
    });

    clientMap.set(key, clientPromise);
    touchers.set(clientPromise, () => idle.touch());

    return clientPromise;
  }

  // Create the function object with Symbol.asyncDispose
  const getOrCreateClient = Object.assign(getOrCreateClientImpl, {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      const closePromises: Promise<void>[] = [];
      for (const [_key, clientPromise] of clientMap) {
        closePromises.push(
          clientPromise.then((client) => client.close()).catch(() => {}),
        );
      }
      await Promise.all(closePromises);
      clientMap.clear();
      touchers.clear();
    },
  }) as (<T extends Transport>(
    createTransport: () => T | Promise<T>,
    key: string,
  ) => Promise<Client>) & {
    [Symbol.asyncDispose]: () => Promise<void>;
  };

  return getOrCreateClient;
}
