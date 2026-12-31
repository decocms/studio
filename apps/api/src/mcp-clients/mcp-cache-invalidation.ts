/**
 * Cross-replica invalidation for the per-pod MCP caches.
 *
 * The read-content cache (mcp-read-cache) and tool-result cache
 * (mcp-result-cache) are in-memory per-pod singletons, so evicting them locally
 * only clears the pod that handled the mutation — every other replica keeps
 * serving stale (possibly now-unauthorized) responses until TTL. On a
 * connection change we therefore evict locally AND broadcast over NATS so the
 * other replicas drop their copies near-instantly. TTL is the worst-case floor:
 * if NATS is mid-hiccup and a broadcast is lost, each replica still expires the
 * entry within its TTL.
 *
 * (The tool/resource/prompt *list* cache is NATS JetStream KV — already
 * cross-pod — so it is invalidated directly by its callers, not here.)
 */

import type { NatsConnection, Subscription } from "@nats-io/nats-core";
import { getMcpReadCache } from "./mcp-read-cache";
import { clearRevalidationState } from "./mcp-list-cache";
import { invalidateAggregates } from "./virtual-mcp/aggregate-cache";

const INVALIDATE_SUBJECT = "studio.mcp-cache.invalidate";

const originId = crypto.randomUUID();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let getConnection: (() => NatsConnection | null) | undefined;
let sub: Subscription | null = null;

/**
 * Drop this connection's per-pod cached read results (content + tool calls)
 * and its list-revalidation throttle bookkeeping.
 *
 * The throttle map has no TTL, so a replica that never handles the delete
 * request itself would otherwise keep that connection's entry forever —
 * this broadcast is the only signal every OTHER pod gets that the connection
 * is gone.
 */
function evictLocal(connectionId: string, readAlias?: string): void {
  getMcpReadCache()?.invalidate(connectionId, readAlias);
  clearRevalidationState(connectionId);
  // Also drop any cached Virtual MCP aggregate this connection fed — whether as
  // a child (its tools changed) or as the agent itself (its selected_tools
  // changed). Without this, an edit would not show up until the aggregate TTL.
  invalidateAggregates(connectionId);
}

/**
 * Evict this connection's per-pod caches on every replica: locally now, and on
 * the others via a NATS broadcast. Falls back to local-only (covered by TTL)
 * when NATS is unavailable — e.g. single-pod local mode.
 */
export function invalidateConnectionCaches(
  connectionId: string,
  readAlias?: string,
): void {
  evictLocal(connectionId, readAlias);
  const nc = getConnection?.();
  if (!nc) return; // NATS not ready — local eviction only, TTL covers the rest
  try {
    nc.publish(
      INVALIDATE_SUBJECT,
      encoder.encode(JSON.stringify({ connectionId, originId, readAlias })),
    );
  } catch (err) {
    console.warn("[McpCacheInvalidation] publish failed (non-critical):", err);
  }
}

/**
 * Subscribe to cross-replica invalidations. Idempotent; call once after NATS is
 * ready (re-attempted on each NATS-ready callback).
 */
export function startMcpCacheInvalidation(
  getConn: () => NatsConnection | null,
): void {
  getConnection = getConn;
  if (sub) return;
  const nc = getConn();
  if (!nc) return; // retried on the next NATS-ready callback
  sub = nc.subscribe(INVALIDATE_SUBJECT);
  (async () => {
    for await (const msg of sub!) {
      try {
        const parsed = JSON.parse(decoder.decode(msg.data)) as {
          connectionId?: unknown;
          originId?: unknown;
          readAlias?: unknown;
        };
        if (typeof parsed.connectionId !== "string") continue;
        if (parsed.originId === originId) continue; // our own broadcast
        evictLocal(
          parsed.connectionId,
          typeof parsed.readAlias === "string" ? parsed.readAlias : undefined,
        );
      } catch {
        // Ignore malformed messages
      }
    }
  })().catch(console.error);
}

export function teardownMcpCacheInvalidation(): void {
  sub?.unsubscribe();
  sub = null;
  getConnection = undefined;
}
