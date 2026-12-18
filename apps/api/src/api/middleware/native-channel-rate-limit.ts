/**
 * A rate limit on the public native channel routes, `/api/_channels/native/*`
 * (the webhook intake and deco.chat's reader callback). Anyone can call
 * them, and the webhook route looks up the connection and its credential
 * before the signature is checked. This runs before the StudioContext is
 * built, so a refused request costs no database work.
 *
 * Fixed one-minute windows, in memory, per replica, like the other limiters
 * in the API (`routes/apps.ts`, `routes/org-fs.ts`): one per client IP and
 * one per connection id in a webhook path. Over either, 429 with
 * Retry-After; deco.chat and Jira retry a 429.
 */
import type { Context, MiddlewareHandler } from "hono";

export interface NativeChannelLimits {
  /** Requests a minute to one connection's webhook. */
  perConnection: number;
  /**
   * Requests a minute from one IP. A source sends every connection's
   * deliveries from a few addresses, so this is the larger one.
   */
  perIp: number;
}

/** Well above one busy bot (10 a second) and one source's whole traffic. */
const NATIVE_CHANNEL_LIMITS: NativeChannelLimits = {
  perConnection: 600,
  perIp: 3000,
};

const WINDOW_MS = 60_000;
const MAX_TRACKED = 20_000;
/** `/api/_channels/native/:source/:connectionId/webhook` */
const WEBHOOK_PATH = /\/native\/[^/]+\/([^/]+)\/webhook\/?$/;

/**
 * The client's IP, read as Better Auth reads it (`auth/client-ip.ts`):
 * `cf-connecting-ip`, else an `x-forwarded-for` that holds one address.
 * Null when neither names the client: no per-IP limit then, rather than
 * one bucket for everyone behind the same proxy.
 */
function clientIp(c: Context): string | null {
  const cf = c.req.header("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const forwarded = c.req.header("x-forwarded-for")?.trim();
  return forwarded && !forwarded.includes(",") ? forwarded : null;
}

export function createNativeChannelRateLimit(
  limits: NativeChannelLimits = NATIVE_CHANNEL_LIMITS,
  now: () => number = Date.now,
): MiddlewareHandler {
  const windows = new Map<string, { start: number; n: number }>();

  /** Counts the request; the ms until the window resets when over `max`. */
  const take = (key: string, max: number, at: number): number | null => {
    const w = windows.get(key);
    if (!w || at - w.start >= WINDOW_MS) {
      if (windows.size >= MAX_TRACKED) {
        for (const [k, v] of windows) {
          if (at - v.start >= WINDOW_MS) windows.delete(k);
        }
        if (windows.size >= MAX_TRACKED) windows.clear();
      }
      windows.set(key, { start: at, n: 1 });
      return null;
    }
    w.n++;
    return w.n <= max ? null : w.start + WINDOW_MS - at;
  };

  return async (c, next) => {
    const at = now();
    const connectionId = WEBHOOK_PATH.exec(c.req.path)?.[1];
    const ip = clientIp(c);
    const waits = [
      ip ? take(`ip:${ip}`, limits.perIp, at) : null,
      connectionId
        ? take(`connection:${connectionId}`, limits.perConnection, at)
        : null,
    ].filter((w): w is number => w !== null);
    if (waits.length > 0) {
      c.header(
        "Retry-After",
        String(Math.max(1, Math.ceil(Math.max(...waits) / 1000))),
      );
      return c.json({ error: "Too many requests" }, 429);
    }
    return next();
  };
}
