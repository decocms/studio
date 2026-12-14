/**
 * What a native source that receives webhooks implements
 * (`ChannelProvider.verifyWebhook` and `handleWebhook`), and what it is
 * given. The route is `api/routes/channels-native-webhook.ts`.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { StudioContext } from "@/core/studio-context";
import type { NativeCredential } from "@/storage/channel-credentials";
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
 */
export type WebhookVerdict =
  | { ok: false }
  | { ok: true; deliveryId: string | null };

/** What `handleWebhook` runs with, the organization already bound on `ctx`. */
export interface NativeWebhookContext {
  ctx: StudioContext;
  target: ChannelTarget;
  credential: NativeCredential | null;
  headers: Headers;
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
