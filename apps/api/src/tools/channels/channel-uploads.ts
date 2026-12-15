/**
 * Files a channel worker stores in the org's filesystem itself: a message's
 * attachments and people's pictures. The worker asks for an upload grant for
 * one file, sends the bytes to the filesystem's grant upload route, then
 * names the file's path in the event. Studio builds every path from the
 * connection's channel and the ids at the source; a path in an event is
 * built again and compared, never trusted, and nothing here fetches anything.
 */

import { z } from "zod";
import type { OrgFsUploadGrant } from "@/file-storage/upload-grant";
import type { ChannelAttachment, ChannelEvent } from "@/storage/channels";
import {
  AVATAR_ACTOR,
  AVATAR_MAX_BYTES,
  AVATAR_VOLUME,
  channelAvatarPath,
} from "./hub-avatars";
import {
  channelMediaDir,
  MEDIA_ACTOR,
  MEDIA_MAX_BYTES,
  MEDIA_VOLUME,
  mediaFileNames,
} from "./hub-media";

/** How long a worker has to send a file's bytes. */
const UPLOAD_TTL_MS = 10 * 60 * 1000;
/** The types a picture's bytes may be (`sniffAvatarType`). */
const AVATAR_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const id = z.string().min(1).max(512);
const label = z.string().max(1000);
const size = z.number().int().nonnegative();

export const ChannelUploadRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("attachment"),
    conversation_id: id,
    message_id: id,
    name: label.optional(),
    type: label.optional(),
    size: size.optional(),
    /** Its index in the message's `attachments`. */
    position: z.number().int().min(0).max(99).default(0),
  }),
  z.object({
    kind: z.literal("avatar"),
    person_id: id,
    type: label.optional(),
    size: size.optional(),
  }),
]);

type ChannelUploadRequest = z.infer<typeof ChannelUploadRequestSchema>;

/**
 * The name of a message's file at `position`, told from that file alone
 * (`mediaFileNames`, as if nothing came before it).
 */
function mediaFileName(
  file: { name?: string; type?: string },
  position: number,
): string {
  const names = mediaFileNames([
    ...Array.from({ length: position }, () => ({})),
    file,
  ]);
  return names[position] ?? `${position}.bin`;
}

/**
 * The paths an attachment of a message may have: the one its own name and
 * type give, the one its type alone gives (a worker leaves the name out of
 * the grant to keep two files of one name apart), and the one
 * `mediaFileNames` gives it among the message's other files.
 */
function mediaPaths(
  source: string,
  message: { id: string; conversation_id: string },
  attachments: ChannelAttachment[],
  position: number,
): string[] {
  const dir = channelMediaDir(source, message.conversation_id, message.id);
  const file = attachments[position];
  if (!dir || !file) return [];
  return [
    mediaFileName(file, position),
    mediaFileName({ type: file.type }, position),
    mediaFileNames(attachments)[position],
  ].flatMap((name) => (name ? [`${dir}/${name}`] : []));
}

/**
 * Where each attachment of a message may be when nothing names its path: the
 * same names `mediaPaths` accepts, best first, minus the ones that are another
 * attachment's own name in the message, so no two attachments share a path.
 */
function mediaPathCandidates(
  source: string,
  message: { id: string; conversation_id: string },
  attachments: ChannelAttachment[],
): string[][] {
  const dir = channelMediaDir(source, message.conversation_id, message.id);
  if (!dir) return attachments.map(() => []);
  const own = mediaFileNames(attachments);
  const owner = new Map(own.map((name, position) => [name, position]));
  return attachments.map((file, position) =>
    [
      ...new Set([
        own[position],
        mediaFileName(file, position),
        mediaFileName({ type: file.type }, position),
      ]),
    ].flatMap((name) =>
      name && (owner.get(name) ?? position) === position
        ? [`${dir}/${name}`]
        : [],
    ),
  );
}

type UploadPlan =
  | { ok: true; grant: Omit<OrgFsUploadGrant, "organizationId"> }
  | { ok: false; status: 400 | 413; error: string };

/** The one file a worker of a `source` connection may upload for `request`. */
export function planChannelUpload(
  source: string,
  request: ChannelUploadRequest,
  now: number = Date.now(),
): UploadPlan {
  const avatar = request.kind === "avatar";
  const maxBytes = avatar ? AVATAR_MAX_BYTES : MEDIA_MAX_BYTES;
  if (request.size !== undefined && request.size > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `File exceeds the ${maxBytes}-byte limit`,
    };
  }
  const type = request.type?.split(";")[0]?.trim().toLowerCase();
  if (avatar && type !== undefined && !AVATAR_TYPES.includes(type)) {
    return {
      ok: false,
      status: 400,
      error: `A picture must be one of ${AVATAR_TYPES.join(", ")}`,
    };
  }
  const dir = avatar
    ? null
    : channelMediaDir(source, request.conversation_id, request.message_id);
  const path = avatar
    ? channelAvatarPath(source, request.person_id)
    : dir && `${dir}/${mediaFileName(request, request.position)}`;
  if (!path) {
    return {
      ok: false,
      status: 400,
      error: "This connection's channel cannot name a file",
    };
  }
  return {
    ok: true,
    grant: {
      volume: avatar ? AVATAR_VOLUME : MEDIA_VOLUME,
      path,
      userId: avatar ? AVATAR_ACTOR : MEDIA_ACTOR,
      maxBytes,
      typeFrom: avatar ? "image-bytes" : "name",
      expiresAt: now + UPLOAD_TTL_MS,
    },
  };
}

const isWithheld = (raw: Record<string, unknown> | undefined) =>
  raw?.withheld === true;

/**
 * The folder of a message that keeps no file (deleted or withheld at the
 * source), to remove; null for any other event.
 */
function removedMediaDir(source: string, event: ChannelEvent): string | null {
  const gone =
    event.type === "message.delete" ||
    (event.type === "message.upsert" && isWithheld(event.message.raw));
  return gone
    ? channelMediaDir(source, event.message.conversation_id, event.message.id)
    : null;
}

/**
 * Removes the folders of messages that keep no file. Throws on the first
 * failure; a folder that isn't there is not one.
 */
export async function removeMediaDirs(
  fs: {
    delete(
      volume: string,
      path: string,
      opts: { actor: string },
    ): Promise<void>;
  },
  dirs: string[],
): Promise<void> {
  for (const dir of dirs) {
    await fs.delete(MEDIA_VOLUME, dir, { actor: MEDIA_ACTOR });
  }
}

/**
 * The files of events that name no path (the hub's copy of a message doesn't
 * say where a worker stored its files): every path one may be at, and the
 * folders of the messages that keep none.
 */
export function planEventFiles(
  source: string,
  events: ChannelEvent[],
): {
  paths: string[];
  removed: string[];
  /** The events, each attachment at the first of its paths in `live`. */
  locate(live: ReadonlySet<string>): ChannelEvent[];
} {
  const removed = new Set<string>();
  for (const event of events) {
    const dir = removedMediaDir(source, event);
    if (dir) removed.add(dir);
  }
  const candidates = new Map<ChannelEvent, string[][]>();
  for (const event of events) {
    if (event.type !== "message.upsert" || !event.message.attachments) continue;
    const { message } = event;
    const dir = channelMediaDir(source, message.conversation_id, message.id);
    // Deleted in this batch too: its folder is about to go.
    if (!dir || removed.has(dir)) continue;
    const attachments = message.attachments ?? [];
    const paths = mediaPathCandidates(source, message, attachments).map(
      (list, position) =>
        attachments[position]?.path === undefined ? list : [],
    );
    if (paths.some((list) => list.length > 0)) candidates.set(event, paths);
  }
  return {
    paths: [...new Set([...candidates.values()].flat(2))],
    removed: [...removed],
    locate: (live) =>
      events.map((event) => {
        const paths = candidates.get(event);
        if (!paths || event.type !== "message.upsert") return event;
        const { message } = event;
        const attachments = message.attachments?.map(
          (attachment, position): ChannelAttachment => {
            const path = paths[position]?.find((p) => live.has(p));
            if (path === undefined) return attachment;
            return {
              ...attachment,
              path,
              media: {
                status: "copied",
                conversation_id: message.conversation_id,
                message_id: message.id,
              },
            };
          },
        );
        return { ...event, message: { ...message, attachments } };
      }),
  };
}

export interface ResolvedFiles {
  events: ChannelEvent[];
  /** People's pictures to note, by person id. */
  avatars: Map<string, string>;
  /** Folders of messages deleted or withheld at the source. */
  removed: string[];
  copied: number;
  pending: number;
}

export type FileIssue = { path: (string | number)[]; message: string };

/**
 * Checks every file path a batch of events names against the one Studio
 * builds for that connection, and marks each attachment by whether its file
 * is there (`exist`: one lookup for the batch). A path that isn't Studio's
 * own fails the batch; a file not uploaded yet leaves its attachment
 * `pending`. A withheld message keeps no file.
 */
export async function resolveEventFiles(
  source: string,
  events: ChannelEvent[],
  exist: (volume: string, paths: string[]) => Promise<Set<string>>,
): Promise<
  { ok: true; files: ResolvedFiles } | { ok: false; issues: FileIssue[] }
> {
  const issues: FileIssue[] = [];
  const named = new Set<string>();
  const removed = new Set<string>();
  events.forEach((event, at) => {
    if (event.type === "person.upsert") {
      const path = event.person.avatar_path;
      if (path === undefined) return;
      if (path !== channelAvatarPath(source, event.person.id)) {
        issues.push({
          path: ["events", at, "person", "avatar_path"],
          message:
            "Not the path an upload grant returns for this connection and person",
        });
      }
      named.add(path);
      return;
    }
    if (event.type === "conversation.upsert") return;
    if (event.type === "message.delete" || isWithheld(event.message.raw)) {
      const dir = removedMediaDir(source, event);
      if (dir) removed.add(dir);
      return;
    }
    const { message } = event;
    const attachments = message.attachments ?? [];
    attachments.forEach((attachment, position) => {
      if (attachment.path === undefined) return;
      if (
        !mediaPaths(source, message, attachments, position).includes(
          attachment.path,
        )
      ) {
        issues.push({
          path: ["events", at, "message", "attachments", position, "path"],
          message:
            "Not the path an upload grant returns for this connection, conversation, message and attachment",
        });
      }
      named.add(attachment.path);
    });
  });
  if (issues.length > 0) return { ok: false, issues };

  // Media and pictures share a volume, so one lookup tells both.
  const live =
    named.size > 0 ? await exist(MEDIA_VOLUME, [...named]) : new Set<string>();
  const files: ResolvedFiles = {
    events: [],
    avatars: new Map(),
    removed: [...removed],
    copied: 0,
    pending: 0,
  };
  const count = (path: string) => {
    const there = live.has(path);
    if (there) files.copied++;
    else files.pending++;
    return there;
  };
  for (const event of events) {
    if (event.type === "person.upsert" && event.person.avatar_path) {
      count(event.person.avatar_path);
      files.avatars.set(event.person.id, event.person.avatar_path);
    }
    if (event.type !== "message.upsert" || !event.message.attachments) {
      files.events.push(event);
      continue;
    }
    const { message } = event;
    const attachments = message.attachments?.map(
      (attachment): ChannelAttachment => {
        const { path, media: _media, ...rest } = attachment;
        if (isWithheld(message.raw)) return rest;
        if (path === undefined) return attachment;
        return {
          ...rest,
          path,
          media: {
            status: count(path) ? "copied" : "pending",
            conversation_id: message.conversation_id,
            message_id: message.id,
          },
        };
      },
    );
    files.events.push({ ...event, message: { ...message, attachments } });
  }
  return { ok: true, files };
}
