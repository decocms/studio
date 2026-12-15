/**
 * Deadlines for the fetches an outbound MCP transport makes.
 *
 * The SDK's request timeout (and an AbortSignal passed to `client.request`)
 * only rejects the pending promise and sends `notifications/cancelled`. The
 * HTTP transports never see that signal: every fetch they make carries only
 * the transport-wide signal, which aborts on `close()`. So a timed-out tool
 * call kept its fetch (and the SSE response body it may be streaming) open
 * until the upstream finished, and the POSTs the transport sends on its own
 * (notifications, answers to server pings) had no deadline at all.
 *
 * This wrapper bounds every POST:
 * - a JSON-RPC request is aborted when the client sends `notifications/cancelled`
 *   for its id (the SDK timeout and caller aborts both do), and after
 *   `requestTimeoutMs` as a backstop;
 * - any other POST (notification or response) is aborted after `messageTimeoutMs`.
 *
 * The standalone GET SSE stream is long-lived by design and gets no deadline;
 * it ends when the client closes (the transport-wide signal, kept here).
 */

import { MCP_TOOL_CALL_TIMEOUT_MS } from "@/core/constants";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Backstop for a request POST: the longest tool-call timeout plus margin. */
export const OUTBOUND_REQUEST_DEADLINE_MS = MCP_TOOL_CALL_TIMEOUT_MS + 30_000;

/** Deadline for notification and response POSTs, which the server answers with 202. */
export const OUTBOUND_MESSAGE_DEADLINE_MS = 30_000;

interface DeadlineOptions {
  requestTimeoutMs?: number;
  messageTimeoutMs?: number;
}

type JsonRpcSummary =
  | { kind: "request"; id: string | number }
  | { kind: "cancel"; requestId: string | number }
  | { kind: "other" };

function summarize(body: RequestInit["body"]): JsonRpcSummary {
  if (typeof body !== "string") return { kind: "other" };
  try {
    const msg = JSON.parse(body) as {
      method?: unknown;
      id?: unknown;
      params?: { requestId?: unknown };
    };
    const isId = (v: unknown): v is string | number =>
      typeof v === "string" || typeof v === "number";
    const requestId = msg.params?.requestId;
    if (msg.method === "notifications/cancelled" && isId(requestId)) {
      return { kind: "cancel", requestId };
    }
    if (typeof msg.method === "string" && isId(msg.id)) {
      return { kind: "request", id: msg.id };
    }
  } catch {
    // Not JSON-RPC; fall through to the message deadline.
  }
  return { kind: "other" };
}

/**
 * Wraps `fetchImpl` (one wrapper per transport: request ids are per client).
 */
export function withFetchDeadlines(
  fetchImpl: FetchLike,
  {
    requestTimeoutMs = OUTBOUND_REQUEST_DEADLINE_MS,
    messageTimeoutMs = OUTBOUND_MESSAGE_DEADLINE_MS,
  }: DeadlineOptions = {},
): FetchLike {
  const inFlight = new Map<string | number, AbortController>();

  return (url, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "POST") return fetchImpl(url, init);

    const summary = summarize(init.body);
    if (summary.kind === "cancel") {
      inFlight
        .get(summary.requestId)
        ?.abort(new Error("MCP request cancelled"));
      inFlight.delete(summary.requestId);
    }

    const controller = new AbortController();
    const timeoutMs =
      summary.kind === "request" ? requestTimeoutMs : messageTimeoutMs;
    const timer = setTimeout(() => {
      controller.abort(
        new Error(`Outbound MCP fetch exceeded its ${timeoutMs}ms deadline`),
      );
    }, timeoutMs);
    timer.unref?.();

    if (summary.kind === "request") {
      const id = summary.id;
      inFlight.set(id, controller);
      controller.signal.addEventListener("abort", () => {
        if (inFlight.get(id) === controller) inFlight.delete(id);
      });
    }
    // Drop the timer once nothing can still be read from this fetch.
    controller.signal.addEventListener("abort", () => clearTimeout(timer));

    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    return fetchImpl(url, { ...init, signal });
  };
}
