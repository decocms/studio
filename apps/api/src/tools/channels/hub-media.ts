/**
 * The files of hub messages, brought into Studio. The hub keeps a message's
 * file in its source's own storage (WhatsApp: the worker's R2 bucket
 * `whatsapp-indexer-media`, which Studio has no credentials for), but the
 * worker serves it at `GET /api/media/<conversation>/<message>` to the same
 * bearer Studio already holds for channel actions (CHANNELS_HUB_TOKEN).
 *
 * Each file is fetched from there and written to the org's filesystem, volume
 * `home`, at `channels/media/<channel>/<conversation>/<message>/<file name>`,
 * where agents read it like any other file of the org and the browser loads
 * it through the filesystem's read route. The path is the same every time, so
 * a message forwarded again finds its file there and fetches nothing.
 *
 * Only messages of the last `MEDIA_MAX_AGE_MS` get their files copied; an
 * older one keeps a note of where the source has it (`media.status =
 * at_source`), for a fetch on demand that is not built yet. A tick copies a
 * bounded number of files; what it leaves behind is `pending` and a later
 * tick takes it up, so files never hold back the copy of messages.
 */

import type { Kysely } from "kysely";
import { getBaseUrl } from "@/core/server-constants";
import { OrgFs, OrgFsQuotaError } from "@/file-storage/org-fs";
import { createBoundObjectStorage } from "@/object-storage/bound-object-storage";
import { DevObjectStorage } from "@/object-storage/dev-object-storage";
import { getObjectStorageS3Service } from "@/object-storage/factory";
import { detectContentType } from "@/object-storage/key-utils";
import { getSettings } from "@/settings";
import {
  type ChannelAttachment,
  type ChannelSourceSync,
  ChannelsStorage,
} from "@/storage/channels";
import { OrgFsEntryStorage } from "@/storage/org-fs";
import type { Database } from "@/storage/types";
import { channelPathSegment, channelSourceSegment } from "./channel-fs-path";
import {
  attachmentFile,
  type HubMessage,
  hubAttachments,
  type MediaPass,
} from "./hub-forwarder";

export const MEDIA_VOLUME = "home";
const MEDIA_ACTOR = "system:channels-media";

/** Largest file copied; a bigger one stays at the source. */
const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 30_000;
/** Messages older than this keep their files at the source. */
export const MEDIA_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Files fetched per connection per tick, and how many at once. */
const MEDIA_PER_TICK = 20;
const MEDIA_PARALLEL = 4;
/** Failed fetches before a pending file is left at the source. */
const MEDIA_MAX_TRIES = 5;
/** How long an org whose `home` is full is left alone. */
const QUOTA_RETRY_MS = 60 * 60 * 1000;

/** The extension a file of each type gets, when its name doesn't carry one. */
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

/**
 * Types the filesystem's read route may serve for a file a stranger sent: it
 * tells the type from the extension, and none of these runs script on our
 * origin. HTML, SVG, XML and JavaScript are not here.
 */
const servedInert = (fileName: string) => {
  const type = detectContentType(fileName);
  return (
    /^(audio|video)\//.test(type) ||
    [
      "application/octet-stream",
      "application/pdf",
      "image/avif",
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
      "text/csv",
      "text/plain",
    ].includes(type)
  );
};

/** Longest original name kept; a longer one is named by its position. */
const MAX_NAME_BYTES = 60;

/**
 * The file name of each attachment of one message, by position: the name the
 * source gave it when that is safe to serve, else `<position>.<extension of
 * its type>` (`.bin` for a type with none). A name whose extension would be
 * served as a page or a script gets `.bin` after it, and a name already taken
 * in the message gets its position in front.
 */
export function mediaFileNames(
  files: { name?: string; type?: string }[],
): string[] {
  const taken = new Set<string>();
  return files.map((file, index) => {
    const type = file.type?.split(";")[0]?.trim().toLowerCase() ?? "";
    const ext = EXTENSIONS[type] ?? "bin";
    const original = file.name?.split(/[\\/]/).pop()?.trim() ?? "";
    let name = `${index}.${ext}`;
    if (original && new TextEncoder().encode(original).length <= MAX_NAME_BYTES)
      name = !servedInert(original)
        ? `${original}.bin`
        : EXTENSIONS[type] &&
            detectContentType(original) === "application/octet-stream"
          ? `${original}.${ext}`
          : original;
    const encoded = channelPathSegment(name);
    // The served type is told from the stored name, so that is what must be safe.
    const segment =
      encoded && servedInert(encoded) ? encoded : `${index}.${ext}`;
    const unique = taken.has(segment) ? `${index}-${segment}` : segment;
    taken.add(unique);
    return unique;
  });
}

/** The folder of one message's files in the org's `home` volume, or null. */
export function channelMediaDir(
  source: string,
  conversationId: string,
  messageId: string,
): string | null {
  const channel = channelSourceSegment(source);
  const conversation = channelPathSegment(conversationId);
  const message = channelPathSegment(messageId);
  return channel && conversation && message
    ? `channels/media/${channel}/${conversation}/${message}`
    : null;
}

/**
 * Whether a message's file is copied by the forwarder or left at the source:
 * only files of messages from the last `MEDIA_MAX_AGE_MS`, by the message's
 * own time, and no larger than `MEDIA_MAX_BYTES`.
 */
export function mediaDecision(
  file: { ts: Date; size?: number },
  now: number,
): "copy" | "at_source" {
  if (file.ts.getTime() < now - MEDIA_MAX_AGE_MS) return "at_source";
  if (file.size !== undefined && file.size > MEDIA_MAX_BYTES) {
    return "at_source";
  }
  return "copy";
}

/** One message's file as the source has it now, or why there is none to copy. */
type FetchMedia = (
  conversationId: string,
  messageId: string,
) => Promise<Uint8Array | "gone" | "too_large">;

/** The response's bytes, or null past `MEDIA_MAX_BYTES`. */
async function readCapped(res: Response): Promise<Uint8Array | null> {
  if (Number(res.headers.get("content-length")) > MEDIA_MAX_BYTES) {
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
    if (size > MEDIA_MAX_BYTES) {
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

export function makeMediaFetcher(deps: {
  origin: string;
  token: string;
  fetchFn?: typeof fetch;
}): FetchMedia {
  const doFetch = deps.fetchFn ?? fetch;
  return async (conversationId, messageId) => {
    const res = await doFetch(
      new URL(
        `/api/media/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}`,
        deps.origin,
      ),
      {
        headers: { authorization: `Bearer ${deps.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
      },
    );
    // Expired or never stored: the message simply has no file.
    if (res.status === 404) {
      await res.body?.cancel();
      return "gone";
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`media ${res.status}`);
    }
    return (await readCapped(res)) ?? "too_large";
  };
}

/** The org's `home` volume, as far as media uses it. */
interface MediaFiles {
  /** Which of `paths` are files there now. */
  exist(paths: string[]): Promise<Set<string>>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Removes a file or a folder; nothing there is fine. */
  remove(path: string): Promise<void>;
}

interface MediaDeps {
  source: string;
  fetchMedia: FetchMedia;
  files: MediaFiles;
  /** What is left of the tick: files to fetch, and until when. */
  budget: { files: number; deadline: number };
  /** A file that could not be copied this time. */
  onError?: (err: unknown) => void;
  now?: () => number;
}

interface MediaJob {
  conversationId: string;
  messageId: string;
  path: string;
}

/**
 * - `copied`: the file is at the job's path (now, or already);
 * - `gone`: the source has no file for the message;
 * - `at_source`: the source has one, too large to copy;
 * - `failed`: tried and could not, worth another try;
 * - `skipped`: not tried, the tick's budget ran out or the org's volume is full.
 */
type MediaOutcome = "copied" | "gone" | "at_source" | "failed" | "skipped";

/**
 * Copies each job's file unless it is already there, a few at a time, within
 * the budget. Never throws for one file.
 */
async function copyFiles(
  deps: MediaDeps,
  jobs: MediaJob[],
): Promise<MediaOutcome[]> {
  const now = deps.now ?? Date.now;
  const outcomes: MediaOutcome[] = jobs.map(() => "skipped");
  if (jobs.length === 0) return outcomes;
  const present = await deps.files.exist(jobs.map((j) => j.path));
  const todo: number[] = [];
  jobs.forEach((job, i) => {
    if (present.has(job.path)) outcomes[i] = "copied";
    else todo.push(i);
  });
  let full = false;
  const one = async (i: number) => {
    const job = jobs[i];
    if (!job) return;
    try {
      const file = await deps.fetchMedia(job.conversationId, job.messageId);
      if (file === "gone") {
        outcomes[i] = "gone";
      } else if (file === "too_large") {
        outcomes[i] = "at_source";
      } else {
        await deps.files.write(job.path, file);
        outcomes[i] = "copied";
      }
    } catch (err) {
      // A full volume is the org's to fix, not a fault of this file.
      if (err instanceof OrgFsQuotaError) full = true;
      else outcomes[i] = "failed";
      deps.onError?.(err);
    }
  };
  let at = 0;
  while (
    at < todo.length &&
    !full &&
    deps.budget.files > 0 &&
    now() <= deps.budget.deadline
  ) {
    const slice = todo.slice(
      at,
      at + Math.min(MEDIA_PARALLEL, deps.budget.files),
    );
    at += slice.length;
    deps.budget.files -= slice.length;
    await Promise.all(slice.map(one));
  }
  return outcomes;
}

/**
 * Gives each message whose source kept a file (`r2_key`: WhatsApp) its place
 * in the org's files, on `message.media`: copied there now, left pending for
 * a later tick, or left at the source (see `mediaDecision`). A file the source
 * no longer has gets no note. A withheld or deleted message never gets its
 * file, and one copied before is removed.
 */
export async function attachMedia(
  deps: MediaDeps,
  messages: HubMessage[],
): Promise<{ pending: number }> {
  const now = (deps.now ?? Date.now)();
  const jobs: (MediaJob & {
    note: (status: "copied" | "pending" | "at_source") => void;
  })[] = [];
  for (const m of messages) {
    const dir = channelMediaDir(
      deps.source,
      m.conversation_external_id,
      m.external_id,
    );
    if (!dir) continue;
    if (m.withheld || m.deleted_at) {
      await deps.files.remove(dir);
      continue;
    }
    const attachments = hubAttachments(m.attachments);
    const files = attachments.map(attachmentFile);
    const names = mediaFileNames(files);
    attachments.forEach((r, index) => {
      const name = names[index];
      if (!name || typeof r.r2_key !== "string" || r.deleted_at || r.url) {
        return;
      }
      const path = `${dir}/${name}`;
      const note = (status: "copied" | "pending" | "at_source") => {
        m.media ??= new Map();
        m.media.set(index, {
          ...(status === "copied" ? { path } : {}),
          media: {
            status,
            conversation_id: m.conversation_external_id,
            message_id: m.external_id,
          },
        });
      };
      if (mediaDecision({ ts: m.ts, size: files[index]?.size }, now) !== "copy")
        return note("at_source");
      jobs.push({
        conversationId: m.conversation_external_id,
        messageId: m.external_id,
        path,
        note,
      });
    });
  }
  const outcomes = await copyFiles(deps, jobs);
  let pending = 0;
  jobs.forEach((job, i) => {
    const outcome = outcomes[i];
    if (outcome === "gone") return;
    if (outcome === "copied" || outcome === "at_source") {
      return job.note(outcome);
    }
    pending++;
    job.note("pending");
  });
  return { pending };
}

/**
 * Another try at the files earlier ticks left pending on a connection's
 * recent messages. A file that keeps failing is left at the source after
 * `MEDIA_MAX_TRIES`. Returns whether some may still be pending.
 */
export async function retryMedia(
  deps: MediaDeps & {
    storage: Pick<ChannelsStorage, "listPendingMedia" | "recordMedia">;
  },
  connectionId: string,
): Promise<boolean> {
  const limit = deps.budget.files;
  if (limit <= 0) return true;
  const now = (deps.now ?? Date.now)();
  const rows = await deps.storage.listPendingMedia(
    connectionId,
    new Date(now - MEDIA_MAX_AGE_MS),
    limit,
  );
  const jobs: (MediaJob & { row: number; index: number })[] = [];
  rows.forEach((message, row) => {
    const names = mediaFileNames(message.attachments);
    message.attachments.forEach((a, index) => {
      if (a.media?.status !== "pending") return;
      const dir = channelMediaDir(
        deps.source,
        a.media.conversation_id,
        a.media.message_id,
      );
      const name = names[index];
      if (!dir || !name) return;
      jobs.push({
        conversationId: a.media.conversation_id,
        messageId: a.media.message_id,
        path: `${dir}/${name}`,
        row,
        index,
      });
    });
  });
  const outcomes = await copyFiles(deps, jobs);
  let left = rows.length >= limit;
  for (const [row, message] of rows.entries()) {
    let changed = false;
    const next = message.attachments.map((a, index): ChannelAttachment => {
      const at = jobs.findIndex((j) => j.row === row && j.index === index);
      const job = jobs[at];
      const outcome = outcomes[at];
      if (!job || !a.media || !outcome || outcome === "skipped") {
        left ||= a.media?.status === "pending";
        return a;
      }
      changed = true;
      if (outcome === "gone") {
        const { media: _media, path: _path, ...rest } = a;
        return rest;
      }
      if (outcome === "copied") {
        const { tries: _tries, ...media } = a.media;
        return { ...a, path: job.path, media: { ...media, status: "copied" } };
      }
      const tries = (a.media.tries ?? 0) + 1;
      if (outcome === "failed" && tries < MEDIA_MAX_TRIES) {
        left = true;
        return { ...a, media: { ...a.media, tries } };
      }
      return { ...a, media: { ...a.media, status: "at_source" } };
    });
    if (changed) {
      await deps.storage.recordMedia(
        connectionId,
        message.conversationId,
        message.messageId,
        message.attachments,
        next,
      );
    }
  }
  return left;
}

function mediaFiles(db: Kysely<Database>, organizationId: string): MediaFiles {
  const s3 = getObjectStorageS3Service();
  const fs = new OrgFs(
    s3
      ? createBoundObjectStorage(s3, organizationId)
      : new DevObjectStorage(organizationId, getBaseUrl()),
    new OrgFsEntryStorage(db),
    organizationId,
  );
  return {
    exist: (paths) => fs.filesExist(MEDIA_VOLUME, paths),
    // Counted against the org's `home` quota, like any file there. The type
    // is told from the name, as the read route will tell it.
    write: async (path, bytes) => {
      await fs.write(MEDIA_VOLUME, path, bytes, { actor: MEDIA_ACTOR });
    },
    remove: (path) => fs.delete(MEDIA_VOLUME, path, { actor: MEDIA_ACTOR }),
  };
}

/** Orgs whose `home` volume was full, and until when not to fetch for them. */
const volumeFull = new Map<string, number>();
/** Connections this process knows to have pending files. */
const backlog = new Set<string>();

/**
 * The media pass of one connection's tick, or undefined when this Studio
 * can't do it (no hub token / worker URL for the source). `deadline` is
 * shared by every connection of the tick; `sweep` looks for pending files
 * even when this process knows of none (another pod may have left them).
 */
export function hubMediaPass(
  db: Kysely<Database>,
  connection: ChannelSourceSync,
  opts: { deadline: number; sweep: boolean },
): MediaPass | undefined {
  const { channelsHubToken, channelsWorkerUrls } = getSettings();
  const origin = channelsWorkerUrls?.[connection.source];
  if (!channelsHubToken || !origin) return undefined;
  const org = connection.organizationId;
  let warned = false;
  const deps = {
    source: connection.source,
    fetchMedia: makeMediaFetcher({ origin, token: channelsHubToken }),
    files: mediaFiles(db, org),
    budget: {
      files: (volumeFull.get(org) ?? 0) > Date.now() ? 0 : MEDIA_PER_TICK,
      deadline: opts.deadline,
    },
    onError: (err: unknown) => {
      if (err instanceof OrgFsQuotaError) {
        volumeFull.set(org, Date.now() + QUOTA_RETRY_MS);
      }
      if (warned) return;
      warned = true;
      console.warn(
        `[channels-forwarder] media of connection ${connection.id} left pending: ${err instanceof Error ? err.message : String(err)}`,
      );
    },
    storage: new ChannelsStorage(db),
  };
  return {
    attach: async (messages) => {
      const { pending } = await attachMedia(deps, messages);
      if (pending > 0) backlog.add(connection.id);
    },
    retry: async () => {
      if (!opts.sweep && !backlog.has(connection.id)) return;
      try {
        if (await retryMedia(deps, connection.id)) backlog.add(connection.id);
        else backlog.delete(connection.id);
      } catch (err) {
        console.warn(
          `[channels-forwarder] pending media of connection ${connection.id} skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
