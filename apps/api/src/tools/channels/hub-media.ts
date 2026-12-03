/**
 * The files of hub messages, brought into Studio. The hub keeps a message's
 * file in its source's own storage (WhatsApp: the worker's R2 bucket
 * `whatsapp-indexer-media`, which Studio has no credentials for), but the
 * worker serves it at `GET /api/media/<conversation>/<message>` to the same
 * bearer Studio already holds for channel actions (CHANNELS_HUB_TOKEN).
 *
 * Each file is fetched from there and stored in the org's object storage
 * through the asset hoister (safe image/audio/video types only, SVG never),
 * so the attachment's `url` is a `/api/<org>/files/…` address behind the
 * session check, like any other chat attachment.
 */

import type { Kysely } from "kysely";
import { getBaseUrl } from "../../core/server-constants";
import { createBoundObjectStorage } from "../../object-storage/bound-object-storage";
import { createAssetHoister } from "../../object-storage/asset-hoister";
import { DevObjectStorage } from "../../object-storage/dev-object-storage";
import { getObjectStorageS3Service } from "../../object-storage/factory";
import { getSettings } from "../../settings";
import type { ChannelSourceSync } from "@/storage/channels";
import type { Database } from "@/storage/types";
import type { FetchMedia } from "./hub-forwarder";

/** Largest file taken per message; bigger ones stay without a URL. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 30_000;

/**
 * The fetcher for one connection's tick, or undefined when this Studio can't
 * do it (no hub token / worker URL for the source, or no org slug).
 */
export async function hubMediaFetcher(
  db: Kysely<Database>,
  connection: ChannelSourceSync,
): Promise<FetchMedia | undefined> {
  const { channelsHubToken, channelsWorkerUrls } = getSettings();
  const origin = channelsWorkerUrls?.[connection.source];
  if (!channelsHubToken || !origin) return undefined;
  const org = await db
    .selectFrom("organization")
    .select("slug")
    .where("id", "=", connection.organizationId)
    .executeTakeFirst();
  if (!org?.slug) return undefined;
  const baseUrl = getBaseUrl();
  const s3 = getObjectStorageS3Service();
  return makeMediaFetcher({
    origin,
    token: channelsHubToken,
    hoist: createAssetHoister({
      objectStorage: s3
        ? createBoundObjectStorage(s3, connection.organizationId)
        : new DevObjectStorage(connection.organizationId, baseUrl),
      baseUrl,
      orgSlug: org.slug,
      prefix: "channels-media",
      maxBytes: MEDIA_MAX_BYTES,
    }),
  });
}

export function makeMediaFetcher(deps: {
  origin: string;
  token: string;
  hoist: (value: string) => Promise<string | null | undefined>;
  fetchFn?: typeof fetch;
}): FetchMedia {
  const doFetch = deps.fetchFn ?? fetch;
  return async ({ conversation_id, message_id, mimetype, bytes }) => {
    // Only what the hoister stores; anything else would be fetched for nothing.
    if (!mimetype || !/^(image|audio|video)\//.test(mimetype)) return undefined;
    if (bytes !== undefined && bytes > MEDIA_MAX_BYTES) return undefined;
    const res = await doFetch(
      new URL(
        `/api/media/${encodeURIComponent(conversation_id)}/${encodeURIComponent(message_id)}`,
        deps.origin,
      ),
      {
        headers: { authorization: `Bearer ${deps.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
      },
    );
    // Expired or never stored: the message simply has no file.
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`media ${res.status} for ${message_id}`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length > MEDIA_MAX_BYTES) return undefined;
    // The worker's stored type wins; the hub's mimetype is the fallback.
    const type = (res.headers.get("content-type") ?? mimetype).split(";")[0]!;
    const url = await deps.hoist(
      `data:${type};base64,${Buffer.from(body).toString("base64")}`,
    );
    return url && !url.startsWith("data:") ? url : undefined;
  };
}
