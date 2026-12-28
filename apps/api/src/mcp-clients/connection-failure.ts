/**
 * What a failed contact with a connection's MCP server says about that server.
 *
 * Two mechanisms react to failures, with different stakes:
 * - the in-memory circuit breaker (./circuit-breaker) fast-fails one replica
 *   for 30s and closes on the next success;
 * - the cross-replica store (./connection-circuit-store) flips the persisted
 *   connection status to "error", which every caller sees until a re-probe
 *   succeeds.
 *
 * Only a failure that stays the same however often it is retried (the endpoint
 * rejects our credentials or doesn't exist, the URL is invalid) may lead to the
 * persisted flip. Load-related failures — our own outbound backpressure, fetch
 * deadlines, aborts, network errors, 429 and 5xx — clear on their own, and a
 * busy but healthy connection must never be deactivated by them.
 */

import { recordFailure, releaseProbe } from "./circuit-breaker";
import {
  type ConnectionCircuitStore,
  getConnectionCircuitStore,
} from "./connection-circuit-store";
import { OutboundMcpConcurrencyError } from "./outbound/concurrency";

export type ConnectionFailureKind =
  /** Local outbound backpressure: the request never left this process. */
  | "backpressure"
  /** May clear on retry: timeouts, aborts, network errors, 429/5xx, anything unrecognized. */
  | "transient"
  /** Will fail the same way until someone fixes the connection. */
  | "persistent";

/** HTTP statuses that mean the endpoint or credentials are wrong, not busy. */
const PERSISTENT_HTTP_STATUSES = new Set([401, 403, 404, 405, 410]);

/** Config errors thrown before any request is made (see ./outbound/index.ts). */
const PERSISTENT_CONFIG_MESSAGES = [
  "Invalid URL",
  "connection missing URL",
  "STDIO connection missing parameters",
  "Unknown connection type",
];

/**
 * The HTTP status of an upstream response error, if the error carries one.
 * The MCP SDK's StreamableHTTPError and SseError put it in `code`; McpError
 * also uses `code`, but for JSON-RPC codes (negative), which the range excludes.
 */
function httpStatusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const { status, code } = error as { status?: unknown; code?: unknown };
  for (const value of [status, code]) {
    if (typeof value === "number" && value >= 100 && value <= 599) {
      return value;
    }
  }
  return null;
}

export function classifyConnectionFailure(
  error: unknown,
): ConnectionFailureKind {
  if (
    error instanceof OutboundMcpConcurrencyError ||
    (error as { name?: unknown } | null)?.name === "OutboundMcpConcurrencyError"
  ) {
    return "backpressure";
  }

  const status = httpStatusOf(error);
  if (status !== null) {
    return PERSISTENT_HTTP_STATUSES.has(status) ? "persistent" : "transient";
  }

  if ((error as { code?: unknown } | null)?.code === "ERR_INVALID_URL") {
    return "persistent";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (PERSISTENT_CONFIG_MESSAGES.some((m) => message.includes(m))) {
    return "persistent";
  }

  // Timeouts, deadline/caller aborts, DNS and socket errors, and errors we
  // don't recognize. When unsure, keep the connection.
  return "transient";
}

/**
 * Record a failed handshake with a connection's MCP server.
 *
 * - backpressure: touches nothing — it says nothing about the upstream. A
 *   half-open probe slot it may hold is given back.
 * - transient: feeds the in-memory circuit breaker only.
 * - persistent: also feeds the cross-replica window that can durably disable
 *   the connection; `shouldDisable` reports whether it crossed the threshold.
 */
export async function recordConnectionFailure(
  connectionId: string,
  error: unknown,
  store: ConnectionCircuitStore = getConnectionCircuitStore(),
): Promise<{ kind: ConnectionFailureKind; shouldDisable: boolean }> {
  const kind = classifyConnectionFailure(error);
  if (kind === "backpressure") {
    releaseProbe(connectionId);
    return { kind, shouldDisable: false };
  }
  recordFailure(connectionId);
  if (kind === "transient") return { kind, shouldDisable: false };
  const { shouldDisable } = await store.recordFailure(connectionId);
  return { kind, shouldDisable };
}
