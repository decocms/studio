import { afterEach, describe, expect, it, mock } from "bun:test";
import { sleep } from "@decocms/shared/std";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { getSettings, setGlobalSettings } from "../settings";
import {
  fetchWithCache,
  type McpListCache,
  type McpListType,
} from "./mcp-list-cache";
import {
  invalidateConnectionCaches,
  startMcpCacheInvalidation,
  teardownMcpCacheInvalidation,
} from "./mcp-cache-invalidation";
import { getMcpReadCache } from "./mcp-read-cache";

const makeTool = (name: string): Tool => ({
  name,
  description: `Tool ${name}`,
  inputSchema: { type: "object", properties: {} },
});

function createMockSubscription(messages: { data: Uint8Array }[] = []) {
  let unsubscribed = false;
  return {
    unsubscribe() {
      unsubscribed = true;
    },
    async *[Symbol.asyncIterator]() {
      for (const message of messages) {
        if (unsubscribed) return;
        yield message;
      }
    },
  };
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function createMockNats(subscription = createMockSubscription()) {
  const published: { subject: string; data: Uint8Array }[] = [];
  return {
    connection: {
      subscribe: mock(() => subscription),
      publish(subject: string, data: Uint8Array) {
        published.push({ subject, data });
      },
    } as never,
    published,
  };
}

/** Minimal Map-based McpListCache for testing. */
class TestMcpListCache implements McpListCache {
  private readonly cache = new Map<string, unknown[]>();
  async get(type: McpListType, connectionId: string) {
    return this.cache.get(`${type}.${connectionId}`) ?? null;
  }
  async set(type: McpListType, connectionId: string, data: unknown[]) {
    this.cache.set(`${type}.${connectionId}`, data);
  }
  async invalidate(connectionId: string) {
    for (const type of ["tools", "resources", "prompts"] as McpListType[]) {
      this.cache.delete(`${type}.${connectionId}`);
    }
  }
  teardown() {}
}

afterEach(() => teardownMcpCacheInvalidation());

describe("invalidateConnectionCaches", () => {
  it("also lifts the list-revalidation throttle, not just the read cache", async () => {
    const conn = "conn_invalidated_via_cache_bus";
    const cache = new TestMcpListCache();
    await cache.set("tools", conn, [makeTool("stale")]);

    let callCount = 0;
    const fetchLive = async () => {
      callCount++;
      return [makeTool("fresh")];
    };

    await fetchWithCache("tools", conn, fetchLive, cache, undefined, 10_000);
    await new Promise((r) => setTimeout(r, 5));
    expect(callCount).toBe(1);

    // No NATS connection registered here — exercises the local-eviction path.
    invalidateConnectionCaches(conn);

    await fetchWithCache("tools", conn, fetchLive, cache, undefined, 10_000);
    await new Promise((r) => setTimeout(r, 5));
    expect(callCount).toBe(2);
  });

  it("publishes optional readAlias on the shared NATS subject", () => {
    const { connection, published } = createMockNats();
    startMcpCacheInvalidation(() => connection);

    invalidateConnectionCaches("conn_writer_pub", "alias_hash_1");

    expect(published).toHaveLength(1);
    expect(published[0]?.subject).toBe("studio.mcp-cache.invalidate");
    const body = JSON.parse(new TextDecoder().decode(published[0]?.data));
    expect(body.connectionId).toBe("conn_writer_pub");
    expect(body.readAlias).toBe("alias_hash_1");
    expect(typeof body.originId).toBe("string");
  });

  it("evicts sibling cached reads on a remote NATS readAlias broadcast while preserving other aliases", async () => {
    const original = getSettings();
    setGlobalSettings({ ...original, mcpCacheEnabled: true });
    const readerConn = "conn_nats_reader";
    const otherConn = "conn_nats_other";
    try {
      const readCache = getMcpReadCache()!;
      const sharedAlias = "alias_shared_nats";
      const otherAlias = "alias_other_nats";
      let current = "21 days";
      const read = (connectionId: string, readAlias: string) =>
        readCache.fetch({
          type: "tools/call",
          connectionId,
          readAlias,
          scope: { kind: "org" },
          params: { name: "get_policy" },
          fetchLive: async () => current,
        });

      expect(await read(readerConn, sharedAlias)).toBe("21 days");
      expect(await read(otherConn, otherAlias)).toBe("21 days");
      current = "31 days";

      const subscription = createMockSubscription([
        {
          data: encode({
            connectionId: "conn_nats_writer",
            originId: "remote-pod",
            readAlias: sharedAlias,
          }),
        },
      ]);
      const { connection } = createMockNats(subscription);
      startMcpCacheInvalidation(() => connection);
      await sleep(10);

      expect(await read(readerConn, sharedAlias)).toBe("31 days");
      expect(await read(otherConn, otherAlias)).toBe("21 days");
    } finally {
      invalidateConnectionCaches(readerConn);
      invalidateConnectionCaches(otherConn);
      setGlobalSettings(original);
    }
  });

  it("ignores own broadcasts, handles legacy payloads without readAlias, and survives malformed messages", async () => {
    const original = getSettings();
    setGlobalSettings({ ...original, mcpCacheEnabled: true });
    const legacyConn = "conn_nats_legacy";
    const ownConn = "conn_nats_own";
    try {
      const readCache = getMcpReadCache()!;
      // Learn this pod's real originId from a published message.
      const probe = createMockNats();
      startMcpCacheInvalidation(() => probe.connection);
      invalidateConnectionCaches("conn_probe", "alias_probe");
      const ownOriginId = JSON.parse(
        new TextDecoder().decode(probe.published[0]?.data),
      ).originId as string;
      teardownMcpCacheInvalidation();

      let current = "21 days";
      const read = (connectionId: string, readAlias: string) =>
        readCache.fetch({
          type: "tools/call",
          connectionId,
          readAlias,
          scope: { kind: "org" },
          params: { name: "get_policy" },
          fetchLive: async () => current,
        });

      expect(await read(ownConn, "alias_own")).toBe("21 days");
      expect(await read(legacyConn, "alias_legacy")).toBe("21 days");
      current = "31 days";

      const subscription = createMockSubscription([
        { data: new TextEncoder().encode("not json") },
        { data: encode({ connectionId: 123, originId: "remote-pod" }) },
        {
          data: encode({
            connectionId: ownConn,
            originId: ownOriginId,
            readAlias: "alias_own",
          }),
        },
        {
          data: encode({
            connectionId: legacyConn,
            originId: "remote-pod",
            readAlias: 999,
          }),
        },
      ]);
      const { connection } = createMockNats(subscription);
      startMcpCacheInvalidation(() => connection);
      await sleep(10);

      // Own broadcast was ignored; legacy/non-string readAlias still evicted legacyConn by connectionId.
      expect(await read(ownConn, "alias_own")).toBe("21 days");
      expect(await read(legacyConn, "alias_legacy")).toBe("31 days");
    } finally {
      invalidateConnectionCaches(legacyConn);
      invalidateConnectionCaches(ownConn);
      setGlobalSettings(original);
    }
  });
});
