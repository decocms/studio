/**
 * What a native source that receives webhooks implements
 * (`ChannelProvider.verifyWebhook` and `handleWebhook`), and what it is
 * given. The route is `api/routes/channels-native-webhook.ts`.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { OAuthGrantStore } from "@/oauth/token-refresh";
import type { ChannelsStorage } from "@/storage/channels";
import type { CredentialStorage } from "@/storage/credentials";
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
 * What a provider does with its connection's credentials: read the one for a
 * purpose, and get a valid token of an OAuth one (`oauth/token-refresh.ts`).
 */
export type NativeCredentials = Pick<
  CredentialStorage,
  "read" | keyof OAuthGrantStore
>;

/**
 * All `handleWebhook` (and a provider's policy hooks) may reach: whether
 * Studio holds a conversation, the connection's account and policy as
 * stored, and its credentials. No caller, no access control, no tools: it
 * runs in the `channelEvent` workflow, on a worker, for a delivery nobody
 * signed in for.
 */
export interface NativeWebhookScope {
  storage: {
    channels: Pick<ChannelsStorage, "holdsConversation" | "connectionPolicy">;
    credentials: NativeCredentials;
  };
}

/**
 * The storage a provider gets for one connection (`NativeWebhookScope`): a
 * call about any other org or connection throws.
 */
export function webhookScope(
  { channels, credentials }: NativeWebhookScope["storage"],
  target: ChannelTarget,
): NativeWebhookScope {
  const own = (organizationId: string, connectionId: string) => {
    if (
      organizationId !== target.organizationId ||
      connectionId !== target.connectionId
    ) {
      throw new Error("Outside the delivery's connection");
    }
  };
  // The grant functions take a credential's id alone: only one `read` gave.
  const ids = new Set<string>();
  const ownCredential = (id: string) => {
    if (!ids.has(id)) throw new Error("Outside the delivery's connection");
  };
  return {
    storage: {
      channels: {
        holdsConversation: (organizationId, conversation, viewer) => {
          own(organizationId, conversation.connectionId);
          return channels.holdsConversation(
            organizationId,
            conversation,
            viewer,
          );
        },
        connectionPolicy: (connectionId) => {
          own(target.organizationId, connectionId);
          return channels.connectionPolicy(connectionId);
        },
      },
      credentials: {
        table: credentials.table,
        isExpired: credentials.isExpired,
        read: async (use) => {
          own(use.organizationId, use.connectionId);
          const credential = await credentials.read(use);
          if (credential) ids.add(credential.id);
          return credential;
        },
        get: async (id) => {
          ownCredential(id);
          return credentials.get(id);
        },
        replaceIfUnchanged: async (grant, data) => {
          ownCredential(grant.connectionId);
          return credentials.replaceIfUnchanged(grant, data);
        },
        deleteIfUnchanged: async (grant) => {
          ownCredential(grant.connectionId);
          return credentials.deleteIfUnchanged(grant);
        },
      },
    },
  };
}

/** Thrown by `handleWebhook` when the source can't be read now: the delivery
 *  is mapped again in minutes, `retryAfterMs` from now at the earliest. */
export class SourceUnavailableError extends Error {
  constructor(
    readonly retryAfterMs: number,
    cause: unknown,
  ) {
    super("The source can't be read now", { cause });
  }
}

/** What `handleWebhook` runs with: the connection's org is `target`'s. */
export interface NativeWebhookContext {
  ctx: NativeWebhookScope;
  target: ChannelTarget;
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
