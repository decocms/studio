/**
 * People's pictures, kept in the org's filesystem: volume `home`, at
 * `channels/avatars/<channel>/<person id>`. The channel, not the connection:
 * one person seen through two accounts of a channel is one file. The path is
 * stable and the file is overwritten when the picture changes.
 *
 * Where a picture comes from:
 * - WhatsApp: its worker keeps them and serves `GET /api/avatar/<person id>`
 *   to the bearer Studio already holds (CHANNELS_HUB_TOKEN).
 * - The others: the hub's `channels.persons.photo_url`, a public CDN address
 *   (or `wa:<id>` when the person's best picture is their WhatsApp one).
 *
 * Nothing says when a picture changed, so each person is looked at again
 * once a day and the file is rewritten only when its bytes differ. What is
 * known about a person's picture lives in `channels.people.raw.avatar`.
 */

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import type { Pool } from "pg";
import { getBaseUrl } from "@/core/server-constants";
import { OrgFs } from "@/file-storage/org-fs";
import { sniffAvatarType } from "@/file-storage/user-fs";
import {
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
} from "@/mcp-clients/url-security";
import { createBoundObjectStorage } from "@/object-storage/bound-object-storage";
import { DevObjectStorage } from "@/object-storage/dev-object-storage";
import { getObjectStorageS3Service } from "@/object-storage/factory";
import { getSettings } from "@/settings";
import {
  type ChannelAvatarState,
  type ChannelSourceSync,
  ChannelsStorage,
} from "@/storage/channels";
import { OrgFsEntryStorage } from "@/storage/org-fs";
import type { Database } from "@/storage/types";

export const AVATAR_VOLUME = "home";
const AVATAR_ACTOR = "system:channels-avatars";

/** Largest picture kept; a bigger one counts as no picture. */
export const AVATAR_MAX_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 8_000;
/** People looked at per connection per tick, and how many at once. */
const AVATARS_PER_TICK = 20;
const PARALLEL = 5;
const RECHECK_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;

/** Longest encoded id kept readable; past it the segment is a hash. */
const MAX_SEGMENT = 200;

/**
 * `channels/avatars/<source>/<id>` for a person's id at the source, or null
 * when either can't name a file. The id is one path segment: every byte
 * outside `[A-Za-z0-9_.-]` becomes `~XX` (not `%XX`, which the org
 * filesystem decodes back into slashes), and a leading dot is escaped so no
 * id is `.`, `..` or a hidden file. Reversible with `channelAvatarPersonId`,
 * except ids too long for a segment, which become `~h<sha256>`.
 */
export function channelAvatarPath(
  source: string,
  personExternalId: string,
): string | null {
  if (!/^[a-z0-9_-]{1,64}$/.test(source) || personExternalId === "") {
    return null;
  }
  let segment = "";
  for (const byte of new TextEncoder().encode(personExternalId)) {
    const char = String.fromCharCode(byte);
    segment +=
      /[A-Za-z0-9_-]/.test(char) || (char === "." && segment !== "")
        ? char
        : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (segment.length > MAX_SEGMENT) {
    segment = `~h${createHash("sha256").update(personExternalId).digest("hex")}`;
  }
  return `channels/avatars/${source}/${segment}`;
}

/** The id a path segment was made from; null for a hashed or foreign one. */
export function channelAvatarPersonId(segment: string): string | null {
  if (!/^(?:[A-Za-z0-9_.-]|~[0-9A-F]{2})+$/.test(segment)) return null;
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "~") {
      bytes.push(Number.parseInt(segment.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(segment.charCodeAt(i));
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(bytes),
    );
  } catch {
    return null;
  }
}

export interface AvatarPhoto {
  bytes: Uint8Array;
  mime: string;
}

/**
 * A person's picture as the source has it now. Null: they have none (or one
 * Studio won't keep). Throws when the answer isn't known, to ask again later.
 */
type FetchAvatar = (
  source: string,
  personExternalId: string,
  photoUrl: string | null,
) => Promise<AvatarPhoto | null>;

/** The response's bytes, or null past `AVATAR_MAX_BYTES`. */
async function readCapped(res: Response): Promise<Uint8Array | null> {
  if (Number(res.headers.get("content-length")) > AVATAR_MAX_BYTES) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > AVATAR_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

export function makeAvatarFetcher(deps: {
  token: string | undefined;
  workerUrls: Record<string, string> | undefined;
  fetchFn?: typeof fetch;
  /** Why a URL may not be fetched, or null (`guardAgainstPrivateUrl`). */
  guard?: (url: string) => Promise<string | null>;
}): FetchAvatar {
  const doFetch = deps.fetchFn ?? fetch;
  const noRedirect = createNoRedirectFetch(doFetch);
  const guard = deps.guard ?? guardAgainstPrivateUrl;
  return async (source, personExternalId, photoUrl) => {
    const whatsappId = photoUrl?.startsWith("wa:")
      ? photoUrl.slice(3)
      : source === "whatsapp"
        ? personExternalId
        : null;
    let res: Response;
    if (whatsappId) {
      const origin = deps.workerUrls?.whatsapp;
      if (!deps.token || !origin) {
        throw new Error("no WhatsApp worker configured for avatars");
      }
      res = await doFetch(
        new URL(`/api/avatar/${encodeURIComponent(whatsappId)}`, origin),
        {
          headers: { authorization: `Bearer ${deps.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
      );
    } else {
      if (!photoUrl || !URL.canParse(photoUrl)) return null;
      if (new URL(photoUrl).protocol !== "https:") return null;
      if (await guard(photoUrl)) return null;
      res = await noRedirect(photoUrl, {
        headers: { accept: "image/*" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    }
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`avatar ${res.status}`);
    }
    if (!(res.headers.get("content-type") ?? "").startsWith("image/")) {
      await res.body?.cancel();
      return null;
    }
    const bytes = await readCapped(res);
    // The bytes decide the type: raster only, never SVG.
    const type = bytes ? sniffAvatarType(bytes) : null;
    return bytes && type ? { bytes, mime: type.mime } : null;
  };
}

/** The org's `home` volume, as far as avatars use it. */
interface AvatarFiles {
  contentHash(path: string): Promise<string | null>;
  write(path: string, photo: AvatarPhoto): Promise<void>;
  delete(path: string): Promise<void>;
}

interface AvatarSyncResult {
  checked: number;
  stored: number;
  removed: number;
  failed: number;
  /** The first failure, for the log. */
  error?: string;
}

/**
 * One connection's avatar pass: up to `limit` people that are due, each
 * fetched once. A failure is counted and that person is asked again in an
 * hour; nothing here throws for one person.
 */
export async function syncAvatars(
  deps: {
    storage: Pick<ChannelsStorage, "listAvatarsDue" | "recordAvatar">;
    /** `photo_url` by person id, for sources whose pictures the hub lists. */
    photoUrls: (source: string, ids: string[]) => Promise<Map<string, string>>;
    fetchAvatar: FetchAvatar;
    files: AvatarFiles;
    now?: () => number;
  },
  connection: Pick<ChannelSourceSync, "id" | "source">,
  opts: { limit?: number; deadline?: number } = {},
): Promise<AvatarSyncResult> {
  const now = deps.now ?? Date.now;
  const result: AvatarSyncResult = {
    checked: 0,
    stored: 0,
    removed: 0,
    failed: 0,
  };
  const due = await deps.storage.listAvatarsDue(
    connection.id,
    opts.limit ?? AVATARS_PER_TICK,
    new Date(now()),
  );
  if (due.length === 0) return result;
  const urls =
    connection.source === "whatsapp"
      ? new Map<string, string>()
      : await deps.photoUrls(
          connection.source,
          due.map((p) => p.externalId),
        );
  const one = async (person: (typeof due)[number]) => {
    const path = channelAvatarPath(connection.source, person.externalId);
    const next = (ms: number) => new Date(now() + ms).toISOString();
    let state: ChannelAvatarState = { next_check_at: next(RECHECK_MS) };
    try {
      const photo = path
        ? await deps.fetchAvatar(
            connection.source,
            person.externalId,
            urls.get(person.externalId) ?? null,
          )
        : null;
      if (path && photo) {
        const hash = createHash("sha256").update(photo.bytes).digest("hex");
        if ((await deps.files.contentHash(path)) !== hash) {
          await deps.files.write(path, photo);
          result.stored++;
        }
        state.path = path;
      } else if (person.avatar?.path) {
        await deps.files.delete(person.avatar.path);
        result.removed++;
      }
    } catch (err) {
      result.failed++;
      result.error ??= err instanceof Error ? err.message : String(err);
      state = { ...person.avatar, next_check_at: next(RETRY_MS) };
    }
    result.checked++;
    await deps.storage.recordAvatar(connection.id, person.externalId, state);
  };
  for (let i = 0; i < due.length; i += PARALLEL) {
    if (opts.deadline !== undefined && now() > opts.deadline) break;
    await Promise.all(due.slice(i, i + PARALLEL).map(one));
  }
  return result;
}

/** Sources whose `photo_url` read failed, and until when not to ask again. */
const photoUrlsDown = new Map<string, number>();

/**
 * `channels.persons.photo_url` for people of `source`. The hub login may lack
 * the grant (or the column): that source then goes without pictures for an
 * hour instead of failing every tick.
 */
async function readHubPhotoUrls(
  hub: Pool,
  source: string,
  ids: string[],
): Promise<Map<string, string>> {
  try {
    const { rows } = await hub.query<{ external_id: string; url: string }>(
      `SELECT p.external_id, ps.photo_url AS url
        FROM channels.people p JOIN channels.persons ps ON ps.id = p.person_id
        WHERE p.source = $1 AND p.external_id = ANY($2::text[])
          AND ps.photo_url IS NOT NULL`,
      [source, ids],
    );
    return new Map(rows.map((r) => [r.external_id, r.url]));
  } catch (err) {
    photoUrlsDown.set(source, Date.now() + RETRY_MS);
    throw err;
  }
}

function avatarFiles(db: Kysely<Database>, organizationId: string) {
  const s3 = getObjectStorageS3Service();
  const fs = new OrgFs(
    s3
      ? createBoundObjectStorage(s3, organizationId)
      : new DevObjectStorage(organizationId, getBaseUrl()),
    new OrgFsEntryStorage(db),
    organizationId,
  );
  return {
    contentHash: async (path) =>
      (await fs.stat(AVATAR_VOLUME, path))?.contentHash ?? null,
    // Counted against the org's `home` quota, like any file there.
    write: async (path, photo) => {
      await fs.write(AVATAR_VOLUME, path, photo.bytes, {
        actor: AVATAR_ACTOR,
        contentType: photo.mime,
      });
    },
    delete: (path) => fs.delete(AVATAR_VOLUME, path, { actor: AVATAR_ACTOR }),
  } satisfies AvatarFiles;
}

/**
 * The avatar pass of one connection's tick. Never throws: pictures must not
 * hold back the copy of messages. A WhatsApp connection is skipped while this
 * Studio has no worker to ask (CHANNELS_HUB_TOKEN, CHANNELS_WORKER_URLS).
 */
export async function syncConnectionAvatars(
  db: Kysely<Database>,
  hub: Pool,
  connection: ChannelSourceSync,
  deadline: number,
): Promise<void> {
  const { channelsHubToken, channelsWorkerUrls } = getSettings();
  if (
    connection.source === "whatsapp" &&
    !(channelsHubToken && channelsWorkerUrls?.whatsapp)
  ) {
    return;
  }
  if (Date.now() > deadline) return;
  if ((photoUrlsDown.get(connection.source) ?? 0) > Date.now()) return;
  try {
    const result = await syncAvatars(
      {
        storage: new ChannelsStorage(db),
        photoUrls: (source, ids) => readHubPhotoUrls(hub, source, ids),
        fetchAvatar: makeAvatarFetcher({
          token: channelsHubToken,
          workerUrls: channelsWorkerUrls,
        }),
        files: avatarFiles(db, connection.organizationId),
      },
      connection,
      { deadline },
    );
    if (result.failed) {
      console.warn(
        `[channels-forwarder] avatars of connection ${connection.id}: ${result.failed} of ${result.checked} failed: ${result.error}`,
      );
    }
  } catch (err) {
    console.warn(
      `[channels-forwarder] avatars of connection ${connection.id} skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
