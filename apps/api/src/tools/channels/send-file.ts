/**
 * A send's file (`FileArg`), checked against what the worker sends before
 * it is called. Named by its path, Studio reads it from the calling
 * organization's home folder as the caller and hands the worker the base64
 * it takes: the path never reaches the worker, and no other organization's
 * files are read. Sent as base64, it is checked the same way.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { OrgFsNotFoundError } from "@/file-storage/org-fs";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import { canReadPersonal } from "@/file-storage/personal-home";
import { sniffAvatarType } from "@/file-storage/user-fs";
import type { BoundAction, FileArg } from "./action-binding";

const HOME_VOLUME = "home";
/** Where a sandbox sees the home volume. */
const HOME_ROOT = `${SANDBOX_ORG_ROOT}/${HOME_MOUNT_PATH}/`;
const MAX_PATH = 1024;

/**
 * `raw` as a path in the home volume: `/app/org/home/<path>`, or `<path>`
 * inside it (how `CHANNELS_MESSAGE_LIST` names a stored file). Anything the
 * org filesystem would read differently (`..`, `.`, `//`, a trailing slash,
 * percent escapes) is refused rather than resolved.
 */
export function homeFilePath(raw: string, arg: string): string {
  const rel = raw.startsWith("/")
    ? raw.startsWith(HOME_ROOT)
      ? raw.slice(HOME_ROOT.length)
      : null
    : raw;
  if (
    rel === null ||
    rel === "" ||
    raw.length > MAX_PATH ||
    normalizeFsPath(rel) !== rel
  ) {
    throw new Error(
      `'${arg}' must be a file in the organization's home folder: '${HOME_ROOT}<path>', or <path> inside it.`,
    );
  }
  return rel;
}

/** Whether `bytes` is past `file`'s limit, measured as the worker measures the base64. */
const tooLarge = (bytes: number, file: FileArg) =>
  3 * Math.ceil(bytes / 3) > file.maxBytes;

const tooLargeError = (file: FileArg, arg: string) =>
  new Error(`'${arg}' is larger than ${file.maxBytes / (1024 * 1024)} MB.`);

/** The type the worker sends `bytes` as, told from their content, or throws. */
function typeOf(bytes: Uint8Array, file: FileArg, arg: string): string {
  const type = sniffAvatarType(bytes)?.mime;
  if (!type || !file.types.includes(type)) {
    throw new Error(`'${arg}' is not ${file.kinds}.`);
  }
  return type;
}

/** The worker's arguments for a file's `bytes`, or throws. */
export function fileArguments(
  bytes: Uint8Array,
  file: FileArg,
): Record<string, string> {
  if (tooLarge(bytes.byteLength, file)) throw tooLargeError(file, file.path);
  return {
    [file.data]: Buffer.from(bytes).toString("base64"),
    [file.type]: typeOf(bytes, file, file.path),
  };
}

const BASE64 = /^[A-Za-z0-9+/=\s]+$/;

/**
 * The worker's arguments for base64 the caller sent, checked as a file read
 * by path is, or throws. The type is the one the bytes have, whatever
 * `file.type` the caller sent.
 */
export function base64Arguments(
  value: unknown,
  file: FileArg,
): Record<string, string> {
  const arg = file.data;
  if (typeof value !== "string" || !BASE64.test(value)) {
    throw new Error(`'${arg}' must be base64.`);
  }
  const clean = value.replace(/\s/g, "");
  // The worker's own measure of the bytes.
  if (Math.floor((clean.length * 3) / 4) > file.maxBytes) {
    throw tooLargeError(file, arg);
  }
  return {
    [file.data]: clean,
    [file.type]: typeOf(Buffer.from(clean, "base64"), file, arg),
  };
}

/**
 * `bound` with its file checked: the bytes the caller sent, or the file it
 * names read in. `files` is the context of the organization the caller acts
 * in, whose home folder is read with the caller's own permission; null when
 * Studio can't tell that organization (a share key, whose own organization
 * is the one that issued it), which then sends no file by path. Run it last,
 * once everything else is checked.
 */
export async function withSentFile(
  bound: BoundAction,
  files: StudioContext | null,
): Promise<BoundAction> {
  const file = bound.spec.file;
  if (!file) return bound;
  if (bound.filePath === null) {
    const data = bound.arguments[file.data];
    // The worker reads an empty one as no file.
    if (data === undefined || data === "") return bound;
    return {
      ...bound,
      arguments: { ...bound.arguments, ...base64Arguments(data, file) },
    };
  }
  if (!files) {
    throw new Error(
      `A shared channels key sends a file only in base64 ('${file.data}', '${file.type}'), not by path.`,
    );
  }
  const path = homeFilePath(bound.filePath, file.path);
  if (!canReadPersonal(HOME_VOLUME, path, getUserId(files) ?? "")) {
    throw new Error(`'${file.path}' is in another member's folder.`);
  }
  if (!(await files.access.can("ORG_FS_READ"))) {
    throw new Error(
      `'${file.path}' needs permission to read the organization's files (ORG_FS_READ).`,
    );
  }
  if (!files.orgFs) {
    throw new Error("This Studio has no organization files to send from.");
  }
  const notFound = new Error(
    `File not found: ${HOME_ROOT}${path}. Save it in the home folder first.`,
  );
  const entry = await files.orgFs.stat(HOME_VOLUME, path);
  if (!entry || entry.kind !== "file") throw notFound;
  if (tooLarge(entry.size, file)) throw tooLargeError(file, file.path);
  let bytes: Uint8Array;
  try {
    bytes = await files.orgFs.read(HOME_VOLUME, path);
  } catch (error) {
    if (error instanceof OrgFsNotFoundError) throw notFound;
    throw error;
  }
  return {
    ...bound,
    arguments: { ...bound.arguments, ...fileArguments(bytes, file) },
  };
}
