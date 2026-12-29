/**
 * Where the files of channel messages live in the org's filesystem: volume
 * `home`, at `channels/media/<connection>/<conversation>/<message>/<file name>`,
 * where agents read them like any other file of the org and the browser loads
 * them through the filesystem's read route. The path is the same every time,
 * so whoever stores a message's file (see `channel-uploads.ts`) and whoever
 * reads the message agree on it without asking.
 *
 * Files stored before each connection had its folder are under the channel's
 * name in its place, one folder for all its connections in the org
 * (`channelMediaDir`). They stay there, and nothing new is written there.
 */

import { detectContentType } from "@/object-storage/key-utils";
import { channelPathSegment, channelSourceSegment } from "./channel-fs-path";

export const MEDIA_VOLUME = "home";
export const MEDIA_ACTOR = "system:channels-media";

/** Largest file kept; a bigger one stays at the source. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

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

/** Types a browser runs script in, whatever name the file is stored under. */
const ACTIVE_TYPES =
  /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|(text|application)\/xml|(text|application)\/(x-)?(javascript|ecmascript))$/;

/**
 * Whether a file is a page or a script, by the type the source names or the
 * one its name tells: Studio leaves such a file at the source rather than
 * keep it under a renamed `.bin`.
 */
export function activeContent(file: { name?: string; type?: string }): boolean {
  const type = file.type?.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    ACTIVE_TYPES.test(type) ||
    (file.name !== undefined && ACTIVE_TYPES.test(detectContentType(file.name)))
  );
}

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

/** The folder a message's files were in when the channel's connections shared
 *  one, or null. */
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

/** The folder of one message's files in the org's `home` volume, or null.
 *  Under the connection the message came through, whose id Studio made (and no
 *  channel is named like). */
export function connectionMediaDir(
  connectionId: string,
  conversationId: string,
  messageId: string,
): string | null {
  const conversation = channelPathSegment(conversationId);
  const message = channelPathSegment(messageId);
  return conversation && message
    ? `channels/media/${connectionId}/${conversation}/${message}`
    : null;
}

/** A connection, as far as its files' folders go. */
export interface MediaConnection {
  id: string;
  source: string;
}

/** Every folder a message's files may be in, the connection's own first. */
export const messageMediaDirs = (
  connection: MediaConnection,
  conversationId: string,
  messageId: string,
): string[] =>
  [
    connectionMediaDir(connection.id, conversationId, messageId),
    channelMediaDir(connection.source, conversationId, messageId),
  ].filter((dir): dir is string => dir !== null);

/**
 * The folder of one message's files copied into an organization its channel
 * is shared with (`shared-media.ts`), or null. Under that organization's own
 * connection, whose id Studio made, so nothing the source organization or a
 * sender names can reach another folder; and apart from `channels/media`,
 * where the organization's own sources write and remove.
 */
export function sharedMediaDir(
  connectionId: string,
  conversationId: string,
  messageId: string,
): string | null {
  const conversation = channelPathSegment(conversationId);
  const message = channelPathSegment(messageId);
  return conversation && message
    ? `channels/shared/${connectionId}/${conversation}/${message}`
    : null;
}
