/**
 * What a native source that receives webhooks implements
 * (`ChannelProvider.verifyWebhook` and `handleWebhook`), and what it is
 * given. The route is `api/routes/channels-native-webhook.ts`.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  ChannelCredentialStorage,
  NativeCredential,
} from "@/storage/channel-credentials";
import type { ChannelsStorage } from "@/storage/channels";
import type { ChannelTarget } from "../provider";

/** One delivery as it arrived: the exact bytes, before anything is parsed. */
export interface WebhookDelivery {
  rawBody: string;
  headers: Headers;
}

/**
 * Whether the delivery is the source's own; when it is, the id the source
 * gives it (the same on each redelivery), or null when it gives none and
 * every delivery is taken in.
 *
 * `deliveryId` must come from content the signature covers (the signed
 * body, or a header the source signs with it): an unsigned id lets anyone
 * who replays a delivery give it a fresh id and have it taken in again.
 * `timestamp`, when the source signs one, is when the source sent it; the
 * route refuses a delivery more than {@link DELIVERY_TOLERANCE_MS} away
 * from now, either way, so an old signed delivery can't be replayed once
 * its id has been pruned.
 */
export type WebhookVerdict =
  | { ok: false }
  | { ok: true; deliveryId: string | null; timestamp?: Date };

/** How far a delivery's signed timestamp may be from now: 5 minutes. */
export const DELIVERY_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Whether a delivery's signed timestamp is close enough to `now`; true when
 * the source signs none. An invalid date is never fresh.
 */
export function isFreshDelivery(
  timestamp: Date | undefined,
  now: Date = new Date(),
): boolean {
  if (timestamp === undefined) return true;
  const sent = timestamp.getTime();
  return (
    Number.isFinite(sent) &&
    Math.abs(now.getTime() - sent) <= DELIVERY_TOLERANCE_MS
  );
}

/**
 * All `handleWebhook` may reach: whether Studio holds a conversation, and
 * the connection's credential (read, and rewritten when a token is
 * refreshed). No caller, no access control, no tools: it runs in the
 * `channelEvent` workflow, on a worker, for a delivery nobody signed in for.
 */
export interface NativeWebhookScope {
  storage: {
    channels: Pick<ChannelsStorage, "holdsConversation">;
    channelCredentials: Pick<
      ChannelCredentialStorage,
      "get" | "set" | "delete"
    >;
  };
}

/** What `handleWebhook` runs with: the connection's org is `target`'s. */
export interface NativeWebhookContext {
  ctx: NativeWebhookScope;
  target: ChannelTarget;
  credential: NativeCredential | null;
}

/**
 * Whether `received` is the hex HMAC-SHA256 of `message` under `secret`,
 * compared in constant time. Any case; nothing but hex.
 */
export function hmacSha256Matches(
  secret: string,
  message: string,
  received: string,
): boolean {
  if (!secret || !/^[0-9a-f]+$/i.test(received)) return false;
  const expected = createHmac("sha256", secret).update(message).digest("hex");
  const got = received.toLowerCase();
  return (
    got.length === expected.length &&
    timingSafeEqual(Buffer.from(got), Buffer.from(expected))
  );
}

/**
 * The key a delivery is remembered by: the source's id when it is a short
 * plain token, else its hash, so any id fits the column.
 */
export function deliveryKey(deliveryId: string): string {
  const id = deliveryId.trim();
  return /^[\w.:-]{1,128}$/.test(id)
    ? id
    : createHash("sha256").update(id).digest("hex");
}
