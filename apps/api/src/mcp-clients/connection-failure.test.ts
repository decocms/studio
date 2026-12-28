import { beforeEach, describe, expect, it } from "bun:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CONNECTION_DISABLE_FAILURE_THRESHOLD } from "../core/constants";
import {
  _getCircuitForTest,
  assertCircuitClosed,
  CircuitOpenError,
  resetAll,
} from "./circuit-breaker";
import {
  type ConnectionCircuitStore,
  type FailureDecision,
  shouldDisableForRecord,
} from "./connection-circuit-store";
import {
  classifyConnectionFailure,
  recordConnectionFailure,
} from "./connection-failure";
import { OutboundMcpConcurrencyError } from "./outbound/concurrency";
import { withFetchDeadlines } from "./outbound/fetch-deadlines";

/**
 * Stands in for the NATS KV store (the one boundary) and applies the real
 * disable decision, with failures spaced 20s apart so any run of
 * CONNECTION_DISABLE_FAILURE_THRESHOLD failures is sustained past the window.
 */
class SpacedFailureStore implements ConnectionCircuitStore {
  private records = new Map<
    string,
    { count: number; firstFailureAt: number; lastFailureAt: number }
  >();
  private now = 0;

  async recordFailure(connectionId: string): Promise<FailureDecision> {
    this.now += 20_000;
    const prev = this.records.get(connectionId);
    const record = prev
      ? { ...prev, count: prev.count + 1, lastFailureAt: this.now }
      : { count: 1, firstFailureAt: this.now, lastFailureAt: this.now };
    this.records.set(connectionId, record);
    return {
      count: record.count,
      shouldDisable: shouldDisableForRecord(record),
    };
  }
  async recordSuccess(connectionId: string): Promise<void> {
    this.records.delete(connectionId);
  }
  teardown(): void {}
}

/** The error a real fetch-deadline abort produces. */
async function deadlineError(): Promise<unknown> {
  const hangingFetch = (_url: string | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      );
    });
  const fetch = withFetchDeadlines(hangingFetch, { requestTimeoutMs: 5 });
  return fetch("https://mcp.example.com/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).catch((err: unknown) => err);
}

const REPEATS = CONNECTION_DISABLE_FAILURE_THRESHOLD * 4;

async function failRepeatedly(error: unknown): Promise<boolean> {
  const store = new SpacedFailureStore();
  let disabled = false;
  for (let i = 0; i < REPEATS; i++) {
    const { shouldDisable } = await recordConnectionFailure(
      "conn_1",
      error,
      store,
    );
    disabled ||= shouldDisable;
  }
  return disabled;
}

describe("recordConnectionFailure", () => {
  beforeEach(() => resetAll());

  const transient: Array<[string, () => unknown | Promise<unknown>]> = [
    [
      "outbound concurrency error",
      () =>
        new OutboundMcpConcurrencyError(
          "Outbound MCP request queue wait exceeded 5000ms",
        ),
    ],
    ["fetch deadline", deadlineError],
    [
      "SDK request timeout",
      () => new McpError(ErrorCode.RequestTimeout, "Request timed out"),
    ],
    [
      "caller abort",
      () => new DOMException("The operation was aborted.", "AbortError"),
    ],
    [
      "network error",
      () =>
        Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
    ],
    [
      "DNS failure",
      () =>
        Object.assign(new Error("getaddrinfo ENOTFOUND mcp.example.com"), {
          code: "ENOTFOUND",
        }),
    ],
    [
      "upstream 503",
      () => new StreamableHTTPError(503, "Error POSTing to endpoint: busy"),
    ],
    [
      "upstream 500",
      () => new StreamableHTTPError(500, "Error POSTing to endpoint: oops"),
    ],
    [
      "upstream 429",
      () => new StreamableHTTPError(429, "Error POSTing to endpoint: slow"),
    ],
  ];

  for (const [name, makeError] of transient) {
    it(`never disables the connection on a repeated ${name}`, async () => {
      expect(await failRepeatedly(await makeError())).toBe(false);
    });
  }

  it("still disables on a repeated 403 from the upstream", async () => {
    const error = new StreamableHTTPError(
      403,
      "Server returned 403 after trying upscoping",
    );
    expect(await failRepeatedly(error)).toBe(true);
  });

  it("still disables on a repeated 404 on the MCP endpoint", async () => {
    const error = new StreamableHTTPError(
      404,
      "Error POSTing to endpoint: Not Found",
    );
    expect(await failRepeatedly(error)).toBe(true);
  });

  it("does not open the circuit breaker on outbound backpressure", async () => {
    const error = new OutboundMcpConcurrencyError("queue full");
    await failRepeatedly(error);
    expect(_getCircuitForTest("conn_1")).toBeUndefined();
    expect(() => assertCircuitClosed("conn_1")).not.toThrow();
  });

  it("still opens the circuit breaker on transient upstream failures", async () => {
    await failRepeatedly(new StreamableHTTPError(503, "busy"));
    expect(() => assertCircuitClosed("conn_1")).toThrow(CircuitOpenError);
  });

  it("gives back a half-open probe slot taken by a backpressured attempt", async () => {
    await failRepeatedly(new StreamableHTTPError(503, "busy"));
    const circuit = _getCircuitForTest("conn_1");
    if (!circuit) throw new Error("expected an open circuit");
    circuit.lastFailureTime = 0; // cooldown elapsed
    assertCircuitClosed("conn_1"); // this request takes the probe slot
    await recordConnectionFailure(
      "conn_1",
      new OutboundMcpConcurrencyError("queue full"),
      new SpacedFailureStore(),
    );
    expect(() => assertCircuitClosed("conn_1")).not.toThrow();
  });
});

describe("classifyConnectionFailure", () => {
  it("treats JSON-RPC error codes as non-HTTP", () => {
    expect(
      classifyConnectionFailure(
        new McpError(ErrorCode.InvalidRequest, "bad request"),
      ),
    ).toBe("transient");
  });

  it("treats an invalid connection URL as persistent", () => {
    let error: unknown;
    try {
      new URL("not a url");
    } catch (err) {
      error = err;
    }
    expect(classifyConnectionFailure(error)).toBe("persistent");
  });
});
