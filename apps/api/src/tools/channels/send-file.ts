/**
 * A send's file (`FileArg`), checked against what the worker sends before
 * it is called. The caller names it by its path; Studio reads it from the
 * calling organization's home folder as the caller and hands the worker the
 * base64 it takes: the path never reaches the worker, and no other
 * organization's files are read.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { OrgFsNotFoundError } from "@/file-storage/org-fs";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import { canReadPersonal } from "@/file-storage/personal-home";
import { runFsCanRead, runFsScopeOf } from "@/file-storage/run-fs-scope";
import { sniffAvatarType } from "@/file-storage/user-fs";
import { waitForEntry } from "@/file-storage/wait-for-entry";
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

/**
 * `bound` with the file it names read in and checked. `files` is the context
 * of the organization the caller acts in, whose home folder is read with the
 * caller's own permission; null when Studio can't tell that organization (a
 * share key, whose own organization is the one that issued it), which then
 * sends no file. Run it last, once everything else is checked. A file that
 * isn't there yet is waited for up to `waitMs` (see `waitForEntry`).
 */
export async function withSentFile(
  bound: BoundAction,
  files: StudioContext | null,
  waitMs?: number,
): Promise<BoundAction> {
  const file = bound.spec.file;
  if (!file || bound.filePath === null) return bound;
  if (!files) {
    throw new Error(
      `A shared channels key can't send a file: add the channel to your organization with the key and send '${file.path}' from there.`,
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
  if (!runFsCanRead(await runFsScopeOf(files), HOME_VOLUME, path)) {
    throw notFound;
  }
  const entry = await waitForEntry(files.orgFs, HOME_VOLUME, path, {
    timeoutMs: waitMs,
  });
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
