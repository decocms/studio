/**
 * What one channel connection may send to the ingestion routes in a minute
 * (`routes/channels-events.ts`). Every organization can make a token and run
 * a worker of its own, and each batch is stored as a workflow of up to 1 MB,
 * so both the requests and their bytes are counted.
 *
 * Counted per connection, after the token is checked: a new token, or the
 * other address of the same route, brings no second allowance. In memory,
 * per replica, like the other limiters in the API. Over it, 429 with
 * Retry-After: a worker keeps the batch and sends it again.
 */
import type { MiddlewareHandler } from "hono";
import { createFixedWindows } from "./fixed-windows";

export interface ChannelIngestLimits {
  /** Requests a minute, events and uploads together. */
  requests: number;
  /** Bytes a minute in their bodies. An uploaded file isn't one of them. */
  bytes: number;
}

/**
 * Far above a live channel (a request per message) and above a history
 * backfill, which sends one batch after the other.
 */
const CHANNEL_INGEST_LIMITS: ChannelIngestLimits = {
  requests: 300,
  bytes: 32 * 1024 * 1024,
};

export function createChannelIngestRateLimit(
  limits: ChannelIngestLimits = CHANNEL_INGEST_LIMITS,
  now: () => number = Date.now,
): MiddlewareHandler<{ Variables: { channelConnection: { id: string } } }> {
  const take = createFixedWindows(now);

  return async (c, next) => {
    const { id } = c.get("channelConnection");
    // Hono keeps the body it read, so the handler can read it again.
    const bytes = Buffer.byteLength(await c.req.text());
    const wait = Math.max(
      take(`requests:${id}`, limits.requests) ?? 0,
      take(`bytes:${id}`, limits.bytes, bytes) ?? 0,
    );
    if (wait > 0) {
      c.header("Retry-After", String(Math.ceil(wait / 1000)));
      return c.json({ error: "Too many requests" }, 429);
    }
    return next();
  };
}
